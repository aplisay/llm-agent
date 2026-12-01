// FIREBASE_SIGN_IN in middleware/auth.js. With `refuse`, a Firebase ID token
// gets 401 firebase_sign_in_retired and firebase-admin is never asked. API keys
// work the same with either value. firebase-admin is a stand-in.
import { jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import {
  setupRealDatabase, teardownRealDatabase, Organisation, User, AuthKey,
} from './setup/database-test-wrapper.js';
import { serveLocal, closeServer } from './lib/local-server.js';

const verifyIdToken = jest.fn();
jest.unstable_mockModule('firebase-admin/app', () => ({
  initializeApp: () => ({}),
  applicationDefault: () => ({}),
}));
jest.unstable_mockModule('firebase-admin/auth', () => ({
  getAuth: () => ({ verifyIdToken }),
}));

const log = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } };
const stamp = `${Date.now()}`.slice(-6);
const ids = { org: `fss-org-${stamp}`, keyUser: `fss-key-${stamp}`, fbUser: `fss-fb-${stamp}` };
const KEY = `fss-key-${stamp}-0123456789abcdefghijklmnop`;
let server;
let saved;

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const fakeJwt = (payload) => `${b64({ alg: 'RS256', kid: 'k' })}.${b64(payload)}.c2lnbmF0dXJl`;
const firebaseToken = fakeJwt({ iss: 'https://securetoken.google.com/test-project', aud: 'test-project', user_id: ids.fbUser });
const otherJwt = fakeJwt({ iss: 'https://accounts.google.com', sub: '1' });

const get = (token) => request(server).get('/api/whoami').set('Authorization', `Bearer ${token}`);

beforeAll(async () => {
  saved = process.env.FIREBASE_SIGN_IN;
  process.env.BETTER_AUTH_ENABLED = 'false';
  await setupRealDatabase();
  await Organisation.create({ id: ids.org, name: `Switch ${stamp}`, status: 'active' });
  await User.create({ id: ids.keyUser, name: 'Key', email: `${ids.keyUser}@example.com`, status: 'active', organisationId: ids.org, role: 'owner' });
  await User.create({ id: ids.fbUser, name: 'Firebase', email: `${ids.fbUser}@example.com`, status: 'active', organisationId: ids.org, role: 'owner', signupMethod: 'firebase' });
  await AuthKey.create({ key: KEY, userId: ids.keyUser });

  const { default: initAuth } = await import('../middleware/auth.js');
  const app = express();
  app.use((req, res, next) => { req.log = log; next(); });
  initAuth(app, log);
  app.get('/api/whoami', (req, res) => res.json({ id: res.locals.user.id }));
  server = await serveLocal(app);
}, 120000);

afterAll(async () => {
  await closeServer(server);
  if (saved === undefined) delete process.env.FIREBASE_SIGN_IN;
  else process.env.FIREBASE_SIGN_IN = saved;
  await AuthKey.destroy({ where: { key: KEY } });
  await User.destroy({ where: { organisationId: ids.org } });
  await Organisation.destroy({ where: { id: ids.org } });
  await teardownRealDatabase();
});

beforeEach(() => {
  verifyIdToken.mockReset();
  verifyIdToken.mockResolvedValue({ user_id: ids.fbUser, email: `${ids.fbUser}@example.com`, email_verified: true });
});

describe('FIREBASE_SIGN_IN unset (accept)', () => {
  beforeAll(() => { delete process.env.FIREBASE_SIGN_IN; });

  it('signs a Firebase user in', async () => {
    const res = await get(firebaseToken);
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(ids.fbUser);
    expect(verifyIdToken).toHaveBeenCalledTimes(1);
  });

  it('takes an API key', async () => {
    expect((await get(KEY)).body.id).toBe(ids.keyUser);
  });
});

describe('FIREBASE_SIGN_IN=refuse', () => {
  beforeAll(() => { process.env.FIREBASE_SIGN_IN = 'refuse'; });

  it('answers a Firebase token with firebase_sign_in_retired, without asking Firebase', async () => {
    const res = await get(firebaseToken);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({
      message: 'firebase_sign_in_retired',
      detail: 'This sign-in method has been replaced. Reload the page and sign in again.',
    });
    expect(verifyIdToken).not.toHaveBeenCalled();
  });

  it('answers any other unknown token as an unknown key', async () => {
    for (const token of [otherJwt, 'not-a-key-at-all', 'a.b.c']) {
      const res = await get(token);
      expect(res.status).toBe(401);
      expect(res.body.message).toBe('Authentication error: unknown API key or token');
    }
    expect(verifyIdToken).not.toHaveBeenCalled();
  });

  it('still takes an API key', async () => {
    const res = await get(KEY);
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(ids.keyUser);
  });
});
