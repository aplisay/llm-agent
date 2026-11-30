import { setupRealDatabase, teardownRealDatabase, Agent, User, Organisation } from './setup/database-test-wrapper.js';
import { randomUUID } from 'crypto';
import { stepOff } from '../lib/schema-guards.js';

/**
 * Before the edit versions upgrade: a write that sends a base version is
 * refused with 503 and writes nothing. A write with no base works as before.
 */

const log = { info() {}, warn() {}, error() {}, debug() {}, child() { return log; } };

function makeRes(user) {
  return {
    locals: { user },
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    send(payload) { this.body = payload; return this; },
    json(payload) { this.body = payload; return this; },
  };
}

describe('with the edit versions step off', () => {
  let routes, user, set;

  beforeAll(async () => {
    await setupRealDatabase();
    const collection = (await import('../api/paths/agent-sets.js')).default(log);
    const item = (await import('../api/paths/agent-sets/{agentSetId}.js')).default(log);
    const agentItem = (await import('../api/paths/agents/{agentId}.js')).default(log);
    routes = { createSet: collection.POST, putSet: item.PUT, deleteSet: item.DELETE, putAgent: agentItem.PUT, deleteAgent: agentItem.DELETE };
    const org = await Organisation.create({ id: randomUUID(), name: 'Versions Off Org' });
    const dbUser = await User.create({
      id: randomUUID(), name: 'Off Tester', email: 'off@test.example.com', emailVerified: true,
      phone: '+15550000003', phoneVerified: false, picture: '', role: 'owner', organisationId: org.id,
    });
    user = { id: dbUser.id, organisationId: org.id, role: 'owner' };
    const res = makeRes(user);
    await routes.createSet({ body: { name: 'Off', agents: [{ label: 'a', modelName: 'text:openai/gpt-4o', type: 'text', prompt: 'p' }] }, params: {}, query: {}, log }, res);
    set = res.body;
    stepOff('editVersions');
  }, 60000);

  afterAll(async () => {
    await teardownRealDatabase();
  }, 60000);

  async function call(handler, body, params, query = {}) {
    const res = makeRes(user);
    await handler({ body, params, query, log }, res);
    return res;
  }

  const notReady = { code: 'versions_not_ready', message: 'This server cannot check versions until its database is upgraded. Send the write without baseVersion.' };

  test('every write that sends a base answers 503 versions_not_ready and writes nothing', async () => {
    const agentId = set.agents[0].id;
    const answers = [
      await call(routes.putAgent, { prompt: 'changed', baseVersion: 1 }, { agentId }),
      await call(routes.putSet, { agents: [{ label: 'a', modelName: 'text:openai/gpt-4o', type: 'text', prompt: 'changed' }], baseVersion: 1 }, { agentSetId: set.id }),
      await call(routes.deleteAgent, {}, { agentId }, { baseVersion: '1' }),
      await call(routes.deleteSet, {}, { agentSetId: set.id }, { baseVersion: '1' }),
    ];
    expect(answers.map((r) => [r.statusCode, r.body])).toEqual(Array(4).fill([503, notReady]));
    expect((await Agent.findByPk(agentId)).prompt).toBe('p');
  });

  test('a write with no base is taken and raises nothing', async () => {
    const agentId = set.agents[0].id;
    const res = await call(routes.putAgent, { prompt: 'changed' }, { agentId });
    expect(res.statusCode).toBe(200);
    const row = await Agent.findByPk(agentId);
    expect(row.prompt).toBe('changed');
    expect(row.version).toBe(1);
  });
});
