import { setupRealDatabase, teardownRealDatabase, User, Organisation } from './setup/database-test-wrapper.js';
import { randomUUID } from 'crypto';

/**
 * A write that names the version it started from is refused with 409 when the
 * agent or set has changed since. A write with no base is applied as before,
 * and a log line names it.
 */

// Writes log on the request's logger: `logged` is that one, and `moduleLogged` the logger the routes are made with.
const logged = [];
const moduleLogged = [];
const reqLog = {
  info(obj, msg) { logged.push({ obj, msg }); }, warn() {}, error() {}, debug() {}, child() { return reqLog; },
};
const log = {
  info(obj, msg) { moduleLogged.push({ obj, msg }); }, warn() {}, error() {}, debug() {}, child() { return log; },
};
const VOICE_MODEL = 'livekit:ultravox/ultravox-70b';
const NO_BASE = 'agent set written with no baseVersion';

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

/** The transfer as PUT /agents/{id} takes it: the target by agent id, as stored. */
function transferById(name, set, target) {
  const fn = transfer(name, target);
  fn.input_schema.properties.agent.from = set.agents.find((a) => a.label === target).id;
  return fn;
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

const functionNamesOf = (set, label) => set.agents.find((a) => a.label === label).functions.map((f) => f.name);

describe('edit version checks', () => {
  let routes, user, owner;

  beforeAll(async () => {
    await setupRealDatabase();
    const collection = (await import('../api/paths/agent-sets.js')).default(log);
    const item = (await import('../api/paths/agent-sets/{agentSetId}.js')).default(log);
    const agentItem = (await import('../api/paths/agents/{agentId}.js')).default(log);
    const { writeSet } = await import('../api/paths/agent-sets.js');
    const agents = (await import('../api/paths/agents.js')).default(log, {}, {});
    routes = {
      createAgent: agents.POST, createSet: collection.POST, getSet: item.GET, putSet: item.PUT, deleteSet: item.DELETE,
      putAgent: agentItem.PUT, deleteAgent: agentItem.DELETE, writeSet,
    };
  }, 60000);

  afterAll(async () => {
    await teardownRealDatabase();
  }, 60000);

  beforeEach(async () => {
    logged.length = 0;
    moduleLogged.length = 0;
    const org = await Organisation.create({ id: randomUUID(), name: 'Version Checks Org' });
    const dbUser = await User.create({
      id: randomUUID(), name: 'Check Tester', email: 'checks@test.example.com', emailVerified: true,
      phone: '+15550000002', phoneVerified: false, picture: '', role: 'owner', organisationId: org.id,
    });
    user = { id: dbUser.id, organisationId: org.id, role: 'owner' };
    owner = user;
  });

  async function call(handler, body = {}, params = {}, query = {}) {
    const res = makeRes(user);
    await handler({ body, params, query, log: reqLog }, res);
    return res;
  }

  async function createTeam() {
    const res = await call(routes.createSet, teamDocument());
    expect(res.statusCode).toBe(200);
    return res.body;
  }

  const getSet = async (id) => (await call(routes.getSet, {}, { agentSetId: id })).body;
  const memberOf = (set, label) => set.agents.find((a) => a.label === label);

  describe('a link saved while an older copy of the same member is about to be written', () => {
    test('the older copy, sent with its base, is refused and the link stays', async () => {
      const read = await createTeam();
      const billing = memberOf(read, 'billing');

      const link = await call(routes.putAgent, {
        functions: [...billing.functions, transferById('to_reception', read, 'reception')],
        baseVersion: billing.version,
      }, { agentId: billing.id });
      expect(link.statusCode).toBe(200);
      expect(link.body.version).toBe(billing.version + 1);

      const old = await call(routes.putAgent, {
        functions: billing.functions,
        baseVersion: billing.version,
      }, { agentId: billing.id });
      expect(old.statusCode).toBe(409);
      expect(old.body).toEqual({
        code: 'version_conflict',
        message: 'The agent changed after you read it. Read it again and retry.',
        baseVersion: billing.version,
        currentVersion: billing.version + 1,
        changed: [{ agentId: billing.id, label: 'billing' }],
      });
      expect(functionNamesOf(await getSet(read.id), 'billing')).toEqual(['to_orders', 'to_reception']);
    });

    test('a set write built from the older read, sent with its base, is refused and the link stays', async () => {
      const read = await createTeam();
      const billing = memberOf(read, 'billing');
      const link = await call(routes.putAgent, {
        functions: [...billing.functions, transferById('to_reception', read, 'reception')],
        baseVersion: billing.version,
      }, { agentId: billing.id });
      expect(link.statusCode).toBe(200);

      const old = await call(routes.putSet, { ...teamDocument(), baseVersion: read.version }, { agentSetId: read.id });
      expect(old.statusCode).toBe(409);
      expect(old.body).toEqual({
        code: 'version_conflict',
        message: 'The agent set changed after you read it. Read it again and retry.',
        baseVersion: 1,
        currentVersion: 2,
      });
      expect(functionNamesOf(await getSet(read.id), 'billing')).toEqual(['to_orders', 'to_reception']);
    });

    test('with no base the older copy is applied over the link, and a log line names the write', async () => {
      const read = await createTeam();
      const billing = memberOf(read, 'billing');
      const link = await call(routes.putAgent, {
        functions: [...billing.functions, transferById('to_reception', read, 'reception')],
        baseVersion: billing.version,
      }, { agentId: billing.id });
      expect(link.statusCode).toBe(200);
      expect(logged.filter((l) => l.msg === NO_BASE)).toEqual([]);

      const old = await call(routes.putAgent, { functions: billing.functions }, { agentId: billing.id });
      expect(old.statusCode).toBe(200);
      expect(old.body.version).toBe(billing.version + 2);
      expect(functionNamesOf(await getSet(read.id), 'billing')).toEqual(['to_orders']);
      expect(logged.filter((l) => l.msg === NO_BASE).map((l) => l.obj)).toEqual([{
        agentSetId: read.id, agentId: billing.id, operation: 'updateAgent', userId: user.id, organisationId: user.organisationId,
      }]);
      expect(moduleLogged.filter((l) => l.msg === NO_BASE)).toEqual([]);
    });
  });

  test('an autosave from a read taken before the link is refused; after a new read it is taken', async () => {
    const read = await createTeam();
    const reception = memberOf(read, 'reception');
    const link = await call(routes.putAgent, {
      functions: [...reception.functions, transferById('to_orders', read, 'orders')],
      baseVersion: reception.version,
    }, { agentId: reception.id });
    expect(link.statusCode).toBe(200);

    const autosave = await call(routes.putAgent, { prompt: 'Greet callers warmly.', baseVersion: reception.version }, { agentId: reception.id });
    expect(autosave.statusCode).toBe(409);

    const fresh = memberOf(await getSet(read.id), 'reception');
    const retry = await call(routes.putAgent, { prompt: 'Greet callers warmly.', baseVersion: fresh.version }, { agentId: reception.id });
    expect(retry.statusCode).toBe(200);
    const after = memberOf(await getSet(read.id), 'reception');
    expect(after.prompt).toBe('Greet callers warmly.');
    expect(after.functions.map((f) => f.name)).toEqual(['to_billing', 'to_orders']);
  });

  test('writes to different members from the same read both stand', async () => {
    const read = await createTeam();
    const billing = memberOf(read, 'billing');
    const orders = memberOf(read, 'orders');
    const a = await call(routes.putAgent, { prompt: 'You handle invoices.', baseVersion: billing.version }, { agentId: billing.id });
    const b = await call(routes.putAgent, { prompt: 'You take orders.', baseVersion: orders.version }, { agentId: orders.id });
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    const after = await getSet(read.id);
    expect(memberOf(after, 'billing').prompt).toBe('You handle invoices.');
    expect(memberOf(after, 'orders').prompt).toBe('You take orders.');
    expect(after.version).toBe(3);
  });

  test('writes to different fields of the same member from the same read: the second is refused', async () => {
    const read = await createTeam();
    const billing = memberOf(read, 'billing');
    const a = await call(routes.putAgent, { prompt: 'You handle invoices.', baseVersion: billing.version }, { agentId: billing.id });
    const b = await call(routes.putAgent, { functions: [], baseVersion: billing.version }, { agentId: billing.id });
    expect([a.statusCode, b.statusCode]).toEqual([200, 409]);
  });

  test('two writes sent at once with the same base: one is taken and one is refused', async () => {
    const read = await createTeam();
    const billing = memberOf(read, 'billing');
    const results = await Promise.all([
      call(routes.putAgent, { prompt: 'First.', baseVersion: billing.version }, { agentId: billing.id }),
      call(routes.putAgent, { prompt: 'Second.', baseVersion: billing.version }, { agentId: billing.id }),
    ]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    const winner = results.find((r) => r.statusCode === 200).body.prompt;
    expect(memberOf(await getSet(read.id), 'billing').prompt).toBe(winner);
  });

  test('two writes to a set-less agent sent at once with the same base: one is taken and one is refused', async () => {
    const created = await call(routes.createAgent, { modelName: VOICE_MODEL, prompt: 'Hello.', name: 'Solo' });
    expect(created.statusCode).toBe(200);
    const results = await Promise.all([
      call(routes.putAgent, { prompt: 'First.', baseVersion: 1 }, { agentId: created.body.id }),
      call(routes.putAgent, { prompt: 'Second.', baseVersion: 1 }, { agentId: created.body.id }),
    ]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  });

  test('a set write with the current base is taken, and is logged only when it sends none', async () => {
    const read = await createTeam();
    const doc = teamDocument();
    doc.agents[2].prompt = 'You take orders.';
    const res = await call(routes.putSet, { ...doc, baseVersion: read.version }, { agentSetId: read.id });
    expect(res.statusCode).toBe(200);
    expect(res.body.version).toBe(2);
    expect(logged.filter((l) => l.msg === NO_BASE)).toEqual([]);
    const unversioned = await call(routes.putSet, teamDocument(), { agentSetId: read.id });
    expect(unversioned.statusCode).toBe(200);
    expect(logged.filter((l) => l.msg === NO_BASE).map((l) => l.obj)).toEqual([{
      agentSetId: read.id, operation: 'updateAgentSet', userId: user.id, organisationId: user.organisationId,
    }]);
  });

  test('a delete with a stale base deletes nothing; with the current base it deletes', async () => {
    const read = await createTeam();
    const orders = memberOf(read, 'orders');
    await call(routes.putAgent, { prompt: 'You take orders.' }, { agentId: orders.id });
    const stale = await call(routes.deleteAgent, {}, { agentId: orders.id }, { baseVersion: String(orders.version) });
    expect(stale.statusCode).toBe(409);
    expect(memberOf(await getSet(read.id), 'orders')).toBeDefined();
    const current = await call(routes.deleteAgent, {}, { agentId: orders.id }, { baseVersion: String(orders.version + 1) });
    expect(current.statusCode).toBe(200);
    expect(memberOf(await getSet(read.id), 'orders')).toBeUndefined();

    const staleSet = await call(routes.deleteSet, {}, { agentSetId: read.id }, { baseVersion: String(read.version) });
    expect(staleSet.statusCode).toBe(409);
    expect(await getSet(read.id)).toMatchObject({ id: read.id });
    const set = await getSet(read.id);
    const deleted = await call(routes.deleteSet, {}, { agentSetId: read.id }, { baseVersion: String(set.version) });
    expect(deleted.statusCode).toBe(200);
  });

  test('a delete with baseVersion in its body is refused with 400 and deletes nothing', async () => {
    const read = await createTeam();
    const orders = memberOf(read, 'orders');
    const agentRes = await call(routes.deleteAgent, { baseVersion: 99 }, { agentId: orders.id });
    expect([agentRes.statusCode, agentRes.body]).toEqual([400, { message: 'A delete takes baseVersion in the query string, not in the body.' }]);
    const setRes = await call(routes.deleteSet, { baseVersion: 99 }, { agentSetId: read.id });
    expect(setRes.statusCode).toBe(400);
    const after = await getSet(read.id);
    expect(memberOf(after, 'orders')).toBeDefined();
  });

  describe('a write that names the versions of the members it changes', () => {
    const byLabel = (doc) => new Map(doc.map((m) => [m.label, m]));

    test('is refused when one of those members has moved, naming it, and writes nothing', async () => {
      const read = await createTeam();
      const billing = memberOf(read, 'billing');
      await call(routes.putAgent, { prompt: 'Changed elsewhere.' }, { agentId: billing.id });
      const memberVersions = Object.fromEntries(read.agents.map((a) => [a.label, a.version]));
      await expect(routes.writeSet({
        setId: read.id, user: owner, patch: true, memberVersions,
        byLabel: byLabel([member('billing', { prompt: 'From memory.' }), member('orders', { prompt: 'Orders.' })]),
      })).rejects.toMatchObject({
        status: 409,
        body: {
          code: 'version_conflict',
          message: 'The agent set changed after you read it. Read it again and retry.',
          changed: [{ agentId: billing.id, label: 'billing', baseVersion: 1, currentVersion: 2 }],
        },
      });
      const after = await getSet(read.id);
      expect(memberOf(after, 'billing').prompt).toBe('Changed elsewhere.');
      expect(memberOf(after, 'orders').prompt).toBe('You are the orders agent.');
    });

    test('is taken when only other members have moved', async () => {
      const read = await createTeam();
      await call(routes.putAgent, { prompt: 'Changed elsewhere.' }, { agentId: memberOf(read, 'billing').id });
      const memberVersions = Object.fromEntries(read.agents.map((a) => [a.label, a.version]));
      const written = await routes.writeSet({
        setId: read.id, user: owner, patch: true, memberVersions, byLabel: byLabel([member('orders', { prompt: 'Orders.' })]),
      });
      expect(memberOf(written.set, 'orders').prompt).toBe('Orders.');
      expect(memberOf(written.set, 'billing').prompt).toBe('Changed elsewhere.');
    });

    test('is refused when a member it adds, or removes, is not as it last saw', async () => {
      const read = await createTeam();
      const memberVersions = Object.fromEntries(read.agents.map((a) => [a.label, a.version]));
      await routes.writeSet({ setId: read.id, user: owner, patch: true, byLabel: byLabel([member('support')]) });
      await expect(routes.writeSet({
        setId: read.id, user: owner, patch: true, memberVersions, byLabel: byLabel([member('support', { prompt: 'Mine.' })]),
      })).rejects.toMatchObject({ status: 409, body: { changed: [{ label: 'support', baseVersion: null, currentVersion: 1 }] } });
      await routes.writeSet({ setId: read.id, user: owner, patch: true, byLabel: new Map(), removeLabels: ['orders'] });
      await expect(routes.writeSet({
        setId: read.id, user: owner, patch: true, memberVersions, byLabel: new Map(), removeLabels: ['orders'],
      })).rejects.toMatchObject({ status: 409, body: { changed: [{ label: 'orders', baseVersion: 1, currentVersion: null }] } });
    });

    test('treats a label that is also an Object property name as an ordinary label', async () => {
      const read = await createTeam();
      const memberVersions = Object.fromEntries(read.agents.map((a) => [a.label, a.version]));
      const written = await routes.writeSet({
        setId: read.id, user: owner, patch: true, memberVersions, byLabel: byLabel([member('constructor')]),
      });
      expect(memberOf(written.set, 'constructor').version).toBe(1);
    });
  });
});
