import { jest } from '@jest/globals';
import { setupRealDatabase, teardownRealDatabase, Agent, AgentSet, Call, User, Organisation } from './setup/database-test-wrapper.js';
import { randomUUID } from 'crypto';
import { readFile } from 'fs/promises';
import { CHECKED_AGENT_FIELDS } from '../lib/edit-versions.js';
import { usesOf, declarationIn } from './lib/row-reads.js';

/**
 * The row locks a write to an agent or an agent set takes, and their order.
 * Each test holds a lock in a transaction of its own, starts a request,
 * waits until the request is waiting on that lock, then lets it go.
 */

const log = { info() {}, warn() {}, error() {}, debug() {}, child() { return log; } };
const VOICE_MODEL = 'livekit:ultravox/ultravox-70b';

function makeRes(user) {
  return {
    locals: { user },
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    send(payload) { this.body = payload; return this; },
    json(payload) { this.body = payload; return this; },
  };
}

function member(label, extra = {}) {
  return { label, name: `${label} agent`, modelName: VOICE_MODEL, prompt: `You are the ${label} agent.`, ...extra };
}

describe('row locks of agent and agent set writes', () => {
  let routes, user, sequelize, Livekit, patchAgentSetForAgent;

  beforeAll(async () => {
    await setupRealDatabase();
    sequelize = Agent.sequelize;
    const collection = (await import('../api/paths/agent-sets.js')).default(log);
    const item = (await import('../api/paths/agent-sets/{agentSetId}.js')).default(log);
    const agentItem = (await import('../api/paths/agents/{agentId}.js')).default(log);
    const agents = (await import('../api/paths/agents.js')).default(log, {}, {});
    const fromAgent = (await import('../api/paths/agent-sets/from-agent.js')).default(log);
    routes = {
      createSet: collection.POST, putSet: item.PUT, deleteSet: item.DELETE, putAgent: agentItem.PUT, createAgent: agents.POST,
      fromAgent: fromAgent.POST,
    };
    Livekit = (await import('../lib/handlers/livekit.js')).default;
    ({ patchAgentSetForAgent } = await import('../lib/agent-set-service.js'));
  }, 60000);

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await teardownRealDatabase();
  }, 60000);

  beforeEach(async () => {
    const org = await Organisation.create({ id: randomUUID(), name: 'Locks Org' });
    const dbUser = await User.create({
      id: randomUUID(), name: 'Lock Tester', email: 'locks@test.example.com', emailVerified: true,
      phone: '+15550000005', phoneVerified: false, picture: '', role: 'owner', organisationId: org.id,
    });
    user = { id: dbUser.id, organisationId: org.id, role: 'owner' };
  });

  async function call(handler, body = {}, params = {}, query = {}) {
    const res = makeRes(user);
    await handler({ body, params, query, log }, res);
    return res;
  }

  async function createTeam() {
    const res = await call(routes.createSet, { name: 'Team', agents: [member('reception'), member('billing')] });
    expect(res.statusCode).toBe(200);
    return res.body;
  }

  async function createAgent(name) {
    const res = await call(routes.createAgent, { modelName: VOICE_MODEL, prompt: 'Hello.', name });
    expect(res.statusCode).toBe(200);
    return res.body;
  }

  /** A call row for `agentId`, made in a transaction as the workers' call route makes it. */
  const callRow = (agentId) => sequelize.transaction((transaction) => Call.create({
    id: randomUUID(), agentId, userId: user.id, organisationId: user.organisationId,
    callerId: '+441', calledId: '+442', platform: 'livekit',
  }, { transaction }));

  /** Rejects when `promise` takes longer than `ms`. */
  const within = (ms, promise, what) => Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${what} waited more than ${ms} ms`)), ms)),
  ]);

  /** A voice vendor that does not answer until `release()`, then lists one voice. */
  function silentVendor() {
    let release;
    const answered = new Promise((resolve) => { release = resolve; });
    const asked = jest.spyOn(Livekit, 'voices', 'get')
      .mockImplementation(() => answered.then(() => ({ ultravox: { 'en-GB': [{ name: 'Mark', gender: 'male' }] } })));
    return { asked, release };
  }

  async function until(predicate, what) {
    const deadline = Date.now() + 5000;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  /** Resolves once some query in this database is waiting on a lock. */
  async function waitForLockWait() {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const [rows] = await sequelize.query(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
      if (rows[0].n > 0) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('no query waited on a lock');
  }

  test('a set delete waits for the set row before it touches a member, so a member write holding the set finishes', async () => {
    const set = await createTeam();
    const billing = set.agents.find((a) => a.label === 'billing');
    const held = await sequelize.transaction();
    let deleting;
    try {
      await AgentSet.findOne({ where: { id: set.id }, transaction: held, lock: held.LOCK.NO_KEY_UPDATE });
      deleting = call(routes.deleteSet, {}, { agentSetId: set.id });
      await waitForLockWait();
      await sequelize.query('UPDATE agents SET prompt = :prompt WHERE id = :id',
        { replacements: { prompt: 'Written while the set was held.', id: billing.id }, transaction: held });
      await held.commit();
    }
    catch (err) {
      await held.rollback().catch(() => {});
      throw err;
    }

    expect((await deleting).statusCode).toBe(200);
    expect(await AgentSet.findByPk(set.id)).toBeNull();
  });

  test('moving an agent into a set while a write holds the agent: the move waits, and counts both changes', async () => {
    const solo = await createAgent('Solo');
    const held = await sequelize.transaction();
    let moving;
    try {
      await Agent.findOne({ where: { id: solo.id }, transaction: held, lock: held.LOCK.NO_KEY_UPDATE });
      moving = call(routes.fromAgent, { agentId: solo.id });
      await waitForLockWait();
      await sequelize.query('UPDATE agents SET prompt = :prompt, version = version + 1 WHERE id = :id',
        { replacements: { prompt: 'Written while held.', id: solo.id }, transaction: held });
      await held.commit();
    }
    catch (err) {
      await held.rollback().catch(() => {});
      throw err;
    }
    const moved = await moving;
    expect(moved.statusCode).toBe(200);
    const after = await Agent.findByPk(solo.id);
    expect([after.version, after.prompt, after.agentSetId]).toEqual([3, 'Written while held.', moved.body.id]);
  });

  test('a write to an agent that is moved into a set before the write locks it is written as a member, and raises the set', async () => {
    const solo = await createAgent('Solo');
    const held = await sequelize.transaction();
    let writing;
    let set;
    try {
      await Agent.findOne({ where: { id: solo.id }, transaction: held, lock: held.LOCK.UPDATE });
      set = await AgentSet.create({ name: 'Moved', userId: user.id, organisationId: user.organisationId }, { transaction: held });
      await sequelize.query("UPDATE agents SET agent_set_id = :set, label = 'solo', version = version + 1 WHERE id = :id",
        { replacements: { set: set.id, id: solo.id }, transaction: held });
      writing = call(routes.putAgent, { prompt: 'Written as a member.' }, { agentId: solo.id });
      await waitForLockWait();
      await held.commit();
    }
    catch (err) {
      await held.rollback().catch(() => {});
      throw err;
    }
    expect((await writing).statusCode).toBe(200);
    expect((await AgentSet.findByPk(set.id)).version).toBe(2);
    expect((await Agent.findByPk(solo.id)).version).toBe(3);
  });

  test('while a write waits for a voice vendor that does not answer, other writes and call rows do not wait', async () => {
    const solo = await createAgent('Solo');
    const set = await createTeam();
    const billing = set.agents.find((a) => a.label === 'billing');
    const vendor = silentVendor();
    const voice = { options: { tts: { voice: 'Mark' } } };
    const owner = { userId: user.id, organisationId: user.organisationId };

    const waitingSolo = call(routes.putAgent, voice, { agentId: solo.id });
    const waitingMember = call(routes.putAgent, voice, { agentId: billing.id });
    const waitingPatch = patchAgentSetForAgent(set.id, { agents: [{ label: 'billing', ...voice, prompt: 'Patched.' }] }, owner);
    let quick;
    try {
      await until(() => vendor.asked.mock.calls.length >= 3, 'the three writes to ask the vendor');
      quick = await within(3000, Promise.all([
        call(routes.putAgent, { prompt: 'Solo, changed meanwhile.' }, { agentId: solo.id }),
        call(routes.putAgent, { prompt: 'Reception, changed meanwhile.' }, { agentId: set.agents.find((a) => a.label === 'reception').id }),
        call(routes.putSet, { name: 'Renamed meanwhile', agents: [member('reception'), member('billing')] }, { agentSetId: set.id }),
        callRow(solo.id),
        callRow(billing.id),
      ]), 'the other writes and call rows');
    }
    finally {
      vendor.release();
    }
    expect(quick.slice(0, 3).map((r) => r.statusCode)).toEqual([200, 200, 200]);
    const [soloRes, memberRes, patched] = await Promise.all([waitingSolo, waitingMember, waitingPatch]);
    expect([soloRes.statusCode, memberRes.statusCode]).toEqual([200, 200]);
    expect(patched.agents.find((a) => a.label === 'billing').prompt).toBe('Patched.');
    const after = await Agent.findByPk(solo.id);
    expect(after.prompt).toBe('Solo, changed meanwhile.');
    expect(after.options.tts.voice).toBe('Mark');
  });

  test('a write whose agent changes between its check and its transaction on every try answers 409 and writes nothing', async () => {
    const solo = await createAgent('Solo');
    let n = 0;
    jest.spyOn(Livekit, 'voices', 'get').mockImplementation(async () => {
      n += 1;
      await sequelize.query("UPDATE agents SET options = jsonb_build_object('transferTone', jsonb_build_object('gapMs', :gap)) WHERE id = :id",
        { replacements: { gap: n * 1000, id: solo.id } });
      return { ultravox: { 'en-GB': [{ name: 'Mark', gender: 'male' }] } };
    });
    const res = await call(routes.putAgent, { options: { tts: { voice: 'Mark' } } }, { agentId: solo.id });
    expect(res.statusCode).toBe(409);
    expect(res.body).toEqual({ code: 'write_conflict', message: 'The agent changed while this write was being checked. Send it again.' });
    expect(n).toBe(3);
    expect((await Agent.findByPk(solo.id)).options?.tts?.voice).toBeUndefined();
  });

  test('under its lock a write compares the fields its checks read, with label and set, and no others', async () => {
    jest.spyOn(Livekit, 'voices', 'get').mockResolvedValue({ ultravox: { 'en-GB': [{ name: 'Mark', gender: 'male' }] } });
    const agent = Agent.build({
      name: 'Read', description: 'Every field set.', modelName: VOICE_MODEL, prompt: 'Hello.', userId: user.id, organisationId: user.organisationId,
      options: { tts: { voice: 'Mark', speed: 1.1 }, transferTone: { frequency: 'low', gapMs: 1000 } },
      functions: [{ name: 'end_call', implementation: 'builtin', platform: 'hangup', description: 'End the call', input_schema: { type: 'object', properties: {} } }],
      keys: [{ name: 'CRM', in: 'header', header: 'X-Key', value: 'k1' }],
    });
    const read = new Set();
    const recorded = (values) => new Proxy(values, {
      get(target, key) {
        if (typeof key === 'string') read.add(key);
        return target[key];
      },
    });
    agent.dataValues = recorded(agent.dataValues);
    agent._previousDataValues = recorded(agent._previousDataValues);
    for (const check of Object.values(Agent.options.validate)) {
      await check.call(agent);
    }
    const notWritten = ['id', 'userId', 'organisationId', 'version', 'createdAt', 'updatedAt'];
    const readByChecks = Object.keys(Agent.getAttributes()).filter((field) => !notWritten.includes(field) && read.has(field));
    expect([...CHECKED_AGENT_FIELDS].sort()).toEqual([...new Set([...readByChecks, 'label', 'agentSetId'])].sort());
  });

  test('the fields compared under the lock are the fields any branch of the checks reads, found from their source', async () => {
    const source = await readFile(new URL('../lib/database.js', import.meta.url), 'utf8');
    const attributes = Agent.getAttributes();
    const read = new Set();
    const unknown = [];
    const todo = Object.values(Agent.options.validate).map((check) => ({ what: `the check ${check.name}`, body: check.toString(), self: 'this' }));
    for (const [field, attribute] of Object.entries(attributes)) {
      for (const [name, check] of Object.entries(attribute.validate || {})) {
        if (typeof check === 'function') todo.push({ what: `the ${field} check ${name}`, body: check.toString(), self: 'this' });
      }
    }
    const queued = new Set();
    const readField = (field) => {
      read.add(field);
      if (attributes[field].get && !queued.has(`get ${field}`)) {
        queued.add(`get ${field}`);
        todo.push({ what: `the ${field} getter`, body: attributes[field].get.toString(), self: 'this' });
      }
    };
    while (todo.length) {
      const { what, body, self } = todo.shift();
      const uses = usesOf(body, self);
      for (const member of uses.members) {
        if (attributes[member]) readField(member);
        else if (member !== 'isNewRecord') unknown.push(`${what}: ${self}.${member}`);
      }
      for (const { method, arg } of uses.calls) {
        if (['get', 'getDataValue', 'previous', 'changed'].includes(method) && attributes[arg]) readField(arg);
        else unknown.push(`${what}: ${self}.${method}('${arg}')`);
      }
      for (const name of uses.handedTo.filter((name) => !queued.has(name))) {
        queued.add(name);
        const helper = declarationIn(source, name);
        if (!helper) unknown.push(`${what} hands the row to ${name}, which lib/database.js does not declare`);
        else if (helper.fields) helper.fields.forEach((field) => (attributes[field] ? readField(field) : unknown.push(`${name} takes ${field}`)));
        else todo.push({ what: name, body: helper.body, self: helper.param });
      }
      unknown.push(...uses.other.map((use) => `${what}: ${use}`));
    }
    expect(unknown).toEqual([]);
    const notWritten = ['id', 'userId', 'organisationId', 'version', 'createdAt', 'updatedAt'];
    const readByChecks = [...read].filter((field) => !notWritten.includes(field));
    expect([...CHECKED_AGENT_FIELDS].sort()).toEqual([...new Set([...readByChecks, 'label', 'agentSetId'])].sort());
  });

  /** Holds `write` in its check while another write sends `meanwhile` to `agentId`, then lets it go on. */
  async function raceHeldWrite(write, agentId, meanwhile) {
    const vendor = silentVendor();
    const held = write();
    let other;
    try {
      await until(() => vendor.asked.mock.calls.length >= 1, 'the write to ask the vendor');
      other = await call(routes.putAgent, meanwhile, { agentId });
    }
    finally {
      vendor.release();
    }
    return { held: await held, other, checks: vendor.asked.mock.calls.length };
  }

  const voice = { options: { tts: { voice: 'Mark' } } };

  test.each([
    ['its prompt, name and description', 'once', 1, { prompt: 'Changed meanwhile.', name: 'Renamed', description: 'Described meanwhile.' }],
    ['its options', 'twice', 2, { options: { transferTone: true } }],
    ['its functions', 'twice', 2, { functions: [] }],
  ])('an agent write held in its check while another write changes %s runs its checks %s', async (_, __, checks, meanwhile) => {
    const solo = await createAgent('Solo');
    const race = await raceHeldWrite(() => call(routes.putAgent, voice, { agentId: solo.id }), solo.id, meanwhile);
    expect([race.other.statusCode, race.held.statusCode]).toEqual([200, 200]);
    expect(race.checks).toBe(checks);
    const after = await Agent.findByPk(solo.id);
    expect(after.options.tts.voice).toBe('Mark');
    expect(after.version).toBe(3);
    if (meanwhile.prompt) expect([after.prompt, after.name]).toEqual([meanwhile.prompt, meanwhile.name]);
  });

  test.each([
    ['prompt', 'once', 1, { prompt: 'Reception, changed meanwhile.' }],
    ['functions', 'twice', 2, { functions: [] }],
  ])('a set write held in its check while another write changes a member\'s %s runs its checks %s', async (_, __, checks, meanwhile) => {
    const set = await createTeam();
    const owner = { userId: user.id, organisationId: user.organisationId };
    const reception = set.agents.find((a) => a.label === 'reception');
    const race = await raceHeldWrite(
      () => patchAgentSetForAgent(set.id, { agents: [{ label: 'billing', ...voice }] }, owner), reception.id, meanwhile);
    expect(race.other.statusCode).toBe(200);
    expect(race.held.agents.find((a) => a.label === 'billing').options.tts.voice).toBe('Mark');
    expect(race.checks).toBe(checks);
    expect((await AgentSet.findByPk(set.id)).version).toBe(3);
  });

  test('many writes at once that change only the prompt, some sending the options as they are, are all taken', async () => {
    const BURST = 40;
    const solo = await createAgent('Solo');
    const options = { recording: { key: 'made-up-recording-key', url: 'gs://bucket/prefix' } };
    expect((await call(routes.putAgent, { options }, { agentId: solo.id })).statusCode).toBe(200);
    const set = await createTeam();
    const billing = set.agents.find((a) => a.label === 'billing');
    const owner = { userId: user.id, organisationId: user.organisationId };
    const prompts = Array.from({ length: BURST }, (_, i) => `Prompt ${i}.`);
    const results = await Promise.all([
      ...prompts.map((prompt) => call(routes.putAgent, { prompt, options }, { agentId: solo.id })),
      ...prompts.map((prompt) => call(routes.putAgent, { prompt }, { agentId: billing.id })),
      ...prompts.map((prompt) => patchAgentSetForAgent(set.id, { agents: [{ label: 'reception', prompt }] }, owner)
        .then(() => ({ statusCode: 200 }), (err) => ({ statusCode: err.status, body: err.message }))),
    ]);
    expect(results.filter((r) => r.statusCode !== 200).map((r) => r.body)).toEqual([]);
    expect((await Agent.findByPk(solo.id)).version).toBe(2 + BURST);
    expect((await Agent.findByPk(billing.id)).version).toBe(1 + BURST);
    expect((await AgentSet.findByPk(set.id)).version).toBe(1 + 2 * BURST);
  });

  test('a call row for a set-less agent is made while a write to that agent holds its row', async () => {
    const solo = await createAgent('Solo');
    let release;
    const released = new Promise((resolve) => { release = resolve; });
    const save = Agent.prototype.save;
    const saving = jest.spyOn(Agent.prototype, 'save').mockImplementation(async function held(options, ...rest) {
      if (options?.validate === false) await released;
      return save.call(this, options, ...rest);
    });

    const writing = call(routes.putAgent, { prompt: 'Held.' }, { agentId: solo.id });
    try {
      await until(() => saving.mock.calls.some(([options]) => options?.validate === false), 'the write to hold the row');
      await within(3000, callRow(solo.id), 'the call row');
    }
    finally {
      release();
    }
    expect((await writing).statusCode).toBe(200);
  });
});
