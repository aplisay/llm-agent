import { setupRealDatabase, teardownRealDatabase, Agent, AgentSet, Instance, User, Organisation } from './setup/database-test-wrapper.js';
import { randomUUID } from 'crypto';
import { kindReferrers, assertKindChangeAllowed } from '../lib/agent-set-labels.js';
import { maskInternalIds } from '../lib/mask-ids.js';

/**
 * An agent may not change type while another agent or a listener refers to it
 * in a way that needs the type it had. See docs/agent-sets-and-subagents.md.
 */

const log = { info() {}, warn() {}, error() {}, debug() {}, child() { return log; } };
const VOICE_MODEL = 'livekit:ultravox/ultravox-70b';
const TEXT_MODEL = 'text:openai/gpt-4o';
const TO_TEXT = { modelName: TEXT_MODEL, type: 'text' };
const TO_VOICE = { modelName: VOICE_MODEL, type: 'interactive-audio' };

function makeRes(user) {
  return {
    locals: { user },
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    send(payload) { this.body = payload; return this; },
    json(payload) { this.body = payload; return this; },
  };
}

const target = (platform, from, name = `to_${platform}`) => ({
  name, implementation: 'builtin', platform, description: 'Pass it on',
  input_schema: { type: 'object', properties: { agent: { type: 'string', source: 'static', from } } },
});

describe('kindReferrers', () => {
  const T = randomUUID();
  test('finds each reference and the type it needs', () => {
    const agents = [
      { id: 'a1', name: 'Front', functions: [target('transfer_agent', T, 'to_t')] },
      { id: 'a2', name: 'Asker', functions: [target('subagent', T, 'ask_t'), target('subagent', randomUUID(), 'ask_other')] },
      { id: 'a3', label: 'live', functions: [target('delegate', T, 'backend')] },
      { id: 'a4', name: 'Hand back', options: { bridgedTransferToAgent: { 9: T, 8: { agent: randomUUID(), summaryAgent: T } } } },
      { id: 'a5', name: 'Metadata', functions: [{ ...target('transfer_agent', T), input_schema: { type: 'object', properties: { agent: { source: 'metadata', from: 'x' } } } }] },
      { id: T, name: 'Self', functions: [target('transfer_agent', T)] },
    ];
    const instances = [
      { id: 'i1', agentId: 'a1', bridgedTransferToAgent: { 7: { agent: T } } },
      { id: 'i2', agentId: T },
    ];
    expect(kindReferrers(T, { agents, instances })).toEqual([
      { agentId: 'a1', name: 'Front', needs: 'interactive-audio', context: 'function to_t (transfer_agent)' },
      { agentId: 'a2', name: 'Asker', needs: 'text', context: 'function ask_t (subagent)' },
      { agentId: 'a3', name: 'live', needs: 'text', context: 'function backend (delegate)' },
      { agentId: 'a4', name: 'Hand back', needs: 'text', context: 'options.bridgedTransferToAgent["8"].summaryAgent' },
      { agentId: 'a4', name: 'Hand back', needs: 'interactive-audio', context: 'options.bridgedTransferToAgent["9"]' },
      { instanceId: 'i1', agentId: 'a1', name: undefined, needs: 'interactive-audio', context: 'bridgedTransferToAgent["7"]' },
      { instanceId: 'i2', agentId: T, name: undefined, needs: 'interactive-audio', context: 'listens on this agent' },
    ]);
  });

  test('a change refuses only the references that need the type the agent had', () => {
    const referrers = [
      { agentId: 'a1', name: 'Front', needs: 'interactive-audio', context: 'function to_t (transfer_agent)' },
      { agentId: 'a2', name: 'Asker', needs: 'text', context: 'function ask_t (subagent)' },
    ];
    expect(() => assertKindChangeAllowed({ label: 'T', from: 'interactive-audio', to: 'text', referrers }))
      .toThrow('Agent "T" cannot change type from interactive-audio to text while these need it to be type interactive-audio: '
        + 'agent "Front" a1 (function to_t (transfer_agent)). Change or remove those references first');
    expect(() => assertKindChangeAllowed({ label: 'T', from: 'text', to: 'text', referrers })).not.toThrow();
    expect(() => assertKindChangeAllowed({ label: 'T', from: 'text', to: 'interactive-audio', referrers: referrers.slice(0, 1) })).not.toThrow();
  });
});

describe('a change of an agent\'s type while something refers to it', () => {
  let routes, user, owner, patchAgentSetForAgent, saveAgentSetForAgent;

  beforeAll(async () => {
    await setupRealDatabase();
    const agentItem = (await import('../api/paths/agents/{agentId}.js')).default(log);
    const agents = (await import('../api/paths/agents.js')).default(log, {}, {});
    const collection = (await import('../api/paths/agent-sets.js')).default(log);
    const item = (await import('../api/paths/agent-sets/{agentSetId}.js')).default(log);
    routes = { putAgent: agentItem.PUT, createAgent: agents.POST, createSet: collection.POST, putSet: item.PUT };
    ({ patchAgentSetForAgent, saveAgentSetForAgent } = await import('../lib/agent-set-service.js'));
  }, 60000);

  afterAll(async () => {
    await teardownRealDatabase();
  }, 60000);

  beforeEach(async () => {
    const org = await Organisation.create({ id: randomUUID(), name: 'Kind Org' });
    const dbUser = await User.create({
      id: randomUUID(), name: 'Kind Tester', email: 'kind@test.example.com', emailVerified: true,
      phone: '+15550000011', phoneVerified: false, picture: '', role: 'owner', organisationId: org.id,
    });
    user = { id: dbUser.id, organisationId: org.id, role: 'owner' };
    owner = { userId: user.id, organisationId: user.organisationId };
  });

  async function call(handler, body = {}, params = {}) {
    const res = makeRes(user);
    await handler({ body, params, query: {}, log }, res);
    return res;
  }

  async function voiceAgent(name, extra = {}) {
    const res = await call(routes.createAgent, { modelName: VOICE_MODEL, prompt: `You are ${name}.`, name, ...extra });
    expect(res.statusCode).toBe(200);
    return res.body;
  }

  async function textAgent(name, extra = {}) {
    const res = await call(routes.createAgent, { modelName: TEXT_MODEL, type: 'text', prompt: `You are ${name}.`, name, ...extra });
    expect(res.statusCode).toBe(200);
    return res.body;
  }

  async function team() {
    const res = await call(routes.createSet, {
      name: 'Front office',
      agents: [
        { label: 'reception', name: 'Reception', modelName: VOICE_MODEL, prompt: 'R', functions: [target('transfer_agent', 'label:billing', 'to_billing')] },
        { label: 'billing', name: 'Billing', modelName: VOICE_MODEL, prompt: 'B' },
      ],
    });
    expect(res.statusCode).toBe(200);
    const of = (label) => res.body.agents.find((a) => a.label === label);
    return { set: res.body, reception: of('reception'), billing: of('billing') };
  }

  const listener = (agentId, bridgedTransferToAgent) => Instance.create({
    agentId, type: 'livekit', key: 'k', userId: user.id, organisationId: user.organisationId, bridgedTransferToAgent,
  });

  /** The row and its version are as they were. */
  async function unchanged(agent) {
    const now = await Agent.findByPk(agent.id);
    expect([now.type, now.modelName, now.version]).toEqual([agent.type, agent.modelName, agent.version]);
  }

  const refusal = (label, from, to, named) => ({
    message: `Agent "${label}" cannot change type from ${from} to ${to} while these need it to be type ${from}: `
      + `${named.join('; ')}. Change or remove those references first`,
  });

  test('PUT turns a transfer target into a text agent: 400, naming the agent that transfers to it', async () => {
    const b = await voiceAgent('B');
    const a = await voiceAgent('A', { functions: [target('transfer_agent', b.id, 'to_b')] });
    const res = await call(routes.putAgent, TO_TEXT, { agentId: b.id });
    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual(refusal('B', 'interactive-audio', 'text', [`agent "A" ${a.id} (function to_b (transfer_agent))`]));
    await unchanged(b);
  });

  test('PUT turns a subagent target into a voice agent: 400, naming the agent that calls it', async () => {
    const c = await textAgent('C');
    const a2 = await voiceAgent('A2', { functions: [target('subagent', c.id, 'ask_c')] });
    const res = await call(routes.putAgent, TO_VOICE, { agentId: c.id });
    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual(refusal('C', 'text', 'interactive-audio', [`agent "A2" ${a2.id} (function ask_c (subagent))`]));
    await unchanged(c);
  });

  test('PUT turns a set member that another member transfers to into a text agent: 400, and the set version stays', async () => {
    const { set, reception, billing } = await team();
    const res = await call(routes.putAgent, TO_TEXT, { agentId: billing.id });
    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual(refusal('Billing', 'interactive-audio', 'text', [`agent "Reception" ${reception.id} (function to_billing (transfer_agent))`]));
    await unchanged(billing);
    expect((await AgentSet.findByPk(set.id)).version).toBe(set.version);
  });

  test('a set write that names only the member another member transfers to, turning it into a text agent: 400', async () => {
    const { set, reception, billing } = await team();
    await expect(patchAgentSetForAgent(set.id, { agents: [{ label: 'billing', ...TO_TEXT }] }, owner))
      .rejects.toThrow(refusal('billing', 'interactive-audio', 'text', [`agent "Reception" ${reception.id} (function to_billing (transfer_agent))`]).message);
    await unchanged(billing);
    expect((await AgentSet.findByPk(set.id)).version).toBe(set.version);
  });

  test('a whole-set write that turns a member into a text agent: 400, naming an agent outside the set that transfers to it', async () => {
    const { set, billing } = await team();
    const outside = await voiceAgent('Outside', { functions: [target('transfer_agent', billing.id, 'to_billing')] });
    const res = await call(routes.putSet, {
      name: 'Front office',
      agents: [{ label: 'reception', name: 'Reception', modelName: VOICE_MODEL, prompt: 'R', functions: [] }, { label: 'billing', ...TO_TEXT }],
    }, { agentSetId: set.id });
    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual(refusal('billing', 'interactive-audio', 'text', [`agent "Outside" ${outside.id} (function to_billing (transfer_agent))`]));
    await unchanged(billing);
  });

  test('listeners: a hand-back override, a summariser override, and a listener on the agent itself each refuse', async () => {
    const back = await voiceAgent('Back');
    const summary = await textAgent('Summary');
    const holder = await voiceAgent('Holder');
    const one = await listener(holder.id, { 9: { agent: back.id, summaryAgent: summary.id } });
    const own = await listener(back.id, null);

    const toText = await call(routes.putAgent, TO_TEXT, { agentId: back.id });
    expect(toText.statusCode).toBe(400);
    expect(toText.body).toEqual(refusal('Back', 'interactive-audio', 'text', [
      [one.id, `listener ${one.id} of agent "Holder" ${holder.id} (bridgedTransferToAgent["9"])`],
      [own.id, `listener ${own.id} of agent "Back" ${back.id} (listens on this agent)`],
    ].sort(([x], [y]) => x.localeCompare(y)).map(([, named]) => named)));
    await unchanged(back);

    const toVoice = await call(routes.putAgent, TO_VOICE, { agentId: summary.id });
    expect(toVoice.statusCode).toBe(400);
    expect(toVoice.body).toEqual(refusal('Summary', 'text', 'interactive-audio', [
      `listener ${one.id} of agent "Holder" ${holder.id} (bridgedTransferToAgent["9"].summaryAgent)`,
    ]));
    await unchanged(summary);
  });

  test('an agent\'s own hand-back map: its agent and its summariser each refuse', async () => {
    const back = await voiceAgent('Back');
    const summary = await textAgent('Summary');
    const holder = await Agent.create({
      name: 'Holder', modelName: VOICE_MODEL, prompt: 'H', userId: user.id, organisationId: user.organisationId,
      options: { bridgedTransferToAgent: { 9: { agent: back.id, summaryAgent: summary.id } } },
    }, { validate: false });
    expect((await call(routes.putAgent, TO_TEXT, { agentId: back.id })).body)
      .toEqual(refusal('Back', 'interactive-audio', 'text', [`agent "Holder" ${holder.id} (options.bridgedTransferToAgent["9"])`]));
    expect((await call(routes.putAgent, TO_VOICE, { agentId: summary.id })).body)
      .toEqual(refusal('Summary', 'text', 'interactive-audio', [`agent "Holder" ${holder.id} (options.bridgedTransferToAgent["9"].summaryAgent)`]));
  });

  test('a change that keeps the type is taken while others refer to the agent', async () => {
    const b = await voiceAgent('B');
    await voiceAgent('A', { functions: [target('transfer_agent', b.id)] });
    const res = await call(routes.putAgent, { type: 'interactive-audio', prompt: 'Still a voice agent.' }, { agentId: b.id });
    expect(res.statusCode).toBe(200);
    expect(res.body.prompt).toBe('Still a voice agent.');
  });

  test('a change of type with nothing referring to the agent is taken', async () => {
    const b = await voiceAgent('B');
    const res = await call(routes.putAgent, TO_TEXT, { agentId: b.id });
    expect(res.statusCode).toBe(200);
    expect((await Agent.findByPk(b.id)).type).toBe('text');
  });

  test('a set write that changes a member to text and removes the transfer to it in the same write is taken', async () => {
    const { set, billing } = await team();
    const patched = await patchAgentSetForAgent(set.id, {
      agents: [{ label: 'reception', functions: [], removeFunctions: ['to_billing'] }, { label: 'billing', ...TO_TEXT }],
    }, owner);
    expect(patched.agents.find((a) => a.label === 'billing').type).toBe('text');
    expect(patched.agents.find((a) => a.label === 'reception').functions).toEqual([]);

    const again = await team();
    const whole = await call(routes.putSet, {
      name: 'Front office',
      agents: [{ label: 'reception', name: 'Reception', modelName: VOICE_MODEL, prompt: 'R', functions: [] }, { label: 'billing', ...TO_TEXT }],
    }, { agentSetId: again.set.id });
    expect(whole.statusCode).toBe(200);
    expect(whole.body.agents.find((a) => a.label === 'billing').type).toBe('text');
    expect(billing.id).not.toBe(again.billing.id);
  });

  test('a set write that removes the member that transfers is taken', async () => {
    const { set } = await team();
    const written = await saveAgentSetForAgent(set.id, { agents: [{ label: 'billing', ...TO_TEXT }], removeLabels: ['reception'] }, owner, { patch: true });
    expect(written.set.agents.map((a) => [a.label, a.type])).toEqual([['billing', 'text']]);
  });

  test('the builder: a save that would turn a member another member transfers to into a text agent gives the model an error and saves nothing', async () => {
    const { set, reception, billing } = await team();
    const { createChatSession } = await import('../lib/text-chat.js');
    const { setBuilderAgent } = await import('../lib/set-builder-agent.js');
    const saves = ['update_agent_set', 'patch_agent_set'];
    const builder = {
      id: 'set-builder', organisationId: user.organisationId, userId: user.id, modelName: 'text:anthropic/claude-sonnet-5',
      functions: setBuilderAgent({ id: 'nobody' }).functions.filter((f) => saves.includes(f.platform)), keys: [], options: {}, mcpServers: [],
    };
    const session = await createChatSession({ agent: builder, logger: log, set });
    session.connected = true;
    const rounds = [
      { text: '', calls: [{ id: 'call-1', name: 'patch_agent_set', input: { id: set.id, agents: [{ label: 'billing', ...TO_TEXT }] } }] },
      { text: '', calls: [{ id: 'call-2', name: 'update_agent_set', input: { id: set.id, name: 'Front office', agents: [
        { label: 'reception', name: 'Reception', modelName: VOICE_MODEL, prompt: 'R' }, { label: 'billing', ...TO_TEXT }] } }] },
      { text: 'Done.', calls: [] },
    ];
    const results = [];
    session.llm = {
      rawCompletion: async () => rounds.shift(),
      callResult: async (given) => { results.push(...given.map((r) => JSON.parse(r.result))); return rounds.shift(); },
    };
    await session.runTurn('Make billing a text agent.', () => {});

    const named = `agent "Reception" ${reception.id} (function to_billing (transfer_agent))`;
    expect(results).toHaveLength(2);
    // The builder removes ids from an error before the model sees it.
    expect(results[0]).toEqual({ error: maskInternalIds(refusal('billing', 'interactive-audio', 'text', [named]).message) });
    expect(results[0].error).toContain('agent "Reception" (function to_billing (transfer_agent))');
    // The whole-set save rewrites reception, so its own transfer is checked forwards.
    expect(JSON.stringify(results[1])).toMatch(/to_billing \(transfer_agent\) must target a interactive-audio agent/);
    await unchanged(billing);
    expect((await AgentSet.findByPk(set.id)).version).toBe(set.version);
  });

  test('a referrer the caller cannot read is not named, and does not hold up the write', async () => {
    const b = await voiceAgent('B');
    const otherOrg = await Organisation.create({ id: randomUUID(), name: 'Other Org' });
    const otherUser = await User.create({
      id: randomUUID(), name: 'Other', email: 'other@test.example.com', emailVerified: true,
      phone: '+15550000012', phoneVerified: false, picture: '', role: 'owner', organisationId: otherOrg.id,
    });
    const hidden = { userId: otherUser.id, organisationId: otherOrg.id };
    await Agent.create({
      name: 'Hidden', modelName: VOICE_MODEL, prompt: 'H', ...hidden, functions: [target('transfer_agent', b.id)],
    }, { validate: false });
    const visible = await voiceAgent('Visible', { functions: [target('transfer_agent', b.id, 'to_b')] });

    const refused = await call(routes.putAgent, TO_TEXT, { agentId: b.id });
    expect(refused.statusCode).toBe(400);
    expect(refused.body).toEqual(refusal('B', 'interactive-audio', 'text', [`agent "Visible" ${visible.id} (function to_b (transfer_agent))`]));
    expect(refused.body.message).not.toContain('Hidden');

    await call(routes.putAgent, { functions: [] }, { agentId: visible.id });
    const taken = await call(routes.putAgent, TO_TEXT, { agentId: b.id });
    expect(taken.statusCode).toBe(200);
  });
});
