// database-test-wrapper sets the POSTGRES_* env before lib/database.js is
// imported (text-chat.js pulls it in), and its teardown closes the connections.
import { setupRealDatabase, teardownRealDatabase } from './setup/database-test-wrapper.js';

const { createChatSession } = await import('../lib/text-chat.js');
const { default: Anthropic } = await import('../lib/models/anthropic.js');
const { default: OpenAi } = await import('../lib/models/openai.js');
const { default: Deepseek } = await import('../lib/models/deepseek.js');
const { default: Gemini } = await import('../lib/models/gemini.js');

// A text chat turn in which the model calls a tool that is not in its list.
// Each driver below is the real one with its client replaced, so no request
// leaves the process. The call fails on its own, the driver sends the failure
// back in its provider's shape, and the turn ends normally.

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

const NOT_AVAILABLE = JSON.stringify({ error: 'Tool "search_docs" is not available. Do not call it again.' });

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

const drivers = {
  'anthropic (Messages)': {
    modelName: 'text:anthropic/claude-sonnet-5',
    build(requests) {
      const llm = new Anthropic(driverArgs('text:anthropic/claude-sonnet-5'));
      const finals = [
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 't1', name: 'search_docs', input: { query: 'transfers' } }],
          stop_reason: 'tool_use',
          usage: { input_tokens: 10, output_tokens: 5 },
        },
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'Carrying on without it.' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 12, output_tokens: 6 },
        },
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
    },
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
    build(requests) {
      const llm = new Gemini(driverArgs('text:gemini/gemini-3.5-flash'));
      const call = { id: 'g1', name: 'search_docs', args: { query: 'transfers' } };
      const responses = [
        {
          candidates: [{ content: { role: 'model', parts: [{ functionCall: call }] }, finishReason: 'STOP' }],
          functionCalls: [call],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
        },
        {
          candidates: [{ content: { role: 'model', parts: [{ text: 'Carrying on without it.' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 6 },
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
    },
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
    expect(results[0].map(({ id, result, error }) => ({ id, result, failed: !!error }))).toEqual([
      { id: 'u1', result: NOT_AVAILABLE, failed: true },
      { id: 'k1', result: 'the answer to life is 42', failed: false },
    ]);
    expect(frames.filter((f) => f.type === 'error')).toEqual([]);
    expect(frames).toContainEqual({ type: 'agent', text: 'Done.' });
    expect(frames.at(-1)).toEqual({ type: 'turn_complete' });
  });
});
