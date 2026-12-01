import {
  setupRealDatabase, teardownRealDatabase, Agent, AgentSet, Instance, PhoneNumber, PhoneRegistration, User, Organisation,
} from './setup/database-test-wrapper.js';
import { randomUUID } from 'crypto';
import { kindReferrers, assertKindChangeAllowed } from '../lib/agent-set-labels.js';
import { listenerEndpoint } from '../lib/listener-endpoint.js';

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
  const made = new Date('2026-12-01T10:15:42Z');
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
      { id: 'i1', agentId: 'a1', agentName: 'Front', endpoint: '+442079460810', createdAt: made, bridgedTransferToAgent: { 7: { agent: T } } },
      { id: 'i2', agentId: T, createdAt: made },
    ];
    expect(kindReferrers(T, { agents, instances })).toEqual([
      { agentId: 'a1', agentName: 'Front', needs: 'interactive-audio', context: 'function to_t (transfer_agent)' },
      { agentId: 'a2', agentName: 'Asker', needs: 'text', context: 'function ask_t (subagent)' },
      { agentId: 'a3', agentName: 'live', needs: 'text', context: 'function backend (delegate)' },
      { agentId: 'a4', agentName: 'Hand back', needs: 'text', context: 'options.bridgedTransferToAgent["8"].summaryAgent' },
      { agentId: 'a4', agentName: 'Hand back', needs: 'interactive-audio', context: 'options.bridgedTransferToAgent["9"]' },
      { instanceId: 'i1', agentId: 'a1', agentName: 'Front', endpoint: '+442079460810', createdAt: made, needs: 'interactive-audio', context: 'bridgedTransferToAgent["7"]' },
      { instanceId: 'i2', agentId: T, agentName: null, endpoint: null, createdAt: made, needs: 'interactive-audio', context: 'listens on this agent' },
    ]);
  });

  test('a change refuses only the references that need the type the agent had', () => {
    const referrers = [
      { agentId: 'a1', agentName: 'Front', needs: 'interactive-audio', context: 'function to_t (transfer_agent)' },
      { agentId: 'a2', agentName: 'Asker', needs: 'text', context: 'function ask_t (subagent)' },
    ];
    expect(() => assertKindChangeAllowed({ label: 'T', from: 'interactive-audio', to: 'text', referrers }))
      .toThrow('Agent "T" cannot change type from interactive-audio to text while these need it to be type interactive-audio: '
        + 'agent "Front" (function to_t (transfer_agent)). Change or remove those references first');
    expect(() => assertKindChangeAllowed({ label: 'T', from: 'text', to: 'text', referrers })).not.toThrow();
    expect(() => assertKindChangeAllowed({ label: 'T', from: 'text', to: 'interactive-audio', referrers: referrers.slice(0, 1) })).not.toThrow();
  });

  test('a listener is named by its endpoint, or by when it was made, and an agent with no name by its id', () => {
    const listener = (extra) => ({ instanceId: 'i1', agentId: 'a1', agentName: 'Holder', createdAt: made, needs: 'interactive-audio', context: 'listens on this agent', ...extra });
    const message = (referrer) => {
      try {
        assertKindChangeAllowed({ label: 'T', from: 'interactive-audio', to: 'text', referrers: [referrer] });
      } catch (err) {
        return err.message.split(': ').slice(1).join(': ').replace('. Change or remove those references first', '');
      }
      return null;
    };
    expect(message(listener({ endpoint: '+442079460810' }))).toBe('the listener on agent "Holder" that answers +442079460810 (listens on this agent)');
    expect(message(listener({ endpoint: 'registration Office PBX' }))).toBe('the listener on agent "Holder" that answers registration Office PBX (listens on this agent)');
    expect(message(listener({ endpoint: null })))
      .toBe('a browser listener, or a listener whose number was released, on agent "Holder", made 2026-12-01 10:15 UTC (listens on this agent)');
    expect(message(listener({ endpoint: 'a registration with no name' })))
      .toBe('the listener on agent "Holder" that answers a registration with no name (listens on this agent)');
    expect(message({ agentId: 'a1', agentName: null, needs: 'interactive-audio', context: 'function to_t (transfer_agent)' }))
      .toBe('an agent with no name (function to_t (transfer_agent))');
    expect(message(listener({ agentName: null, endpoint: '+442079460810' })))
      .toBe('the listener on an agent with no name that answers +442079460810 (listens on this agent)');
    expect(message(listener({ agentName: null, endpoint: null })))
      .toBe('a browser listener, or a listener whose number was released, on an agent with no name, made 2026-12-01 10:15 UTC (listens on this agent)');
  });

  test('with no label, the changed agent is "this agent", in the opening and in a listener on it', () => {
    const own = { instanceId: 'i1', agentId: 'self', agentName: null, createdAt: made, needs: 'interactive-audio', context: 'listens on this agent' };
    const other = { agentId: 'a1', agentName: null, needs: 'interactive-audio', context: 'function to_t (transfer_agent)' };
    const thrown = (referrers) => {
      try {
        assertKindChangeAllowed({ label: null, agentId: 'self', from: 'interactive-audio', to: 'text', referrers });
      } catch (err) {
        return err.message;
      }
      return null;
    };
    const opening = 'This agent cannot change type from interactive-audio to text while these need it to be type interactive-audio: ';
    const closing = '. Change or remove those references first';
    expect(thrown([{ ...own, endpoint: '+442079460830' }, other])).toBe(`${opening}the listener on this agent that answers +442079460830 `
      + `(listens on this agent); an agent with no name (function to_t (transfer_agent))${closing}`);
    expect(thrown([{ ...own, endpoint: 'a registration with no name' }]))
      .toBe(`${opening}the listener on this agent that answers a registration with no name (listens on this agent)${closing}`);
    expect(thrown([{ ...own, endpoint: null }])).toBe(`${opening}a browser listener, or a listener whose number was released, `
      + `on this agent, made 2026-12-01 10:15 UTC (listens on this agent)${closing}`);
  });

  test('listenerEndpoint names a registration with no name by its id unless asked not to', () => {
    const unnamed = { registration: { id: 'r1', name: null } };
    expect(listenerEndpoint(unnamed)).toBe('registration r1');
    expect(listenerEndpoint(unnamed, { withoutIds: true })).toBe('a registration with no name');
    expect(listenerEndpoint({ registration: { id: 'r1', name: 'Office PBX' } }, { withoutIds: true })).toBe('registration Office PBX');
    expect(listenerEndpoint({ number: { number: '442079460810' } }, { withoutIds: true })).toBe('+442079460810');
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

  const minute = (date) => `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  const browser = (agentName, instance) =>
    `a browser listener, or a listener whose number was released, on agent "${agentName}", made ${minute(instance.createdAt)}`;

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
    expect(res.body).toEqual(refusal('B', 'interactive-audio', 'text', [`agent "A" (function to_b (transfer_agent))`]));
    await unchanged(b);
  });

  test('PUT turns a subagent target into a voice agent: 400, naming the agent that calls it', async () => {
    const c = await textAgent('C');
    const a2 = await voiceAgent('A2', { functions: [target('subagent', c.id, 'ask_c')] });
    const res = await call(routes.putAgent, TO_VOICE, { agentId: c.id });
    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual(refusal('C', 'text', 'interactive-audio', [`agent "A2" (function ask_c (subagent))`]));
    await unchanged(c);
  });

  test('PUT turns a set member that another member transfers to into a text agent: 400, and the set version stays', async () => {
    const { set, reception, billing } = await team();
    const res = await call(routes.putAgent, TO_TEXT, { agentId: billing.id });
    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual(refusal('Billing', 'interactive-audio', 'text', [`agent "Reception" (function to_billing (transfer_agent))`]));
    await unchanged(billing);
    expect((await AgentSet.findByPk(set.id)).version).toBe(set.version);
  });

  test('a set write that names only the member another member transfers to, turning it into a text agent: 400', async () => {
    const { set, reception, billing } = await team();
    await expect(patchAgentSetForAgent(set.id, { agents: [{ label: 'billing', ...TO_TEXT }] }, owner))
      .rejects.toThrow(refusal('billing', 'interactive-audio', 'text', [`agent "Reception" (function to_billing (transfer_agent))`]).message);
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
    expect(res.body).toEqual(refusal('billing', 'interactive-audio', 'text', [`agent "Outside" (function to_billing (transfer_agent))`]));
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
      [one.id, `${browser('Holder', one)} (bridgedTransferToAgent["9"])`],
      [own.id, `${browser('Back', own)} (listens on this agent)`],
    ].sort(([x], [y]) => x.localeCompare(y)).map(([, named]) => named)));
    expect(toText.body.message).not.toContain(one.id);
    expect(toText.body.message).not.toContain(holder.id);
    await unchanged(back);

    const toVoice = await call(routes.putAgent, TO_VOICE, { agentId: summary.id });
    expect(toVoice.statusCode).toBe(400);
    expect(toVoice.body).toEqual(refusal('Summary', 'text', 'interactive-audio', [
      `${browser('Holder', one)} (bridgedTransferToAgent["9"].summaryAgent)`,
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
      .toEqual(refusal('Back', 'interactive-audio', 'text', [`agent "Holder" (options.bridgedTransferToAgent["9"])`]));
    expect((await call(routes.putAgent, TO_VOICE, { agentId: summary.id })).body)
      .toEqual(refusal('Summary', 'text', 'interactive-audio', [`agent "Holder" (options.bridgedTransferToAgent["9"].summaryAgent)`]));
  });

  test('a listener with a number, one with a registration and one with neither are named by what they answer', async () => {
    const back = await voiceAgent('Back');
    const holder = await voiceAgent('Holder');
    const numbered = await listener(holder.id, { 1: { agent: back.id } });
    const number = `44${Date.now().toString().slice(-9)}`;
    await PhoneNumber.create({ number, handler: 'livekit', organisationId: user.organisationId, instanceId: numbered.id });
    const registered = await listener(holder.id, { 2: { agent: back.id } });
    await PhoneRegistration.create({
      name: 'Office PBX', handler: 'livekit', registrar: 'sip.example.com', username: `user-${randomUUID()}`, password: 'secret',
      organisationId: user.organisationId, instanceId: registered.id,
    });
    const unnamed = await listener(holder.id, { 3: { agent: back.id } });
    const unnamedRegistration = await PhoneRegistration.create({
      handler: 'livekit', registrar: 'sip.example.com', username: `user-${randomUUID()}`, password: 'secret',
      organisationId: user.organisationId, instanceId: unnamed.id,
    });
    const bare = await listener(back.id, null);

    const res = await call(routes.putAgent, TO_TEXT, { agentId: back.id });
    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual(refusal('Back', 'interactive-audio', 'text', [
      [numbered.id, `the listener on agent "Holder" that answers +${number} (bridgedTransferToAgent["1"])`],
      [registered.id, 'the listener on agent "Holder" that answers registration Office PBX (bridgedTransferToAgent["2"])'],
      [unnamed.id, 'the listener on agent "Holder" that answers a registration with no name (bridgedTransferToAgent["3"])'],
      [bare.id, `${browser('Back', bare)} (listens on this agent)`],
    ].sort(([x], [y]) => x.localeCompare(y)).map(([, named]) => named)));
    expect(res.body.message).not.toContain(unnamedRegistration.id);
    await unchanged(back);
  });

  test('an agent with no name is named as one, not by its id', async () => {
    const b = await voiceAgent('B');
    const nameless = await Agent.create({
      modelName: VOICE_MODEL, prompt: 'N', userId: user.id, organisationId: user.organisationId, functions: [target('transfer_agent', b.id, 'to_b')],
    }, { validate: false });
    const res = await call(routes.putAgent, TO_TEXT, { agentId: b.id });
    expect(res.body).toEqual(refusal('B', 'interactive-audio', 'text', ['an agent with no name (function to_b (transfer_agent))']));
    expect(res.body.message).not.toContain(nameless.id);
  });

  test('PUT on an agent with no name and no label: "This agent", and a listener on it is "the listener on this agent"', async () => {
    const b = await Agent.create({ modelName: VOICE_MODEL, prompt: 'B', userId: user.id, organisationId: user.organisationId });
    await voiceAgent('A', { functions: [target('transfer_agent', b.id, 'to_b')] });
    const own = await listener(b.id, null);
    const number = `44${Date.now().toString().slice(-9)}`;
    await PhoneNumber.create({ number, handler: 'livekit', organisationId: user.organisationId, instanceId: own.id });
    const res = await call(routes.putAgent, TO_TEXT, { agentId: b.id });
    expect(res.statusCode).toBe(400);
    const named = ['agent "A" (function to_b (transfer_agent))', `the listener on this agent that answers +${number} (listens on this agent)`];
    expect(res.body).toEqual({
      message: 'This agent cannot change type from interactive-audio to text while these need it to be type interactive-audio: '
        + `${named.join('; ')}. Change or remove those references first`,
    });
    expect(res.body.message).not.toContain(b.id);
    expect(res.body.message).not.toContain(own.id);
    await unchanged(b.get({ plain: true }));
  });

  test('PUT on a set member with a label and no name names it by its label', async () => {
    const res = await call(routes.createSet, {
      name: 'Front office',
      agents: [
        { label: 'reception', name: 'Reception', modelName: VOICE_MODEL, prompt: 'R', functions: [target('transfer_agent', 'label:billing', 'to_billing')] },
        { label: 'billing', modelName: VOICE_MODEL, prompt: 'B' },
      ],
    });
    expect(res.statusCode).toBe(200);
    const billing = res.body.agents.find((a) => a.label === 'billing');
    const own = await listener(billing.id, null);
    const refused = await call(routes.putAgent, TO_TEXT, { agentId: billing.id });
    expect(refused.statusCode).toBe(400);
    expect(refused.body).toEqual(refusal('billing', 'interactive-audio', 'text', [
      'agent "Reception" (function to_billing (transfer_agent))',
      `${browser('billing', own)} (listens on this agent)`,
    ]));
    expect(refused.body.message).not.toContain(billing.id);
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

    const named = `agent "Reception" (function to_billing (transfer_agent))`;
    expect(results).toHaveLength(2);
    expect(results[0]).toEqual({ error: refusal('billing', 'interactive-audio', 'text', [named]).message });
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
    expect(refused.body).toEqual(refusal('B', 'interactive-audio', 'text', [`agent "Visible" (function to_b (transfer_agent))`]));
    expect(refused.body.message).not.toContain('Hidden');

    await call(routes.putAgent, { functions: [] }, { agentId: visible.id });
    const taken = await call(routes.putAgent, TO_TEXT, { agentId: b.id });
    expect(taken.statusCode).toBe(200);
  });
});
