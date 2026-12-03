// database-test-wrapper sets the POSTGRES_* env for the standard test container
// BEFORE lib/database.js is imported (text-chat.js pulls it in transitively),
// and its teardown closes the import-time connections so jest can exit.
import { setupRealDatabase, teardownRealDatabase } from './setup/database-test-wrapper.js';
import { FakeChatLlm } from './fixtures/fake-chat-llm.mjs';
import { FakeWs } from './fixtures/fake-ws.mjs';

// The endpoint's driver imports read provider keys at module scope.
process.env.ANTHROPIC_API_KEY ||= 'test-key';

const textChat = await import('../lib/text-chat.js');
const { ChatSession } = await import('../lib/database.js');
const chatModule = (await import('../api/paths/agents/{agentId}/chat.js')).default;

// A chat start may carry the user's first message. An edit session then opens
// with one turn that answers it, and records it as the user's first turn.

const logger = {
  info() {}, warn() {}, error() {}, debug() {}, trace() {},
  child() { return this; },
};

// A builder agent, so the session keeps a transcript.
const agent = {
  id: 'builtin:set-builder',
  organisationId: 'org-fm-1',
  userId: 'user-fm-1',
  modelName: 'text:anthropic/claude-sonnet-5',
  functions: [],
  keys: [],
  options: {},
  mcpServers: [],
};

const set = {
  id: '6f1c7a52-6a55-4d0e-9a4b-3d8f1f0e2a10',
  name: 'Front Desk',
  agents: [{ label: 'reception', name: 'Reception', prompt: 'You answer the phone.' }],
};
const message = 'Make the reception agent sound more formal.';

// Opening prompts each fake driver received, in order.
let prompts = [];
let makeLlm = () => new FakeChatLlm({ tag: 'A' });

beforeAll(async () => {
  await setupRealDatabase();
  textChat.setChatLlmFactory((session) => {
    const llm = makeLlm(session);
    const raw = llm.rawCompletion.bind(llm);
    llm.rawCompletion = (input, ...rest) => {
      if (input) prompts.push(input);
      return raw(input, ...rest);
    };
    return llm;
  });
});

afterAll(async () => {
  textChat.setChatLlmFactory(null);
  await ChatSession.destroy({ where: { organisationId: agent.organisationId } });
  await teardownRealDatabase();
});

beforeEach(() => {
  prompts = [];
  makeLlm = () => new FakeChatLlm({ tag: 'A' });
});

async function openAndAttach(opts) {
  const session = await textChat.createChatSession({ agent: { ...agent }, logger, ...opts });
  const ws = new FakeWs();
  await session.handleChat(ws);
  await session.lastPersist;
  return { session, ws };
}

describe('acceptFirstMessage', () => {
  const ok = { firstMessage: message, set };

  test('takes a message for a set with members', () => {
    expect(textChat.acceptFirstMessage(ok)).toBe(message);
  });

  test.each([
    ['no message', { ...ok, firstMessage: undefined }],
    ['a null message', { ...ok, firstMessage: null }],
    ['a non-string message', { ...ok, firstMessage: 42 }],
    ['a blank message', { ...ok, firstMessage: '  \n\t ' }],
    ['an over-long message', { ...ok, firstMessage: 'x'.repeat(32001) }],
    ['no set', { ...ok, set: undefined }],
    ['an empty set', { ...ok, set: { ...set, agents: [] } }],
    ['a set with no agents array', { ...ok, set: { id: set.id, name: set.name } }],
    ['a test result', { ...ok, testResult: { legs: [] } }],
    ['a history', { ...ok, history: [{ role: 'user', text: 'earlier' }] }],
    ['headless', { ...ok, headless: true }],
  ])('ignores it with %s', (_name, input) => {
    expect(textChat.acceptFirstMessage(input)).toBeNull();
  });

  test('takes a message of exactly 32,000 characters', () => {
    const long = 'y'.repeat(32000);
    expect(textChat.acceptFirstMessage({ ...ok, firstMessage: long })).toBe(long);
  });

  test('a history with nothing usable in it is not a resume', () => {
    expect(textChat.acceptFirstMessage({ ...ok, history: [{ role: 'user', text: '' }] })).toBe(message);
  });
});

describe('an edit session started with a first message', () => {
  test('answers the message in one turn and records it as the user turn', async () => {
    const { session, ws } = await openAndAttach({ set, knowledge: 'WEBSITE KNOWLEDGE: none yet', firstMessage: message });

    expect(prompts).toHaveLength(1);
    const [prompt] = prompts;
    // The set has been through the row's JSON column, so compare it parsed.
    expect(JSON.parse(prompt.split('CURRENT SET (JSON):\n')[1].split('\n')[0])).toEqual(set);
    expect(prompt).toContain('patch_agent_set');
    expect(prompt).toContain('update_agent_set');
    expect(prompt).toContain('test_agent');
    expect(prompt).toContain('Do not greet');
    expect(prompt).not.toContain('Greet briefly');
    // The message comes last, after the set and the knowledge block.
    expect(prompt.endsWith(`THE USER'S FIRST MESSAGE:\n${message}`)).toBe(true);
    expect(prompt.indexOf('WEBSITE KNOWLEDGE')).toBeGreaterThan(prompt.indexOf('CURRENT SET (JSON)'));
    expect(prompt.indexOf('WEBSITE KNOWLEDGE')).toBeLessThan(prompt.indexOf("THE USER'S FIRST MESSAGE"));

    expect(ws.frames.map((f) => f.type).slice(0, 2)).toEqual(['attached', 'user_echo']);
    expect(ws.ofType('user_echo')).toEqual([{ type: 'user_echo', text: message }]);
    expect(ws.ofType('agent')).toHaveLength(1);

    expect(session.turnsCount).toBe(1);
    expect(session.transcript.map(({ role, text }) => ({ role, text }))).toEqual([
      { role: 'user', text: message },
      { role: 'agent', text: ws.ofType('agent')[0].text },
    ]);
    const row = await ChatSession.findByPk(session.id);
    expect(row.turns).toBe(1);
    expect(row.transcript.filter((e) => e.role === 'user').map((e) => e.text)).toEqual([message]);
    expect(row.state.seed).toBeNull();
    session.teardown();
  });

  test('a later user message is an ordinary second turn', async () => {
    const { session, ws } = await openAndAttach({ set, firstMessage: message });
    ws.say('And rename it to Front Office.');
    await ws.waitFor((f) => f.type === 'agent' && /Front Office/.test(f.text), { what: 'second reply' });
    expect(session.turnsCount).toBe(2);
    expect(session.transcript.filter((e) => e.role === 'user').map((e) => e.text))
      .toEqual([message, 'And rename it to Front Office.']);
    session.teardown();
  });
});

describe('a first message that is not taken opens the session as before', () => {
  const opens = [
    ['a test result', { set, testResult: { legs: [] } }, 'TEST RESULT (JSON)'],
    ['a history', { set, history: [{ role: 'user', text: 'earlier' }] }, 'RESUMING'],
    ['an empty set', { set: { ...set, agents: [] } }, 'BUILD a new agent team'],
    ['a blank message', { set }, 'Greet briefly, summarise it'],
  ];

  test.each(opens)('with %s', async (_name, opts, marker) => {
    const blank = _name === 'a blank message';
    const { session, ws } = await openAndAttach({ ...opts, firstMessage: blank ? '   ' : message });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(marker);
    expect(prompts[0]).not.toContain(message);
    expect(ws.ofType('user_echo')).toEqual([]);
    expect(session.turnsCount || 0).toBe(0);
    expect((session.transcript || []).filter((e) => e.role === 'user')).toEqual([]);
    const row = await ChatSession.findByPk(session.id);
    expect(row.turns).toBe(0);
    session.teardown();
  });

  test('with an over-long message', async () => {
    const { session, ws } = await openAndAttach({ set, firstMessage: 'z'.repeat(32001) });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('Greet briefly, summarise it');
    expect(ws.ofType('user_echo')).toEqual([]);
    session.teardown();
  });

  test('headless', async () => {
    const { session, ws } = await openAndAttach({ set, headless: true, firstMessage: message });
    expect(prompts).toEqual([]);
    expect(ws.ofType('user_echo')).toEqual([]);
    expect(session.turnsCount || 0).toBe(0);
    session.teardown();
  });
});

describe('a session claimed before its first-message opening has finished', () => {
  // A driver whose first completion waits until the test lets it go, so the
  // session can be taken mid-turn, as a shutdown does.
  function gatedLlm({ exportable }) {
    const llm = new FakeChatLlm({ tag: 'A' });
    let open;
    const gate = new Promise((resolve) => { open = resolve; });
    const raw = llm.rawCompletion.bind(llm);
    llm.rawCompletion = async (input, ...rest) => {
      if (input) llm.messages.push({ role: 'user', content: input });
      await gate;
      llm.messages.pop();
      return raw(input, ...rest);
    };
    if (!exportable) llm.exportConversation = () => null;
    return { llm, open };
  }

  test.each([
    ['with the conversation in the snapshot', true],
    ['with no conversation in the snapshot', false],
  ])('still answers the message, recorded once (%s)', async (_name, exportable) => {
    const gated = gatedLlm({ exportable });
    let built = 0;
    makeLlm = () => (built++ === 0 ? gated.llm : new FakeChatLlm({ tag: 'B' }));

    const { id } = await textChat.openChatSession({ agent: { ...agent }, set, firstMessage: message, logger });
    const ws1 = new FakeWs();
    const first = textChat.attachChatSession(id, ws1, { logger });
    await ws1.waitFor((f) => f.type === 'status', { what: 'opening turn started' });
    const held = textChat.getChatSession(id);
    await held.release({ force: true });
    expect(textChat.getChatSession(id)).toBeUndefined();

    const before = await ChatSession.findByPk(id);
    expect(before.owner).toBeNull();
    expect(before.state.opened).toBe(false);
    expect(before.state.firstMessageRecorded).toBe(true);
    expect(before.state.seed.firstMessage).toBe(message);

    const ws2 = new FakeWs();
    await textChat.attachChatSession(id, ws2, { logger });
    const session = textChat.getChatSession(id);
    await session.lastPersist;

    // The model on the new holder answered the first-message prompt.
    expect(session.llm.tag).toBe('B');
    const asked = session.llm.messages.filter((m) => m.role === 'user').map((m) => m.content);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain(`THE USER'S FIRST MESSAGE:\n${message}`);
    expect(ws2.ofType('agent')).toHaveLength(1);
    // Already echoed to the first socket: not echoed again.
    expect(ws2.ofType('user_echo')).toEqual([]);

    const after = await ChatSession.findByPk(id);
    expect(after.owner).not.toBeNull();
    expect(after.state.opened).toBe(true);
    expect(after.turns).toBe(1);
    expect(after.transcript.filter((e) => e.role === 'user').map((e) => e.text)).toEqual([message]);
    expect(after.transcript.filter((e) => e.role === 'agent')).toHaveLength(1);

    // The first holder's turn ends without writing anything.
    gated.open();
    await first;
    await held.queue;
    expect((await ChatSession.findByPk(id)).transcript).toEqual(after.transcript);
    session.teardown();
  });
});

describe('POST /agents/{agentId}/chat with firstMessage', () => {
  const agentChat = chatModule(logger).POST;
  const start = async (body) => {
    const res = {
      _status: null,
      _body: null,
      locals: { user: { id: agent.userId, role: 'owner', organisationId: agent.organisationId } },
      status(code) { this._status = code; return this; },
      send(data) { this._body = data; return this; },
    };
    await agentChat({ params: { agentId: 'builtin:set-builder' }, body, query: {}, headers: {}, log: logger }, res);
    return res;
  };

  test('says firstMessage: true when it takes the message', async () => {
    const res = await start({ set, firstMessage: message });
    expect(res._status).toBeNull();
    expect(res._body).toEqual({ id: res._body.id, socket: `/chat/${res._body.id}`, firstMessage: true });
    const row = await ChatSession.findByPk(res._body.id);
    expect(row.state.seed.firstMessage).toBe(message);
  });

  test.each([
    ['no first message', { set }],
    ['an empty set', { set: { ...set, agents: [] }, firstMessage: message }],
    ['a test result', { set, testResult: { legs: [] }, firstMessage: message }],
    ['a history', { set, history: [{ role: 'user', text: 'earlier' }], firstMessage: message }],
    ['headless', { set, headless: true, firstMessage: message }],
    ['a blank message', { set, firstMessage: ' ' }],
    ['a null message', { set, firstMessage: null }],
  ])('leaves the key out with %s', async (_name, body) => {
    const res = await start(body);
    expect(res._status).toBeNull();
    expect(Object.keys(res._body).sort()).toEqual(['id', 'socket']);
    const row = await ChatSession.findByPk(res._body.id);
    expect(row.state.seed.firstMessage).toBeNull();
  });
});
