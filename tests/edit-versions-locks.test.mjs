import { setupRealDatabase, teardownRealDatabase, Agent, AgentSet, User, Organisation } from './setup/database-test-wrapper.js';
import { randomUUID } from 'crypto';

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
  let routes, user, sequelize;

  beforeAll(async () => {
    await setupRealDatabase();
    sequelize = Agent.sequelize;
    const collection = (await import('../api/paths/agent-sets.js')).default(log);
    const item = (await import('../api/paths/agent-sets/{agentSetId}.js')).default(log);
    const agentItem = (await import('../api/paths/agents/{agentId}.js')).default(log);
    routes = { createSet: collection.POST, deleteSet: item.DELETE, putAgent: agentItem.PUT };
  }, 60000);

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
});
