import { setupRealDatabase, teardownRealDatabase, User, Organisation } from './setup/database-test-wrapper.js';
import { randomUUID } from 'crypto';

/**
 * The set builder's saves are checked against the versions its session last
 * saw. The model is a stand-in that plays back scripted rounds; the saves and
 * the other writers go to the real database.
 */

const { createChatSession } = await import('../lib/text-chat.js');

const logged = [];
const logger = {
  info(obj, msg) { logged.push({ obj, msg }); }, warn() {}, error() {}, debug() {},
  child() { return this; },
};
const log = { info() {}, warn() {}, error() {}, debug() {}, child() { return log; } };
const VOICE_MODEL = 'livekit:ultravox/ultravox-70b';
const REFUSED = 'The team changed after you last read it, so this save was not made. `team` is the team as it is now. '
  + 'Make your change again on top of it, and keep the changes you did not make.';
const STOPPED = 'The team changed after you last read it, so this save was not made. Do not save again in this turn. '
  + 'Tell the user which changes you could not save, because the team was changed elsewhere.';

const { setBuilderAgent } = await import('../lib/set-builder-agent.js');
const SET_SAVES = ['create_agent_set', 'update_agent_set', 'patch_agent_set'];
const BUILDER_FUNCTIONS = setBuilderAgent({ id: 'nobody' }).functions.filter((f) => SET_SAVES.includes(f.platform));

function makeRes(user) {
  return {
    locals: { user },
    statusCode: 200,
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

const memberOf = (set, label) => set.agents.find((a) => a.label === label);
const namesOf = (fns) => fns.map((f) => f.name);
const save = (name, input) => ({ text: '', calls: [{ id: `call-${randomUUID()}`, name, input }] });

/** A stand-in model: plays back `rounds` in order, and records each tool result it is given. */
function scriptedModel(rounds) {
  const results = [];
  let next = 0;
  const play = async () => {
    const round = rounds[next++];
    return typeof round === 'function' ? round() : (round ?? { text: 'Done.', calls: [] });
  };
  return {
    results,
    rawCompletion: () => play(),
    callResult: async (given) => { results.push(...given.map((r) => JSON.parse(r.result))); return play(); },
  };
}

describe('builder saves checked against the session\'s versions', () => {
  let routes, user, agent;

  beforeAll(async () => {
    await setupRealDatabase();
    const collection = (await import('../api/paths/agent-sets.js')).default(log);
    const item = (await import('../api/paths/agent-sets/{agentSetId}.js')).default(log);
    const agentItem = (await import('../api/paths/agents/{agentId}.js')).default(log);
    routes = { createSet: collection.POST, getSet: item.GET, putAgent: agentItem.PUT };
  }, 60000);

  afterAll(async () => {
    await teardownRealDatabase();
  }, 60000);

  beforeEach(async () => {
    logged.length = 0;
    const org = await Organisation.create({ id: randomUUID(), name: 'Builder Versions Org' });
    const dbUser = await User.create({
      id: randomUUID(), name: 'Builder Tester', email: 'builder@test.example.com', emailVerified: true,
      phone: '+15550000004', phoneVerified: false, picture: '', role: 'owner', organisationId: org.id,
    });
    user = { id: dbUser.id, organisationId: org.id, role: 'owner' };
    agent = {
      id: 'set-builder', organisationId: org.id, userId: dbUser.id, modelName: 'text:anthropic/claude-sonnet-5',
      functions: BUILDER_FUNCTIONS, keys: [], options: {}, mcpServers: [],
    };
  });

  async function call(handler, body = {}, params = {}) {
    const res = makeRes(user);
    await handler({ body, params, query: {}, log }, res);
    return res;
  }

  async function createTeam() {
    const res = await call(routes.createSet, teamDocument());
    expect(res.statusCode).toBe(200);
    return res.body;
  }

  const getSet = async (id) => (await call(routes.getSet, {}, { agentSetId: id })).body;

  /** The web app's link route: adds a transfer to `target` on `from`, sent with the version it read. */
  async function saveLink(read, from, target) {
    const source = memberOf(read, from);
    const fn = transfer(`to_${target}`, target);
    fn.input_schema.properties.agent.from = memberOf(read, target).id;
    const res = await call(routes.putAgent, { functions: [...source.functions, fn], baseVersion: source.version }, { agentId: source.id });
    expect(res.statusCode).toBe(200);
  }

  async function session(set, { attached }) {
    const s = await createChatSession({ agent, logger, set });
    s.connected = attached;
    return s;
  }

  async function turn(s, rounds) {
    const model = scriptedModel(rounds);
    s.llm = model;
    const frames = [];
    await s.runTurn('Please make the change.', (f) => frames.push(f));
    return { results: model.results, frames };
  }

  test('a turn whose page has moved on: its save from the older read is refused, saving stops, and the link stays', async () => {
    const read = await createTeam();
    const old = await session(read, { attached: false });
    await saveLink(read, 'billing', 'reception');

    const { results, frames } = await turn(old, [
      save('patch_agent_set', { id: read.id, agents: [member('billing', { functions: [transfer('to_orders', 'orders')] })] }),
      save('patch_agent_set', { id: read.id, agents: [member('billing', { functions: [transfer('to_orders', 'orders')] })] }),
    ]);

    expect(results).toEqual([{ error: STOPPED }, { error: STOPPED }]);
    const after = await getSet(read.id);
    expect(namesOf(memberOf(after, 'billing').functions)).toEqual(['to_orders', 'to_reception']);
    expect(memberOf(after, 'billing').version).toBe(2);
    const setFrames = frames.filter((f) => f.type === 'set');
    expect(setFrames).toHaveLength(1);
    expect(memberOf(setFrames[0].set, 'billing').version).toBe(2);
    expect(frames.at(-1)).toEqual({ type: 'turn_complete' });
  });

  test('a session seeded with no versions saves as before: the older read is applied over the link, and logged', async () => {
    const read = await createTeam();
    const unversioned = JSON.parse(JSON.stringify(read, (key, value) => (key === 'version' ? undefined : value)));
    const old = await session(unversioned, { attached: false });
    await saveLink(read, 'billing', 'reception');

    const { results } = await turn(old, [
      save('patch_agent_set', { id: read.id, agents: [member('billing', { functions: [transfer('to_orders', 'orders')] })] }),
    ]);

    expect(results[0].saved).toBe(true);
    expect(namesOf(memberOf(await getSet(read.id), 'billing').functions)).toEqual(['to_orders']);
    expect(logged.filter((l) => l.msg === 'agent set written with no baseVersion').map((l) => l.obj))
      .toEqual([{ id: old.id, agentSetId: read.id, operation: 'patchAgentSet' }]);
  });

  test('a write made elsewhere after the session read the team: the save is refused once, then redone on the team as it is', async () => {
    const read = await createTeam();
    const s = await session(read, { attached: true });
    await saveLink(read, 'billing', 'reception');

    let team;
    const { results, frames } = await turn(s, [
      save('patch_agent_set', { id: read.id, agents: [member('billing', { prompt: 'You handle invoices.', functions: [transfer('to_orders', 'orders')] })] }),
      () => {
        team = s.llm.results[0].team;
        return save('patch_agent_set', { id: read.id, agents: [{ label: 'billing', prompt: 'You handle invoices.', functions: memberOf(team, 'billing').functions }] });
      },
    ]);

    expect(results[0]).toEqual({ error: REFUSED, team: expect.any(Object) });
    expect(JSON.stringify(team)).not.toContain('"version"');
    expect(namesOf(memberOf(team, 'billing').functions)).toEqual(['to_orders', 'to_reception']);
    expect(results[1].saved).toBe(true);
    expect(frames.filter((f) => f.type === 'set').map((f) => memberOf(f.set, 'billing').version)).toEqual([2, 3]);

    const after = await getSet(read.id);
    expect(memberOf(after, 'billing').prompt).toBe('You handle invoices.');
    expect(namesOf(memberOf(after, 'billing').functions)).toEqual(['to_orders', 'to_reception']);
    expect(s.bases.members.billing).toBe(3);
  });

  test('two refusals in one turn stop saving; in the next turn a save from the model\'s memory is refused once, and the link stays', async () => {
    const read = await createTeam();
    const s = await session(read, { attached: true });
    await call(routes.putAgent, { prompt: 'Changed elsewhere.' }, { agentId: memberOf(read, 'billing').id });

    let shown;
    const { results } = await turn(s, [
      save('patch_agent_set', { id: read.id, agents: [{ label: 'billing', prompt: 'Mine.' }] }),
      async () => {
        shown = s.llm.results[0].team;
        await saveLink(await getSet(read.id), 'billing', 'reception');
        return save('patch_agent_set', { id: read.id, agents: [{ label: 'billing', prompt: 'Mine.', functions: memberOf(shown, 'billing').functions }] });
      },
      save('patch_agent_set', { id: read.id, agents: [{ label: 'orders', prompt: 'Orders, mine.' }] }),
    ]);
    expect(results.map((r) => r.error)).toEqual([REFUSED, STOPPED, STOPPED]);
    expect(namesOf(memberOf(await getSet(read.id), 'billing').functions)).toEqual(['to_orders', 'to_reception']);
    expect(memberOf(await getSet(read.id), 'orders').prompt).toBe('You are the orders agent.');

    // The model sends billing as it last saw it, with no link: refused, with the team that has the link.
    let team;
    const next = await turn(s, [
      save('patch_agent_set', { id: read.id, agents: [{ label: 'orders', prompt: 'Orders, mine.' }] }),
      save('patch_agent_set', { id: read.id, agents: [{ label: 'billing', prompt: 'Mine.', functions: memberOf(shown, 'billing').functions }] }),
      () => {
        team = s.llm.results[1].team;
        return save('patch_agent_set', { id: read.id, agents: [{ label: 'billing', prompt: 'Mine.', functions: memberOf(team, 'billing').functions }] });
      },
    ]);
    expect(next.results[0].saved).toBe(true);
    expect(next.results[1].error).toBe(REFUSED);
    expect(namesOf(memberOf(team, 'billing').functions)).toEqual(['to_orders', 'to_reception']);
    expect(next.results[2].saved).toBe(true);
    const after = await getSet(read.id);
    expect(memberOf(after, 'billing').prompt).toBe('Mine.');
    expect(namesOf(memberOf(after, 'billing').functions)).toEqual(['to_orders', 'to_reception']);
    expect(memberOf(after, 'orders').prompt).toBe('Orders, mine.');
  });

  test('a turn stopped while the client was away: when the page comes back, a save from the model\'s memory is refused once, and the link stays', async () => {
    const read = await createTeam();
    const s = await session(read, { attached: false });
    await saveLink(read, 'billing', 'reception');
    const old = { id: read.id, agents: [member('billing', { functions: [transfer('to_orders', 'orders')] })] };

    const away = await turn(s, [save('patch_agent_set', old)]);
    expect(away.results).toEqual([{ error: STOPPED }]);

    s.connected = true;
    let team;
    const back = await turn(s, [
      save('patch_agent_set', old),
      () => {
        team = s.llm.results[0].team;
        return save('patch_agent_set', { id: read.id, agents: [{ label: 'billing', prompt: 'Back again.', functions: memberOf(team, 'billing').functions }] });
      },
    ]);
    expect(back.results[0].error).toBe(REFUSED);
    expect(back.results[1].saved).toBe(true);
    const after = await getSet(read.id);
    expect(memberOf(after, 'billing').prompt).toBe('Back again.');
    expect(namesOf(memberOf(after, 'billing').functions)).toEqual(['to_orders', 'to_reception']);
  });

  test('the session\'s own saves do not refuse each other, and a write to another member does not refuse a patch', async () => {
    const read = await createTeam();
    const s = await session(read, { attached: true });
    await call(routes.putAgent, { prompt: 'Orders, changed elsewhere.' }, { agentId: memberOf(read, 'orders').id });

    const { results } = await turn(s, [
      save('patch_agent_set', { id: read.id, agents: [{ label: 'billing', prompt: 'First.' }] }),
      save('patch_agent_set', { id: read.id, agents: [{ label: 'billing', prompt: 'Second.' }] }),
      save('patch_agent_set', { id: read.id, agents: [member('support')] }),
    ]);
    expect(results.map((r) => r.saved === true)).toEqual([true, true, true]);
    expect(s.bases.members).toEqual({ reception: 1, billing: 3, orders: 1, support: 1 });
    // The write to orders came between: the set's version is not taken, so a whole-set update is checked again.
    expect(s.bases.set).toBe(read.version);

    const whole = teamDocument();
    whole.agents.push(member('support'));
    const update = await turn(s, [
      save('update_agent_set', { id: read.id, ...whole }),
      () => save('update_agent_set', { id: read.id, ...whole }),
    ]);
    expect(update.results[0].error).toBe(REFUSED);
    expect(update.results[1].saved).toBe(true);
    expect(s.bases.set).toBe((await getSet(read.id)).version);
  });

  test('a patch with no write between takes the set\'s new version, so a whole-set update after it is taken', async () => {
    const read = await createTeam();
    const s = await session(read, { attached: true });
    const { results } = await turn(s, [
      save('patch_agent_set', { id: read.id, agents: [{ label: 'billing', prompt: 'Patched.' }] }),
      save('update_agent_set', { id: read.id, ...teamDocument() }),
    ]);
    expect(results.map((r) => r.saved === true)).toEqual([true, true]);
    expect(s.bases.set).toBe(3);
  });

  test('a team the session creates is checked from its first save', async () => {
    const s = await session(null, { attached: true });
    let created;
    const { results } = await turn(s, [
      save('create_agent_set', teamDocument()),
      async () => {
        created = s.llm.results[0];
        await call(routes.putAgent, { prompt: 'Changed elsewhere.' }, { agentId: memberOf({ agents: created.members }, 'billing').id });
        return save('patch_agent_set', { id: created.id, agents: [{ label: 'billing', prompt: 'Mine.' }] });
      },
    ]);
    expect(results[0].saved).toBe(true);
    expect(results[1].error).toBe(REFUSED);
  });

  test('the model is shown the team without versions', async () => {
    const read = await createTeam();
    const s = await session(read, { attached: true });
    expect(s.openingPrompt()).toContain(read.id);
    expect(s.openingPrompt()).not.toContain('"version"');
  });

  test('a session handed to another holder keeps the versions it had, not those of the set it last showed', async () => {
    const textChat = await import('../lib/text-chat.js');
    const { FakeChatLlm } = await import('./fixtures/fake-chat-llm.mjs');
    const { FakeWs } = await import('./fixtures/fake-ws.mjs');
    textChat.setChatLlmFactory(() => new FakeChatLlm());
    try {
      const read = await createTeam();
      const { id } = await textChat.openChatSession({ agent: setBuilderAgent(user), set: read, logger });
      await textChat.attachChatSession(id, new FakeWs(), { logger });
      const first = textChat.getChatSession(id);
      // As after a patch of billing that came after another write: the session's versions differ from the set's.
      first.bases = { ...first.bases, members: { ...first.bases.members, billing: 5 } };
      await first.release();
      expect(textChat.getChatSession(id)).toBeUndefined();

      await textChat.attachChatSession(id, new FakeWs(), { logger });
      const second = textChat.getChatSession(id);
      expect(second).not.toBe(first);
      expect(second.bases).toEqual({ setId: read.id, set: 1, members: { billing: 5, orders: 1, reception: 1 } });
      await second.release();
    }
    finally {
      textChat.setChatLlmFactory(null);
    }
  });
});
