// database-test-wrapper sets the POSTGRES_* env before lib/database.js is
// imported (text-chat.js pulls it in), and its teardown closes the connections.
import http from 'node:http';
import { setupRealDatabase, teardownRealDatabase } from './setup/database-test-wrapper.js';

const { createChatSession } = await import('../lib/text-chat.js');
const { default: Anthropic } = await import('../lib/models/anthropic.js');
const { default: OpenAi } = await import('../lib/models/openai.js');
const { default: Deepseek } = await import('../lib/models/deepseek.js');
const { default: Gemini } = await import('../lib/models/gemini.js');

// A text chat turn in which the model calls a tool that is not in its list.
// Each driver below is the real one with its client replaced, so no request
// leaves the process. The call fails on its own, the driver sends the failure
// back in its provider's shape, and the turn ends normally. Other failed calls
// go to the provider as plain results.

const logger = {
  info() {}, warn() {}, error() {}, debug() {},
  child() { return this; },
};

const lookup = {
  name: 'lookup',
  implementation: 'stub',
  description: 'Look something up',
  result: 'the answer to {q} is 42',
  input_schema: { type: 'object', properties: { q: { type: 'string', description: 'query' } } },
};

const NOT_AVAILABLE = JSON.stringify({ error: 'Tool "search_docs" is not available now. Carry on without it.' });

const driverArgs = (modelName) => ({
  logger,
  user: 'test',
  prompt: 'You are a test agent.',
  functions: [lookup],
  options: { maxTokens: 4096 },
  model: modelName,
  modelName,
  mcpServers: [],
  keys: [],
});

/** Stands in for the SDK stream helper: no events, only the final result. */
function fakeStream(final) {
  return {
    on() { return this; },
    abort() {},
    finalMessage: async () => final,
    finalResponse: async () => final,
  };
}

/** A chat-completions stream: an async iterable of chunks with an abort controller. */
function fakeChunks(chunks) {
  return {
    controller: { abort() {} },
    async* [Symbol.asyncIterator]() { yield* chunks; },
  };
}

const usage = { input_tokens: 10, output_tokens: 5 };
const REPLY = 'Carrying on without it.';

/** The real Anthropic driver; its first round makes `calls`, its second replies. */
function anthropicDriver(requests, calls) {
  const llm = new Anthropic(driverArgs('text:anthropic/claude-sonnet-5'));
  const finals = [
    { role: 'assistant', content: calls.map(({ id, name, input }) => ({ type: 'tool_use', id, name, input })), stop_reason: 'tool_use', usage },
    { role: 'assistant', content: [{ type: 'text', text: REPLY }], stop_reason: 'end_turn', usage },
  ];
  llm.client = {
    messages: {
      stream: (params) => {
        requests.push(structuredClone(params));
        return fakeStream(finals.shift());
      },
    },
  };
  return llm;
}

/** The real Gemini driver; its first round makes `calls`, its second replies. */
function geminiDriver(requests, calls) {
  const llm = new Gemini(driverArgs('text:gemini/gemini-3.5-flash'));
  const functionCalls = calls.map(({ id, name, input }) => ({ id, name, args: input }));
  const responses = [
    {
      candidates: [{ content: { role: 'model', parts: functionCalls.map((functionCall) => ({ functionCall })) }, finishReason: 'STOP' }],
      functionCalls,
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
    },
    {
      candidates: [{ content: { role: 'model', parts: [{ text: REPLY }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
    },
  ];
  llm.ai = {
    models: {
      generateContent: async (request) => {
        requests.push(structuredClone(request));
        return responses.shift();
      },
    },
  };
  return llm;
}

const unknownCall = (id) => ({ id, name: 'search_docs', input: { query: 'transfers' } });

const drivers = {
  'anthropic (Messages)': {
    modelName: 'text:anthropic/claude-sonnet-5',
    build: (requests) => anthropicDriver(requests, [unknownCall('t1')]),
    failedResult(request) {
      return request.messages.at(-1).content;
    },
    expected: [{ type: 'tool_result', tool_use_id: 't1', content: NOT_AVAILABLE, is_error: true }],
  },
  'openai (Responses)': {
    modelName: 'text:openai/gpt-5.6-terra',
    build(requests) {
      const llm = new OpenAi(driverArgs('text:openai/gpt-5.6-terra'));
      const finals = [
        {
          status: 'completed',
          output: [{ type: 'function_call', call_id: 'c1', name: 'search_docs', arguments: '{"query":"transfers"}' }],
          usage: { input_tokens: 10, output_tokens: 5 },
        },
        {
          status: 'completed',
          output: [{ type: 'message', content: [{ type: 'output_text', text: 'Carrying on without it.' }] }],
          usage: { input_tokens: 12, output_tokens: 6 },
        },
      ];
      llm.client = {
        responses: {
          stream: (params) => {
            requests.push(structuredClone(params));
            return fakeStream(finals.shift());
          },
        },
      };
      return llm;
    },
    failedResult(request) {
      return request.input.filter((item) => item.type === 'function_call_output');
    },
    expected: [{ type: 'function_call_output', call_id: 'c1', output: NOT_AVAILABLE }],
  },
  'openai-compatible (Chat Completions)': {
    modelName: 'text:deepseek/deepseek-chat',
    build(requests) {
      const llm = new Deepseek(driverArgs('text:deepseek/deepseek-chat'));
      const rounds = [
        [
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'd1', function: { name: 'search_docs', arguments: '{"query":"transfers"}' } }] }, finish_reason: 'tool_calls' }] },
          { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } },
        ],
        [
          { choices: [{ delta: { content: 'Carrying on without it.' }, finish_reason: 'stop' }] },
          { choices: [], usage: { prompt_tokens: 12, completion_tokens: 6 } },
        ],
      ];
      llm.client = {
        chat: {
          completions: {
            create: async (body) => {
              requests.push(structuredClone(body));
              return fakeChunks(rounds.shift());
            },
          },
        },
      };
      return llm;
    },
    failedResult(request) {
      return request.messages.filter((m) => m.role === 'tool');
    },
    expected: [{ role: 'tool', tool_call_id: 'd1', content: NOT_AVAILABLE }],
  },
  'gemini (Google GenAI)': {
    modelName: 'text:gemini/gemini-3.5-flash',
    build: (requests) => geminiDriver(requests, [unknownCall('g1')]),
    failedResult(request) {
      return request.contents.at(-1).parts;
    },
    expected: [{ functionResponse: { name: 'search_docs', id: 'g1', response: { error: NOT_AVAILABLE } } }],
  },
};

beforeAll(async () => {
  await setupRealDatabase();
});

afterAll(async () => {
  await teardownRealDatabase();
});

describe.each(Object.entries(drivers))('text chat, %s: a call to a tool the agent does not have', (label, driver) => {
  test('fails that call only, and the turn ends normally', async () => {
    const requests = [];
    const session = await createChatSession({
      agent: {
        id: 'agent-1',
        organisationId: 'org-1',
        userId: 'user-1',
        modelName: driver.modelName,
        functions: [lookup],
        keys: [],
        options: {},
        mcpServers: [],
      },
      logger,
    });
    session.llm = driver.build(requests);
    const frames = [];
    await session.runTurn('how do transfers work?', (f) => frames.push(f));

    // Two requests: the one that named the tool, and the one with its failed result.
    expect(requests).toHaveLength(2);
    expect(driver.failedResult(requests[1])).toMatchObject(driver.expected);

    expect(frames.filter((f) => f.type === 'error')).toEqual([]);
    expect(frames).toContainEqual({ type: 'tool_call', calls: [{ name: 'search_docs', input: { query: 'transfers' } }] });
    expect(frames).toContainEqual({
      type: 'tool_result',
      results: [{ name: 'search_docs', input: { query: 'transfers' }, result: NOT_AVAILABLE }],
    });
    expect(frames).toContainEqual({ type: 'agent', text: 'Carrying on without it.' });
    expect(frames.at(-1)).toEqual({ type: 'turn_complete' });

    // The handler's marker is read by the driver and goes no further.
    expect(JSON.stringify(requests)).not.toContain('unknownTool');
    expect(JSON.stringify(frames)).not.toContain('unknownTool');
  });
});

describe('text chat: an unknown tool in the same round as a known one', () => {
  test('both calls are answered, each with its own result', async () => {
    const results = [];
    const llm = {
      rawCompletion: async () => ({
        text: '',
        calls: [
          { id: 'u1', name: 'search_docs', input: {} },
          { id: 'k1', name: 'lookup', input: { q: 'life' } },
        ],
      }),
      callResult: async (r) => {
        results.push(r);
        return { text: 'Done.', calls: [] };
      },
    };
    const session = await createChatSession({
      agent: {
        id: 'agent-2',
        organisationId: 'org-1',
        userId: 'user-1',
        modelName: 'text:anthropic/claude-sonnet-5',
        functions: [lookup],
        keys: [],
        options: {},
        mcpServers: [],
      },
      logger,
    });
    session.llm = llm;
    const frames = [];
    await session.runTurn('look it up', (f) => frames.push(f));

    expect(results).toHaveLength(1);
    expect(results[0].map(({ id, result, error, unknownTool }) => ({ id, result, failed: !!error, unknownTool: !!unknownTool }))).toEqual([
      { id: 'u1', result: NOT_AVAILABLE, failed: true, unknownTool: true },
      { id: 'k1', result: 'the answer to life is 42', failed: false, unknownTool: false },
    ]);
    expect(frames.filter((f) => f.type === 'error')).toEqual([]);
    expect(frames).toContainEqual({ type: 'agent', text: 'Done.' });
    expect(frames.at(-1)).toEqual({ type: 'turn_complete' });
  });
});

describe('text chat: other failed calls go to the provider as plain results', () => {
  // A local REST endpoint that answers every request with 404 and a body.
  let server;
  let hits = 0;
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      hits += 1;
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: 'no such booking' }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  });
  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  const failingFunctions = () => [
    {
      name: 'find_booking',
      implementation: 'rest',
      method: 'get',
      url: `http://127.0.0.1:${server.address().port}/bookings/{ref}`,
      description: 'Find a booking',
      input_schema: { type: 'object', properties: { ref: { type: 'string' } } },
    },
    {
      name: 'list_voices',
      implementation: 'builtin',
      platform: 'list_voices',
      description: 'List voices',
      input_schema: { type: 'object', properties: { modelName: { type: 'string' } } },
    },
  ];
  // A REST call answered 404, and a builtin that throws because modelName is missing.
  const failingCalls = [
    { id: 'r1', name: 'find_booking', input: { ref: 'AB12' } },
    { id: 'b1', name: 'list_voices', input: {} },
  ];
  const REST_BODY = JSON.stringify({ message: 'no such booking' }, null, 2);
  const BUILTIN_ERROR = expect.stringMatching(/^\{"error":"list_voices requires a modelName/);

  const cases = {
    anthropic: {
      modelName: 'text:anthropic/claude-sonnet-5',
      build: (requests) => anthropicDriver(requests, failingCalls),
      check(request) {
        const blocks = request.messages.at(-1).content;
        expect(blocks).toMatchObject([
          { type: 'tool_result', tool_use_id: 'r1', content: REST_BODY },
          { type: 'tool_result', tool_use_id: 'b1', content: BUILTIN_ERROR },
        ]);
        expect(blocks.filter((b) => 'is_error' in b)).toEqual([]);
      },
    },
    gemini: {
      modelName: 'text:gemini/gemini-3.5-flash',
      build: (requests) => geminiDriver(requests, failingCalls),
      check(request) {
        expect(request.contents.at(-1).parts).toEqual([
          { functionResponse: { name: 'find_booking', id: 'r1', response: { result: REST_BODY } } },
          { functionResponse: { name: 'list_voices', id: 'b1', response: { result: BUILTIN_ERROR } } },
        ]);
      },
    },
  };

  test.each(Object.entries(cases))('%s: a failed REST call and a failed builtin are not marked as failed', async (name, c) => {
    hits = 0;
    const requests = [];
    const session = await createChatSession({
      agent: {
        id: 'agent-3',
        organisationId: 'org-1',
        userId: 'user-1',
        modelName: c.modelName,
        functions: failingFunctions(),
        keys: [],
        options: {},
        mcpServers: [],
      },
      logger,
    });
    session.llm = c.build(requests);
    const frames = [];
    await session.runTurn('find booking AB12', (f) => frames.push(f));

    expect(hits).toBe(1);
    expect(requests).toHaveLength(2);
    c.check(requests[1]);
    expect(frames.filter((f) => f.type === 'error')).toEqual([]);
    expect(frames).toContainEqual({ type: 'agent', text: REPLY });
  });
});

describe('text chat, anthropic: an unknown tool beside a question to the user', () => {
  test('its failed result is sent, still marked, when the answer resumes the turn', async () => {
    const requests = [];
    const session = await createChatSession({
      agent: {
        id: 'agent-4',
        organisationId: 'org-1',
        userId: 'user-1',
        modelName: 'text:anthropic/claude-sonnet-5',
        functions: [{
          name: 'ask_user',
          implementation: 'builtin',
          platform: 'ask_user',
          description: 'Ask the user a question',
          input_schema: { type: 'object', properties: { question: { type: 'string' } } },
        }],
        keys: [],
        options: {},
        mcpServers: [],
      },
      logger,
    });
    session.llm = anthropicDriver(requests, [
      unknownCall('t1'),
      { id: 't2', name: 'ask_user', input: { question: 'Which booking?' } },
    ]);
    const frames = [];
    await session.runTurn('find my booking', (f) => frames.push(f));
    expect(frames).toContainEqual(expect.objectContaining({ type: 'question', id: 't2', question: 'Which booking?' }));
    expect(requests).toHaveLength(1);

    await session.runTurn('AB12', (f) => frames.push(f));
    expect(requests).toHaveLength(2);
    const blocks = requests[1].messages.at(-1).content;
    expect(blocks).toMatchObject([
      { type: 'tool_result', tool_use_id: 't1', content: NOT_AVAILABLE, is_error: true },
      { type: 'tool_result', tool_use_id: 't2', content: 'AB12' },
    ]);
    expect('is_error' in blocks[1]).toBe(false);
    expect(JSON.stringify(requests)).not.toContain('unknownTool');
    expect(JSON.stringify(frames)).not.toContain('unknownTool');
    expect(frames).toContainEqual({ type: 'agent', text: REPLY });
  });
});
