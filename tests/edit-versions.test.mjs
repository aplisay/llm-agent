import { setupRealDatabase, teardownRealDatabase, Agent, AgentSet, User, Organisation } from './setup/database-test-wrapper.js';
import { randomUUID } from 'crypto';

/**
 * Versions on agents and agent sets: each write that changes an agent's stored
 * definition raises its version, each write that changes a set raises the set's
 * version once, and reads return both.
 */

const log = { info() {}, warn() {}, error() {}, debug() {}, child() { return log; } };
const VOICE_MODEL = 'livekit:ultravox/ultravox-70b';

function makeReq(body = {}, params = {}, query = {}) {
  return { body, params, query, log };
}

function makeRes(user) {
  return {
    locals: { user },
    statusCode: 200,
    body: undefined,
    status(code) { this.statusCode = code; return this; },
    send(payload) { this.body = payload; return this; },
    json(payload) { this.body = payload; return this; },
  };
}

function transfer(name, target) {
  return {
    name,
    implementation: 'builtin',
    platform: 'transfer_agent',
    description: `Hand the call to ${target}`,
    input_schema: {
      type: 'object',
      properties: {
        agent: { type: 'string', source: 'static', from: `label:${target}` },
        summary: { type: 'string', description: 'Short handover summary' },
      },
    },
  };
}

function member(label, extra = {}) {
  return { label, name: `${label} agent`, modelName: VOICE_MODEL, prompt: `You are the ${label} agent.`, ...extra };
}

function teamDocument() {
  return {
    name: 'Front office',
    agents: [
      member('reception', { functions: [transfer('to_billing', 'billing')] }),
      member('billing', { functions: [transfer('to_orders', 'orders')] }),
      member('orders'),
    ],
  };
}

const versionsOf = (set) => Object.fromEntries(set.agents.map((a) => [a.label, a.version]));

describe('edit versions', () => {
  let routes, user;

  beforeAll(async () => {
    await setupRealDatabase();
    const collection = (await import('../api/paths/agent-sets.js')).default(log);
    const item = (await import('../api/paths/agent-sets/{agentSetId}.js')).default(log);
    const agentItem = (await import('../api/paths/agents/{agentId}.js')).default(log);
    const keys = (await import('../api/paths/agents/{agentId}/keys.js')).default(log);
    const agents = (await import('../api/paths/agents.js')).default(log, {}, {});
    const fromAgent = (await import('../api/paths/agent-sets/from-agent.js')).default(log);
    const service = await import('../lib/agent-set-service.js');
    routes = {
      createSet: collection.POST, listSets: collection.GET, getSet: item.GET, putSet: item.PUT,
      getAgent: agentItem.GET, putAgent: agentItem.PUT, deleteAgent: agentItem.DELETE, putKeys: keys.PUT,
      createAgent: agents.POST, fromAgent: fromAgent.POST, service,
    };
  }, 60000);

  afterAll(async () => {
    await teardownRealDatabase();
  }, 60000);

  beforeEach(async () => {
    const org = await Organisation.create({ id: randomUUID(), name: 'Edit Versions Org' });
    const dbUser = await User.create({
      id: randomUUID(), name: 'Version Tester', email: 'versions@test.example.com', emailVerified: true,
      phone: '+15550000001', phoneVerified: false, picture: '', role: 'owner', organisationId: org.id,
    });
    user = { id: dbUser.id, organisationId: org.id, role: 'owner' };
  });

  async function call(handler, body, params, query) {
    const res = makeRes(user);
    await handler(makeReq(body, params, query), res);
    return res;
  }

  async function createTeam() {
    const res = await call(routes.createSet, teamDocument());
    expect(res.statusCode).toBe(200);
    return res.body;
  }

  const getSet = async (id) => (await call(routes.getSet, {}, { agentSetId: id })).body;
  const memberId = (set, label) => set.agents.find((a) => a.label === label).id;

  test('a new set and its members start at version 1, and every read carries the versions', async () => {
    const created = await createTeam();
    expect(created.version).toBe(1);
    expect(versionsOf(created)).toEqual({ billing: 1, orders: 1, reception: 1 });

    const read = await getSet(created.id);
    expect(read.version).toBe(1);
    expect(versionsOf(read)).toEqual({ billing: 1, orders: 1, reception: 1 });

    const list = (await call(routes.listSets)).body.agentSets;
    const row = list.find((s) => s.id === created.id);
    expect(row.version).toBe(1);
    expect(row.agents.map((a) => a.version)).toEqual([1, 1, 1]);

    const agent = await call(routes.getAgent, {}, { agentId: memberId(created, 'billing') });
    expect(agent.body.version).toBe(1);
  });

  test('a member write that changes the agent raises the agent and the set by one', async () => {
    const created = await createTeam();
    const res = await call(routes.putAgent, { prompt: 'You handle invoices.' }, { agentId: memberId(created, 'billing') });
    expect(res.statusCode).toBe(200);
    expect(res.body.version).toBe(2);
    const read = await getSet(created.id);
    expect(read.version).toBe(2);
    expect(versionsOf(read)).toEqual({ billing: 2, orders: 1, reception: 1 });
  });

  test('a member write that changes nothing, or changes only keys, raises nothing', async () => {
    const created = await createTeam();
    const billing = created.agents.find((a) => a.label === 'billing');
    const same = await call(routes.putAgent, { prompt: billing.prompt, functions: billing.functions }, { agentId: billing.id });
    expect(same.body.version).toBe(1);
    const keysOnly = await call(routes.putAgent, { keys: [{ name: 'CRM', in: 'header', header: 'X-Key', value: 'k1' }] }, { agentId: billing.id });
    expect(keysOnly.statusCode).toBe(200);
    expect(keysOnly.body.version).toBe(1);
    const upsert = await call(routes.putKeys, { keys: [{ name: 'CRM2', in: 'header', header: 'X-Key2', value: 'k2' }] }, { agentId: billing.id });
    expect(upsert.statusCode).toBe(200);
    const read = await getSet(created.id);
    expect(read.version).toBe(1);
    expect(versionsOf(read)).toEqual({ billing: 1, orders: 1, reception: 1 });
  });

  test('writing the same recording key again, in clear or as read back, raises nothing', async () => {
    const created = await createTeam();
    const billing = created.agents.find((a) => a.label === 'billing');
    const recording = { options: { recording: { key: 'made-up-recording-key', url: 'gs://bucket/prefix' } } };
    const first = await call(routes.putAgent, recording, { agentId: billing.id });
    expect(first.body.version).toBe(2);
    const again = await call(routes.putAgent, recording, { agentId: billing.id });
    const andAgain = await call(routes.putAgent, recording, { agentId: billing.id });
    expect([again.body.version, andAgain.body.version]).toEqual([2, 2]);
    const readBack = await call(routes.getAgent, {}, { agentId: billing.id });
    expect(readBack.body.options.recording.key).toMatch(/^enc:/);
    const sentBack = await call(routes.putAgent, { options: readBack.body.options }, { agentId: billing.id });
    expect(sentBack.body.version).toBe(2);
    expect((await getSet(created.id)).version).toBe(2);
    const changedKey = await call(routes.putAgent, { options: { recording: { key: 'another-key', url: 'gs://bucket/prefix' } } }, { agentId: billing.id });
    expect(changedKey.body.version).toBe(3);
  });

  test('a set write raises each changed member once and the set once, and leaves the rest', async () => {
    const created = await createTeam();
    const doc = teamDocument();
    doc.agents[1].prompt = 'You handle invoices.';
    doc.agents[2].prompt = 'You take orders.';
    const res = await call(routes.putSet, doc, { agentSetId: created.id });
    expect(res.statusCode).toBe(200);
    expect(res.body.version).toBe(2);
    expect(versionsOf(res.body)).toEqual({ billing: 2, orders: 2, reception: 1 });

    const again = await call(routes.putSet, doc, { agentSetId: created.id });
    expect(again.body.version).toBe(2);
    expect(versionsOf(again.body)).toEqual({ billing: 2, orders: 2, reception: 1 });
  });

  test('a new name, a removed member or an added member raises the set', async () => {
    const created = await createTeam();
    const renamed = await call(routes.putSet, { ...teamDocument(), name: 'Back office' }, { agentSetId: created.id });
    expect(renamed.body.version).toBe(2);
    expect(versionsOf(renamed.body)).toEqual({ billing: 1, orders: 1, reception: 1 });

    const owner = { userId: user.id, organisationId: user.organisationId };
    const added = await routes.service.patchAgentSetForAgent(created.id, { agents: [member('support')] }, owner);
    expect(added.version).toBe(3);
    expect(versionsOf(added)).toEqual({ billing: 1, orders: 1, reception: 1, support: 1 });

    const removed = await routes.service.patchAgentSetForAgent(created.id, { removeLabels: ['support'] }, owner);
    expect(removed.version).toBe(4);
  });

  test('a patch raises only the member it changes', async () => {
    const created = await createTeam();
    const owner = { userId: user.id, organisationId: user.organisationId };
    const patched = await routes.service.patchAgentSetForAgent(created.id, {
      agents: [member('billing', { functions: [transfer('to_orders', 'orders'), transfer('to_reception', 'reception')] })],
    }, owner);
    expect(patched.version).toBe(2);
    expect(versionsOf(patched)).toEqual({ billing: 2, orders: 1, reception: 1 });
  });

  test('deleting a member raises the set', async () => {
    const created = await createTeam();
    const res = await call(routes.deleteAgent, {}, { agentId: memberId(created, 'orders') });
    expect(res.statusCode).toBe(200);
    const read = await getSet(created.id);
    expect(read.version).toBe(2);
    expect(read.agents.map((a) => a.label)).toEqual(['billing', 'reception']);
  });

  test('a set-less agent has a version, and moving it into a set raises it', async () => {
    const created = await call(routes.createAgent, { modelName: VOICE_MODEL, prompt: 'Hello.', name: 'Solo' });
    expect(created.statusCode).toBe(200);
    expect(created.body.version).toBe(1);
    const changed = await call(routes.putAgent, { prompt: 'Hello there.' }, { agentId: created.body.id });
    expect(changed.body.version).toBe(2);
    const moved = await call(routes.fromAgent, { agentId: created.body.id });
    expect(moved.statusCode).toBe(200);
    expect(moved.body.version).toBe(1);
    expect(moved.body.agents[0].version).toBe(3);
  });

  test('the version columns hold integers that start at 1', async () => {
    const created = await createTeam();
    const set = await AgentSet.findByPk(created.id);
    const rows = await Agent.findAll({ where: { agentSetId: created.id } });
    expect(set.version).toBe(1);
    expect(rows.map((r) => r.version)).toEqual([1, 1, 1]);
  });
});
