// A Firebase-era user who signs in through better-auth for the first time
// must land on the same `users` row: same id, organisation, role, status and
// API keys. Runs a real better-auth on the test database. Google's signing
// keys and the email transport are stand-ins, so nothing leaves the machine.
import { jest } from '@jest/globals';
import pg from 'pg';
import express from 'express';
import request from 'supertest';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { testDbConnection, bootstrapDatabase, workerDatabase } from './setup/test-db-config.js';
import { setupRealDatabase, teardownRealDatabase } from './setup/database-test-wrapper.js';
import { serveLocal, closeServer } from './lib/local-server.js';

const database = `${workerDatabase()}_firebase_move`;
const GOOGLE_CLIENT_ID = 'test-client.apps.googleusercontent.com';
const KID = 'test-kid';

async function adminQuery(sql) {
  const client = new pg.Client({ ...testDbConnection, database: bootstrapDatabase });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

const sent = [];
jest.unstable_mockModule('@aplisay/email', () => ({
  createEmailClient: () => ({
    provider: 'test',
    send: async (message) => { sent.push(message); return { id: String(sent.length) }; },
  }),
}));

const log = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } };

let auth, sequelize, User, Organisation, AuthKey, Agent;
let server, privateKey, publicJwk;
const realFetch = globalThis.fetch;

async function googleIdToken({ sub, email, emailVerified = true, name = 'Test User' }) {
  return new SignJWT({ email, email_verified: emailVerified, name })
    .setProtectedHeader({ alg: 'RS256', kid: KID })
    .setIssuer('https://accounts.google.com')
    .setAudience(GOOGLE_CLIENT_ID)
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(privateKey);
}

// Seeds a user the way the Firebase branch of middleware/auth.js does.
async function firebaseUser({ uid, email, emailVerified, organisationId }) {
  const user = await User.import({ id: uid, user_id: uid, name: 'Firebase User', email, email_verified: emailVerified });
  User.cachedUsers.delete(uid);
  await User.update({ organisationId, role: 'orgAdmin' }, { where: { id: uid } });
  return user;
}

async function snapshot(userId) {
  const [[user]] = await sequelize.query(
    `SELECT id, organisation_id, role, permissions, allowed_models, agent_limit, status, rate_history
       FROM users WHERE id = :userId`,
    { replacements: { userId } },
  );
  const [keys] = await sequelize.query(
    `SELECT key, role_restriction, expires, brand FROM auth_keys WHERE user_id = :userId ORDER BY key`,
    { replacements: { userId } },
  );
  return { user, keys };
}

const countUsers = async () => (await sequelize.query('SELECT count(*)::int AS n FROM users'))[0][0].n;
const countAccounts = async (userId) =>
  (await sequelize.query('SELECT count(*)::int AS n FROM account WHERE "userId" = :userId', { replacements: { userId } }))[0][0].n;

async function whoAmI(token) {
  return request(server).get('/api/whoami').set('Authorization', `Bearer ${token}`);
}

async function waitForEmail(to, timeoutMs = 2000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const message = sent.find((m) => m.to === to);
    if (message) return message;
    await new Promise((resolve) => { setTimeout(resolve, 20); });
  }
  return null;
}

beforeAll(async () => {
  await adminQuery(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
  await adminQuery(`CREATE DATABASE "${database}"`);
  process.env.POSTGRES_DB = database;
  Object.assign(process.env, {
    BETTER_AUTH_ENABLED: 'true',
    BETTER_AUTH_SECRET: 'test-secret-0123456789abcdefghijklmnopqrstuvwxyz',
    BETTER_AUTH_URL: 'http://localhost:4000',
    BETTER_AUTH_GOOGLE_CLIENT_ID: GOOGLE_CLIENT_ID,
    BETTER_AUTH_GOOGLE_CLIENT_SECRET: 'test-client-secret',
  });
  delete process.env.BETTER_AUTH_REQUIRE_EMAIL_VERIFICATION;

  const keyPair = await generateKeyPair('RS256');
  privateKey = keyPair.privateKey;
  publicJwk = { ...(await exportJWK(keyPair.publicKey)), kid: KID, alg: 'RS256', use: 'sig' };
  globalThis.fetch = async (input, init) => {
    const url = String(input?.url ?? input);
    if (url.startsWith('https://www.googleapis.com/oauth2/v3/certs')) {
      return new Response(JSON.stringify({ keys: [publicJwk] }), { headers: { 'content-type': 'application/json' } });
    }
    return realFetch(input, init);
  };

  await setupRealDatabase();
  ({ User, Organisation, AuthKey, Agent } = await import("../lib/database.js"));
  sequelize = User.sequelize;
  ({ auth } = await import('../lib/auth/index.js'));
  const { runAuthMigrate } = await import('../scripts/auth-migrate.mjs');
  await runAuthMigrate(log);

  const { default: initAuth } = await import('../middleware/auth.js');
  const app = express();
  app.use((req, res, next) => { req.log = log; next(); });
  initAuth(app, log);
  app.get('/api/whoami', (req, res) => {
    const u = res.locals.user;
    res.json({ id: u.id, organisationId: u.organisationId, role: u.role, status: u.status });
  });
  server = await serveLocal(app);

  await Organisation.create({ id: 'org-move', name: 'Move Ltd', status: 'active' });
}, 120000);

afterAll(async () => {
  await closeServer(server);
  globalThis.fetch = realFetch;
  await teardownRealDatabase();
  await adminQuery(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
});

describe('Firebase rows', () => {
  it('store the verified flag from the Firebase token', async () => {
    await firebaseUser({ uid: 'fb-probe', email: 'probe@example.com', emailVerified: true, organisationId: 'org-move' });
    const [[row]] = await sequelize.query(`SELECT email, email_verified FROM users WHERE id = 'fb-probe'`);
    expect(row).toEqual({ email: 'probe@example.com', email_verified: true });
  });

  it('store the email in lower case', async () => {
    await firebaseUser({ uid: 'fb-case', email: 'Case@Example.COM', emailVerified: true, organisationId: 'org-move' });
    const [[row]] = await sequelize.query(`SELECT email FROM users WHERE id = 'fb-case'`);
    expect(row.email).toBe('case@example.com');
  });
});

describe('moving to better-auth keeps the row', () => {
  it('password reset: same id, organisation, role, status and keys', async () => {
    await firebaseUser({ uid: 'fb-pass', email: 'pass@example.com', emailVerified: true, organisationId: 'org-move' });
    await AuthKey.create({ key: 'key-pass-1-0123456789abcdefghij', userId: 'fb-pass' });
    await AuthKey.create({ key: 'key-pass-2-0123456789abcdefghij', userId: 'fb-pass', roleRestriction: { agent: ['read'] } });
    const before = await snapshot('fb-pass');
    const keyBefore = await whoAmI('key-pass-1-0123456789abcdefghij');
    expect(keyBefore.status).toBe(200);
    const users = await countUsers();

    await auth.api.requestPasswordReset({ body: { email: 'pass@example.com', redirectTo: 'http://localhost:3000/reset-password' } });
    const email = await waitForEmail('pass@example.com');
    expect(email).not.toBeNull();
    const token = email.text.match(/reset-password\/([^?\s]+)/)[1];
    await auth.api.resetPassword({ body: { token, newPassword: 'a-new-password-123' } });
    const signIn = await auth.api.signInEmail({ body: { email: 'pass@example.com', password: 'a-new-password-123' } });

    expect(signIn.user.id).toBe('fb-pass');
    const session = await whoAmI(signIn.token);
    expect(session.status).toBe(200);
    expect(session.body).toEqual({ id: 'fb-pass', organisationId: 'org-move', role: 'orgAdmin', status: 'active' });
    expect(await snapshot('fb-pass')).toEqual(before);
    expect(await countUsers()).toBe(users);
    const keyAfter = await whoAmI('key-pass-1-0123456789abcdefghij');
    expect(keyAfter.body).toEqual(keyBefore.body);
    const [[row]] = await sequelize.query(`SELECT email_verified FROM users WHERE id = 'fb-pass'`);
    expect(row.email_verified).toBe(true);
  });

  it('Google sign-in: same id, organisation, role, status and keys', async () => {
    await firebaseUser({ uid: 'fb-google', email: 'google@example.com', emailVerified: true, organisationId: 'org-move' });
    await AuthKey.create({ key: 'key-google-0123456789abcdefghij', userId: 'fb-google' });
    const before = await snapshot('fb-google');
    const users = await countUsers();

    const idToken = await googleIdToken({ sub: 'google-sub-1', email: 'google@example.com' });
    const result = await auth.api.signInSocial({ body: { provider: 'google', idToken: { token: idToken } } });

    expect(result.user.id).toBe('fb-google');
    expect(await countAccounts('fb-google')).toBe(1);
    const session = await whoAmI(result.token);
    expect(session.body).toEqual({ id: 'fb-google', organisationId: 'org-move', role: 'orgAdmin', status: 'active' });
    expect(await snapshot('fb-google')).toEqual(before);
    expect(await countUsers()).toBe(users);
    expect((await whoAmI('key-google-0123456789abcdefghij')).body.id).toBe('fb-google');
  });
});

describe('a completed reset', () => {
  it('marks the email verified', async () => {
    await User.create({ id: 'ba-unverified', name: 'Waitlist', email: 'waitlist@example.com', emailVerified: false, signupMethod: 'better-auth', status: 'active' });
    await auth.api.requestPasswordReset({ body: { email: 'waitlist@example.com', redirectTo: 'http://localhost:3000/reset-password' } });
    const email = await waitForEmail('waitlist@example.com');
    const token = email.text.match(/reset-password\/([^?\s]+)/)[1];
    await auth.api.resetPassword({ body: { token, newPassword: 'a-new-password-456' } });
    const [[row]] = await sequelize.query(`SELECT email_verified FROM users WHERE id = 'ba-unverified'`);
    expect(row.email_verified).toBe(true);
  });
});

describe('refusals make no row and link nothing', () => {
  it('Google sign-in for an unverified row', async () => {
    await firebaseUser({ uid: 'fb-unverified', email: 'unverified@example.com', emailVerified: false, organisationId: 'org-move' });
    const users = await countUsers();
    const idToken = await googleIdToken({ sub: 'google-sub-2', email: 'unverified@example.com' });
    await expect(auth.api.signInSocial({ body: { provider: 'google', idToken: { token: idToken } } })).rejects.toThrow();
    expect(await countUsers()).toBe(users);
    expect(await countAccounts('fb-unverified')).toBe(0);
  });

  it('Google sign-in when Google says the email is not verified', async () => {
    await firebaseUser({ uid: 'fb-gunverified', email: 'gunverified@example.com', emailVerified: true, organisationId: 'org-move' });
    const users = await countUsers();
    const idToken = await googleIdToken({ sub: 'google-sub-3', email: 'gunverified@example.com', emailVerified: false });
    await expect(auth.api.signInSocial({ body: { provider: 'google', idToken: { token: idToken } } })).rejects.toThrow();
    expect(await countUsers()).toBe(users);
    expect(await countAccounts('fb-gunverified')).toBe(0);
  });

  it('Google sign-in for a row whose email differs in case', async () => {
    await firebaseUser({ uid: 'fb-mixed', email: 'mixed@example.com', emailVerified: true, organisationId: 'org-move' });
    // A row stored before emails were lowercased.
    await sequelize.query(`UPDATE users SET email = 'Mixed@Example.com' WHERE id = 'fb-mixed'`);
    const users = await countUsers();
    const idToken = await googleIdToken({ sub: 'google-sub-4', email: 'mixed@example.com' });
    await expect(auth.api.signInSocial({ body: { provider: 'google', idToken: { token: idToken } } })).rejects.toThrow();
    expect(await countUsers()).toBe(users);
    expect(await countAccounts('fb-mixed')).toBe(0);
  });

  it('no reset email for an unverified Firebase row', async () => {
    await firebaseUser({ uid: 'fb-noreset', email: 'noreset@example.com', emailVerified: false, organisationId: 'org-move' });
    const result = await auth.api.requestPasswordReset({ body: { email: 'noreset@example.com', redirectTo: 'http://localhost:3000/reset-password' } });
    expect(result.status).toBe(true);
    expect(await waitForEmail('noreset@example.com', 500)).toBeNull();
    expect(await countAccounts('fb-noreset')).toBe(0);
  });
});
