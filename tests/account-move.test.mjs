// Admin helpers for moving legacy sign-ins to better-auth (lib/account-move.js),
// the schema 83 email step, and the agent-admin commands that call them. Runs
// in a database of its own, because the census counts every user.
import pg from 'pg';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { testDbConnection, bootstrapDatabase, workerDatabase } from './setup/test-db-config.js';
import { setupRealDatabase, teardownRealDatabase } from './setup/database-test-wrapper.js';

const database = `${workerDatabase()}_account_move`;
const TOOL = fileURLToPath(new URL('../tools/agent-admin.js', import.meta.url));

async function adminQuery(sql) {
  const client = new pg.Client({ ...testDbConnection, database: bootstrapDatabase });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

let sequelize, User, Organisation, AuthKey, lowercaseUserEmails;
let authCensus, identitySnapshot, setUserEmail, importFirebaseVerified, markFirebaseVerified;
let dir, envFile;

const run = (...args) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [TOOL, '--path', envFile, ...args], {
    env: { ...process.env, DB_FORCE_SYNC: 'false', NODE_ENV: 'test', LOGLEVEL: 'fatal', BETTER_AUTH_ENABLED: 'false' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.on('error', reject);
  child.on('exit', (code) => resolve({ code, stdout }));
});

const emailOf = async (id) => (await sequelize.query('SELECT email, email_verified FROM users WHERE id = :id', { replacements: { id } }))[0][0];

beforeAll(async () => {
  await adminQuery(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
  await adminQuery(`CREATE DATABASE "${database}"`);
  process.env.POSTGRES_DB = database;
  process.env.BETTER_AUTH_ENABLED = 'false';
  await setupRealDatabase();
  ({ User, Organisation, AuthKey, lowercaseUserEmails } = await import('../lib/database.js'));
  sequelize = User.sequelize;
  ({ authCensus, identitySnapshot, setUserEmail, importFirebaseVerified, markFirebaseVerified } = await import('../lib/account-move.js'));
  // better-auth's account table, as its migration makes it, for the census.
  await sequelize.query(`CREATE TABLE IF NOT EXISTS account (id text PRIMARY KEY, "userId" text NOT NULL, "providerId" text NOT NULL, "accountId" text NOT NULL)`);

  await Organisation.create({ id: 'org-a', name: 'A', status: 'active' });
  const legacy = { signupMethod: 'firebase', status: 'active', organisationId: 'org-a', role: 'owner' };
  await User.bulkCreate([
    { id: 'fb-1', name: 'One', email: 'one@example.com', emailVerified: null, ...legacy },
    { id: 'fb-2', name: 'Two', email: 'Two@Example.com', emailVerified: true, ...legacy },
    { id: 'fb-3', name: 'Three', email: 'three@example.com', emailVerified: false, ...legacy },
    { id: 'fb-4', name: 'Clash', email: 'Clash@example.com', emailVerified: true, ...legacy },
    { id: 'ba-1', name: 'Clash too', email: 'clash@example.com', emailVerified: true, signupMethod: 'better-auth', status: 'active', organisationId: 'org-a' },
  ]);
  await AuthKey.create({ key: 'key-one-0123456789abcdefghijklmn', userId: 'fb-1' });
  await AuthKey.create({ key: 'key-two-0123456789abcdefghijklmn', userId: 'fb-2', roleRestriction: { agent: ['read'] } });
  await sequelize.query(`INSERT INTO account (id, "userId", "providerId", "accountId") VALUES ('acc-1', 'fb-2', 'google', 'g-2')`);

  dir = mkdtempSync(join(tmpdir(), 'account-move-'));
  envFile = join(dir, 'empty.env');
  writeFileSync(envFile, '');
}, 120000);

afterAll(async () => {
  rmSync(dir, { recursive: true, force: true });
  await teardownRealDatabase();
  await adminQuery(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
});

describe('auth census', () => {
  it('counts legacy users, keys and moves', async () => {
    const census = await authCensus(sequelize);
    expect(census.legacy).toEqual({
      total: 4, active: 4, verified: 2, unverified: 1, verified_unknown: 1, mixed_case: 2, no_email: 0,
    });
    expect(census.keys).toEqual({ users_with_live_keys: 2, live_keys: 2 });
    expect(census.emailClashes).toBe(1);
    expect(census.moved).toEqual({ byProvider: [{ provider: 'google', users: 1 }], notMoved: 3 });
  });

  it('prints no address and no key from the command line', async () => {
    const { code, stdout } = await run('auth-census');
    expect(code).toBe(0);
    expect(JSON.parse(stdout).legacy.total).toBe(4);
    expect(stdout).not.toMatch(/@|key-one/);
  });
});

describe('identity snapshot', () => {
  it('does not change when a user signs in through better-auth', async () => {
    const before = await identitySnapshot(sequelize);
    // What a better-auth link writes: an account row, and name, picture and email_verified.
    await sequelize.query(`INSERT INTO account (id, "userId", "providerId", "accountId") VALUES ('acc-2', 'fb-1', 'credential', 'fb-1')`);
    await sequelize.query(`UPDATE users SET name = 'New name', picture = 'x', email_verified = true WHERE id = 'fb-1'`);
    expect(await identitySnapshot(sequelize)).toEqual(before);
    await sequelize.query(`UPDATE users SET email_verified = NULL WHERE id = 'fb-1'`);
  });

  it('changes when a key, the organisation or the role changes', async () => {
    const before = await identitySnapshot(sequelize);
    await AuthKey.update({ roleRestriction: { agent: ['invoke'] } }, { where: { key: 'key-two-0123456789abcdefghijklmn' } });
    const after = await identitySnapshot(sequelize);
    expect(after).not.toEqual(before);
    expect(after.filter((line, i) => line !== before[i]).map((line) => line.split('\t')[0])).toEqual(['fb-2']);
    await AuthKey.update({ roleRestriction: { agent: ['read'] } }, { where: { key: 'key-two-0123456789abcdefghijklmn' } });
    await User.update({ role: 'member' }, { where: { id: 'fb-3' } });
    expect((await identitySnapshot(sequelize)).find((l) => l.startsWith('fb-3\t'))).toMatch(/\tmember\t/);
    await User.update({ role: 'owner' }, { where: { id: 'fb-3' } });
  });

  it('holds a hash of the keys, never the keys', async () => {
    const lines = (await identitySnapshot(sequelize)).join('\n');
    expect(lines).not.toMatch(/key-one|key-two/);
  });
});

describe('schema 83: lowercaseUserEmails', () => {
  it('lowercases an address no other row has, and leaves a clash alone', async () => {
    await lowercaseUserEmails();
    expect((await emailOf('fb-2')).email).toBe('two@example.com');
    expect((await emailOf('fb-4')).email).toBe('Clash@example.com');
    expect((await emailOf('ba-1')).email).toBe('clash@example.com');
  });

  it('is a no-op the second time', async () => {
    const before = await identitySnapshot(sequelize);
    await lowercaseUserEmails();
    expect(await identitySnapshot(sequelize)).toEqual(before);
  });
});

describe('set-user-email', () => {
  it('changes the address and marks it verified', async () => {
    await setUserEmail(sequelize, 'fb-3', ' New.Three@Example.com ');
    expect(await emailOf('fb-3')).toEqual({ email: 'new.three@example.com', email_verified: true });
  });

  it('refuses an address another row has, in any case', async () => {
    await expect(setUserEmail(sequelize, 'fb-3', 'TWO@example.com')).rejects.toThrow(/Another user/);
    expect((await emailOf('fb-3')).email).toBe('new.three@example.com');
  });

  it('refuses an unknown user and a bad address', async () => {
    await expect(setUserEmail(sequelize, 'nobody', 'x@example.com')).rejects.toThrow(/No such user/);
    await expect(setUserEmail(sequelize, 'fb-3', 'not-an-address')).rejects.toThrow(/valid email/);
  });
});

describe('import-firebase-verified', () => {
  const exported = {
    users: [
      { localId: 'fb-1', email: 'One@example.com', emailVerified: true, providerUserInfo: [{ providerId: 'google.com' }] },
      { localId: 'fb-2', email: 'two@example.com', emailVerified: true, providerUserInfo: [{ providerId: 'password' }] },
      { localId: 'fb-3', email: 'old@example.com', emailVerified: true, providerUserInfo: [{ providerId: 'github.com' }] },
      { localId: 'gone', email: 'gone@example.com', emailVerified: true },
      { localId: 'fb-4', email: 'clash@example.com', emailVerified: false },
    ],
  };

  it('reports only, by default', async () => {
    const report = await importFirebaseVerified(sequelize, exported);
    expect(report).toEqual({
      inExport: 5, verifiedInExport: 4, noRow: 1, emailDiffers: 1, alreadyVerified: 1, toSet: 1, set: 0,
      providers: { 'google.com': 1, password: 1, 'github.com': 1 },
    });
    expect((await emailOf('fb-1')).email_verified).toBeNull();
  });

  it('sets the flag only where the export says verified and the address matches', async () => {
    const report = await importFirebaseVerified(sequelize, exported, { execute: true });
    expect(report.set).toBe(1);
    expect((await emailOf('fb-1')).email_verified).toBe(true);
    expect((await emailOf('fb-4')).email_verified).toBe(true);
  });

  it('refuses a file that is not a user export', async () => {
    await expect(importFirebaseVerified(sequelize, { foo: 1 })).rejects.toThrow(/user export/);
  });

  it('runs from the command line as a dry run unless told to write', async () => {
    const file = join(dir, 'export.json');
    writeFileSync(file, JSON.stringify(exported));
    const { code, stdout } = await run('import-firebase-verified', '--file', file);
    expect(code).toBe(0);
    expect(stdout).toMatch(/DRY RUN/);
  });
});

describe('mark-firebase-verified', () => {
  beforeAll(async () => {
    await User.bulkCreate([
      { id: 'mfv-null', name: 'N', email: 'mfv-null@example.com', emailVerified: null, signupMethod: 'firebase', status: 'active' },
      { id: 'mfv-false', name: 'F', email: 'mfv-false@example.com', emailVerified: false, signupMethod: 'firebase', status: 'active' },
      { id: 'mfv-noemail', name: 'E', email: '', emailVerified: null, signupMethod: 'firebase', status: 'active' },
      { id: 'mfv-legacy', name: 'L', email: 'mfv-legacy@example.com', emailVerified: null, signupMethod: null, status: 'active' },
      { id: 'mfv-ba', name: 'B', email: 'mfv-ba@example.com', emailVerified: null, signupMethod: 'better-auth', status: 'active' },
    ]);
  });

  it('reports only, by default', async () => {
    const report = await markFirebaseVerified(sequelize);
    expect(report.set).toBe(0);
    expect(report.toSet).toBeGreaterThanOrEqual(1);
    expect((await emailOf('mfv-null')).email_verified).toBeNull();
  });

  it('sets only Firebase rows whose flag is null and that have an address', async () => {
    const before = await markFirebaseVerified(sequelize);
    const report = await markFirebaseVerified(sequelize, { execute: true });
    expect(report.set).toBe(before.toSet);
    expect((await emailOf('mfv-null')).email_verified).toBe(true);
    expect((await emailOf('mfv-false')).email_verified).toBe(false);
    expect((await emailOf('mfv-noemail')).email_verified).toBeNull();
    expect((await emailOf('mfv-legacy')).email_verified).toBeNull();
    expect((await emailOf('mfv-ba')).email_verified).toBeNull();
    expect(report.leftFirebaseFalse).toBeGreaterThanOrEqual(1);
    expect(report.leftNoMethodUnverified).toBeGreaterThanOrEqual(1);
    expect((await markFirebaseVerified(sequelize)).toSet).toBe(0);
  });

  it('includes rows with no signup_method only when asked', async () => {
    const report = await markFirebaseVerified(sequelize, { execute: true, includeNoMethod: true });
    expect(report.set).toBeGreaterThanOrEqual(1);
    expect((await emailOf('mfv-legacy')).email_verified).toBe(true);
    expect((await emailOf('mfv-false')).email_verified).toBe(false);
    expect((await emailOf('mfv-ba')).email_verified).toBeNull();
  });

  it('runs from the command line as a dry run unless told to write', async () => {
    const { code, stdout } = await run('mark-firebase-verified');
    expect(code).toBe(0);
    expect(stdout).toMatch(/DRY RUN/);
    expect(stdout).not.toMatch(/@/);
  });
});
