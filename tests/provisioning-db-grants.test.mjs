/**
 * The database rights of the provisioning service's own user
 * (scripts/provisioning-db-grants.mjs): the fetch handler works with exactly
 * those rights, and a statement outside them is refused.
 *
 * The suite's own database user owns the tables and makes the fixtures. Then
 * every connection the pool hands out is switched to a user that holds only
 * the list, so each query the handler runs is checked against it. The start
 * is checked in a second process that signs in as that user.
 */
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { setupRealDatabase, teardownRealDatabase, Organisation } from './setup/database-test-wrapper.js';
import { testDbConnection, testDbTag, workerDatabase } from './setup/test-db-config.js';
import { makeTestCa } from './setup/test-ca.js';
import { RIGHTS, applyRights, checkRights, grantStatements, quoteIdent } from '../scripts/provisioning-db-grants.mjs';

const REALM = 'sip.prov.test.example';
const PUBLIC_URL = 'https://prov.test.example';
const UA = (model) => `Mozilla/4.0 (compatible; snom${model}-SIP 10.1.184.14 2010.12-00004-g5ae8e3e)`;

describe("the database rights of the provisioning service's own user", () => {
  const role = `prov_rights_${testDbTag}_${process.env.JEST_WORKER_ID || '1'}`;
  const password = randomBytes(16).toString('hex');
  const starter = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'provisioning-start.mjs');
  const stamp = String(Date.now()).slice(-6);
  const mac = (n) => `000413${stamp.slice(-4)}${String(n).padStart(2, '0')}`;
  const organisationId = randomUUID();
  let admin;
  let db;
  let sequelize;
  let service;
  let savedEnv;
  let acquire;
  let ca;
  let trust;
  let phone;
  let token;
  let certificate;

  // Each connection is switched as it leaves the pool, so one made earlier cannot run as the owner.
  const runAs = (statement) => {
    const manager = sequelize.connectionManager;
    manager.getConnection = async (...args) => {
      const connection = await acquire(...args);
      await connection.query(statement);
      return connection;
    };
  };
  const dropRole = async () => {
    const { rows } = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
    if (!rows.length) return;
    await admin.query(`DROP OWNED BY ${quoteIdent(role)}`);
    await admin.query(`DROP ROLE ${quoteIdent(role)}`);
  };
  const fetchFile = (overrides = {}) => service.handleFetch({
    vendor: 'snom',
    trust,
    publicUrl: PUBLIC_URL,
    sourceIp: '192.0.2.10',
    userAgent: UA('D735'),
    token,
    file: `${mac(1).toUpperCase()}.xml`,
    certificate: certificate.certificate,
    ...overrides,
  });
  const device = () => db.Device.findByPk(phone.device.id);
  const lines = () => db.Line.findAll({ where: { phoneId: phone.id }, order: [['position', 'ASC']] });
  // An identity with no line has an empty hash.
  const hashesIn = (xml) => xml.match(/<user_hash idx="\d+" perm="R">[0-9a-f]{32}</g);
  const refused = (statement) => expect(sequelize.query(statement)).rejects.toThrow(/permission denied|must be owner/);
  // A second process that signs in as the user and does what the service does with the database at start.
  const start = (settings) => new Promise((resolve, reject) => {
    const env = { ...process.env, NODE_ENV: 'test', LOGLEVEL: 'warn', POSTGRES_USER: role, POSTGRES_PASSWORD: password };
    delete env.DB_FORCE_SYNC;
    const child = spawn(process.execPath, [starter], { env: { ...env, ...settings }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (data) => { out += data; });
    child.stderr.on('data', (data) => { out += data; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out }));
  });

  beforeAll(async () => {
    savedEnv = { ...process.env };
    process.env.PBX_REGISTRAR_DOMAIN = REALM;
    process.env.PROV_PUBLIC_URL = PUBLIC_URL;
    delete process.env.PBX_RELEASE;
    await setupRealDatabase();
    admin = new pg.Client({ ...testDbConnection, database: workerDatabase() });
    await admin.connect();
    db = await import('../lib/database.js');
    sequelize = db.Device.sequelize;
    acquire = sequelize.connectionManager.getConnection.bind(sequelize.connectionManager);
    service = await import('../lib/provisioning/service.js');
    const { createEntry, createExtension, createPhone } = await import('../lib/pbx/directory.js');
    const { provisionPhone } = await import('../lib/provisioning/phones.js');
    const { loadTrust } = await import('../lib/provisioning/certificate.js');
    ca = makeTestCa('Test Phone');
    trust = { snom: loadTrust(ca.bundlePem, [ca.fingerprint]) };
    certificate = ca.issue(mac(1).toUpperCase());

    // One person with her own extension and five teams: six lines, more than the smaller models carry.
    const organisation = await Organisation.create({ id: organisationId, name: 'Provisioning rights test', capabilities: ['phoneSystem'] });
    const ctx = { organisation, actor: { kind: 'user', userId: null }, dryRun: false };
    const { entry: ada } = await createEntry(ctx, { kind: 'person', name: 'Ada Byron' });
    const { extension: own } = await createExtension(ctx, { number: '100', type: 'ring_all', entryId: ada.id });
    for (const [name, number] of [['Sales', '200'], ['Support', '201'], ['Accounts', '202'], ['Stores', '203'], ['Desk', '204']]) {
      const { entry: team } = await createEntry(ctx, { kind: 'team', name });
      await createExtension(ctx, { number, type: 'ring_all', entryId: team.id, members: [ada.id] });
    }
    // An agent the directory names is looked up in `instances`. None exists: the read is what matters here.
    await db.Extension.update({ params: { noAnswer: { kind: 'agent', instanceId: randomUUID() } } }, { where: { id: own.id }, validate: false });
    ({ phone } = await createPhone(ctx, { kind: 'deskphone', mac: mac(1), model: 'D735', label: 'Ada desk', people: [ada.id] }));
    token = /\/snom\/([a-z2-7]{26})\//.exec((await provisionPhone(ctx, phone.id)).provisioning.url)[1];

    await dropRole();
    await admin.query(`CREATE ROLE ${quoteIdent(role)} LOGIN PASSWORD '${password}'`);
    await applyRights(admin, { role });
    runAs(`SET ROLE ${quoteIdent(role)}`);
  }, 120000);

  afterAll(async () => {
    runAs('RESET ROLE');
    const where = { organisationId };
    for (const model of ['DeviceFetchLog', 'Line', 'PhoneChange', 'PhonePerson', 'PhoneRule', 'Phone', 'Device', 'ExtensionMember', 'PhoneRegistration', 'Extension', 'DirectoryEntry']) {
      await db[model].destroy({ where });
    }
    await Organisation.destroy({ where: { id: organisationId } });
    await dropRole();
    await admin.end();
    ca.remove();
    sequelize.connectionManager.getConnection = acquire;
    process.env = savedEnv;
    await teardownRealDatabase();
  }, 60000);

  test('the user holds exactly the list, and queries run as that user', async () => {
    expect(await checkRights(admin, { role })).toEqual([]);
    const users = await Promise.all(Array.from({ length: 8 }, () => sequelize.query('SELECT current_user AS name', { plain: true })));
    expect(new Set(users.map((user) => user.name))).toEqual(new Set([role]));
  });

  test('a first fetch is served and recorded', async () => {
    const answer = await fetchFile();
    expect(answer).toMatchObject({ status: 200, result: 'served' });
    expect(hashesIn(answer.body)).toHaveLength(6);
    expect(await device()).toMatchObject({ provisioningState: 'fetched', reportedModel: 'D735', firmware: '10.1.184.14' });
    expect((await device()).certificateFingerprint).not.toBeNull();
    expect(await db.DeviceFetchLog.findOne({ where: { deviceId: phone.device.id, result: 'served' } })).not.toBeNull();
  });

  test('a refused fetch flags the phone, and a served one clears a model flag', async () => {
    const other = ca.issue(mac(2).toUpperCase());
    expect(await fetchFile({ certificate: other.certificate })).toMatchObject({ status: 404, result: 'certificate_mac_mismatch' });
    expect((await device()).failure).toBe('wrong_device');
    expect(await fetchFile({ userAgent: UA('D999') })).toMatchObject({ status: 404, result: 'model_not_supported' });
    expect((await device()).failure).toBe('model_not_supported');
    expect((await fetchFile()).status).toBe(200);
    expect((await device()).failure).toBeNull();
  });

  test('a phone that reports another model has its lines worked out again', async () => {
    const version = (await device()).configVersion;
    // Four keys: three extensions, and the rest behind an "Other" key with a new account.
    expect((await fetchFile({ userAgent: UA('D713') })).status).toBe(200);
    expect((await lines()).map((line) => line.kind)).toEqual(['extension', 'extension', 'extension', 'other']);
    // Three keys: the "Other" key moves up and covers one more.
    const answer = await fetchFile({ userAgent: UA('D717') });
    expect(answer.status).toBe(200);
    const now = await lines();
    expect(now.map((line) => [line.position, line.kind])).toEqual([[1, 'extension'], [2, 'extension'], [3, 'other']]);
    expect(now[2].covers).toHaveLength(4);
    expect(hashesIn(answer.body)).toHaveLength(3);
    // Eight keys: every extension has its own line again.
    expect((await fetchFile({ userAgent: UA('D735') })).status).toBe(200);
    expect((await lines()).map((line) => line.kind)).toEqual(Array(6).fill('extension'));
    expect(await db.PhoneRegistration.count({ where: { organisationId, kind: 'device' } })).toBe(6);
    expect(await db.PhoneChange.count({ where: { phoneId: phone.id, 'cause.kind': 'model_reported' } })).toBe(3);
    expect(await device()).toMatchObject({ configVersion: version + 3, reportedModel: 'D735', provisioningState: 'fetched' });
  });

  test('old fetch log rows are purged', async () => {
    const { rows: [old] } = await admin.query(
      `UPDATE device_fetch_logs SET created_at = now() - interval '100 days'
        WHERE id = (SELECT id FROM device_fetch_logs WHERE device_id = $1 LIMIT 1) RETURNING id`,
      [phone.device.id],
    );
    expect(await service.purgeFetchLogs()).toBe(1);
    expect(await db.DeviceFetchLog.findByPk(old.id)).toBeNull();
  });

  test.each([
    'SELECT 1 FROM agents LIMIT 1',
    'SELECT 1 FROM users LIMIT 1',
    'SELECT 1 FROM auth_keys LIMIT 1',
    'SELECT 1 FROM calls LIMIT 1',
    'SELECT 1 FROM metadata LIMIT 1',
    'UPDATE devices SET token_hash = NULL',
    'UPDATE devices SET organisation_id = organisation_id',
    "UPDATE phones SET label = 'x'",
    'UPDATE lines SET endpoint_id = NULL',
    'UPDATE organisations SET name = name',
    'UPDATE phone_registrations SET status = status',
    'UPDATE device_fetch_logs SET result = result',
    'INSERT INTO devices (id) VALUES (gen_random_uuid())',
    'DELETE FROM devices',
    'DELETE FROM phones',
    'DELETE FROM phone_changes',
    'DELETE FROM organisations',
    'TRUNCATE device_fetch_logs',
    'CREATE TABLE made_by_the_service (id integer)',
    'ALTER TABLE devices ADD COLUMN made_by_the_service integer',
    "SELECT setval('line_number_seq', 1)",
  ])('refused: %s', async (statement) => {
    await refused(statement);
  });

  test('with DB_SKIP_SCHEMA_WORK the service starts on the database as that user', async () => {
    const { code, out } = await start({ DB_SKIP_SCHEMA_WORK: 'true' });
    expect(out).not.toMatch(/permission denied|must be owner|is not applied/);
    expect(code).toBe(0);
    const said = JSON.parse(out.split('\n').find((line) => line.startsWith('{"user"')));
    expect(said).toEqual({ user: role, ready: true, purged: expect.any(Number) });
  }, 60000);

  // The start's schema work is not for this user. DB_FORCE_SYNC asks for that work, and wins.
  test.each([
    [{}],
    [{ DB_SKIP_SCHEMA_WORK: 'true', DB_FORCE_SYNC: 'true' }],
  ])('the start is refused with %j', async (settings) => {
    const { code, out } = await start(settings);
    expect(code).not.toBe(0);
    expect(out).toMatch(/permission denied/);
  }, 60000);

  test('the check names a right too many and a right too few, and applying again puts both right', async () => {
    await admin.query(`GRANT SELECT ON agents TO ${quoteIdent(role)}`);
    await admin.query(`GRANT UPDATE (token_hash) ON devices TO ${quoteIdent(role)}`);
    await admin.query(`REVOKE INSERT ON lines FROM ${quoteIdent(role)}`);
    expect(await checkRights(admin, { role })).toEqual([
      'more than the list: SELECT on agents',
      'more than the list: UPDATE on devices (token_hash)',
      'less than the list: INSERT on lines',
    ]);
    await applyRights(admin, { role });
    expect(await checkRights(admin, { role })).toEqual([]);
  });

  test('the statements name every entry of the list once', () => {
    const statements = grantStatements({ role: 'r', database: 'd' }).join('\n');
    for (const right of RIGHTS) {
      const name = quoteIdent(right.table || right.sequence);
      expect(statements.split(`"public".${name} TO`).length - 1).toBe(right.update ? 2 : 1);
    }
  });
});
