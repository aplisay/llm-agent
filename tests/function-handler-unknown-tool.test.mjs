import { jest } from '@jest/globals';
import { functionHandler } from '../lib/function-handler.js';
import { runSubagent } from '../lib/subagent.js';

// A call to a tool that is not in the agent's list fails that call only: the
// model gets an error result for it, and the other calls in the batch run.

const logger = {
  info() {}, warn() {}, error() {}, debug() {},
  child() { return this; },
};

const lookup = {
  name: 'lookup',
  implementation: 'stub',
  description: 'Look something up',
  result: 'the answer to {q} is 42',
  input_schema: { type: 'object', properties: { q: { type: 'string', required: true } } },
};

describe('function handler: a call to a tool the agent does not have', () => {
  test('fails that call with an error result, and the other calls still run', async () => {
    const metadata = { toolsCalls: {} };
    const messageHandler = jest.fn();
    const { function_results } = await functionHandler(
      [
        { id: 'a', name: 'search_docs', input: { query: 'transfers' } },
        { id: 'b', name: 'lookup', input: { q: 'life' } },
      ],
      [lookup], [], messageHandler, metadata, {},
    );

    expect(function_results).toHaveLength(2);
    const [unknown, known] = function_results;
    expect(unknown).toMatchObject({ id: 'a', name: 'search_docs', input: { query: 'transfers' } });
    expect(JSON.parse(unknown.result)).toEqual({ error: 'Tool "search_docs" is not available now. Carry on without it.' });
    expect(unknown.error).toEqual({ message: 'Tool "search_docs" is not available now. Carry on without it.' });
    expect(unknown.unknownTool).toBe(true);
    expect(known).toMatchObject({ id: 'b', name: 'lookup', result: 'the answer to life is 42' });
    expect(known.error).toBeUndefined();
    expect(known.unknownTool).toBeUndefined();

    // The unknown name is not written to metadata; the known call is.
    expect(Object.keys(metadata.toolsCalls)).toEqual(['lookup']);
    expect(messageHandler).toHaveBeenLastCalledWith({
      function_results: [
        { name: 'search_docs', input: { query: 'transfers' }, result: unknown.result },
        { name: 'lookup', input: { q: 'life' }, result: 'the answer to life is 42' },
      ],
    });
  });

  test('an agent with no functions gets the same error result', async () => {
    const { function_results } = await functionHandler(
      [{ id: 'a', name: '$TOOL_NAME', input: {} }],
      undefined, [], () => {}, {}, {},
    );
    expect(JSON.parse(function_results[0].result)).toEqual({ error: 'Tool "$TOOL_NAME" is not available now. Carry on without it.' });
    expect(function_results[0].error).toBeDefined();
    expect(function_results[0].unknownTool).toBe(true);
  });

  test('runs a batch when the caller passes no message handler', async () => {
    const { function_results } = await functionHandler(
      [
        { id: 'a', name: 'search_docs', input: {} },
        { id: 'b', name: 'lookup', input: { q: 'life' } },
      ],
      [lookup], [], undefined, {}, {},
    );
    expect(function_results.map((r) => r.result)).toEqual([
      JSON.stringify({ error: 'Tool "search_docs" is not available now. Carry on without it.' }),
      'the answer to life is 42',
    ]);
  });

  test('a failed builtin carries error, and is not marked as a call to an unknown tool', async () => {
    const listVoices = {
      name: 'list_voices',
      implementation: 'builtin',
      platform: 'list_voices',
      input_schema: { type: 'object', properties: { modelName: { type: 'string' } } },
    };
    const { function_results } = await functionHandler(
      [{ id: 'a', name: 'list_voices', input: {} }],
      [listVoices], [], () => {}, {}, {},
    );
    expect(function_results[0].error).toEqual({ message: expect.stringMatching(/^list_voices requires a modelName/) });
    expect(function_results[0].unknownTool).toBeUndefined();
  });
});

describe('subagent: a call to a tool the agent does not have', () => {
  test('the model gets the error result and the task still completes', async () => {
    const script = [
      { calls: [{ name: 'get_api_schema', id: '1', input: { name: 'Agent' } }] },
      { calls: [{ name: 'deliver_result', id: '2', input: { answer: 'done' } }] },
    ];
    const callResults = [];
    class FakeLlm {
      async completion() { return script.shift(); }
      async callResult(results) { callResults.push(results); return script.shift(); }
    }
    const { result, complete } = await runSubagent({
      agent: {
        id: '11111111-2222-3333-4444-555555555555',
        type: 'text',
        modelName: 'text:openai/gpt-4o',
        organisationId: 'org-1',
        prompt: 'You are a researcher.',
        keys: [],
        functions: [{
          name: 'deliver_result',
          implementation: 'builtin',
          platform: 'result',
          description: 'Deliver the answer',
          input_schema: { type: 'object', properties: { answer: { type: 'string', required: true } } },
        }],
      },
      input: { question: 'what is the schema?' },
      logger,
      implementationOverride: FakeLlm,
    });

    expect(complete).toBe(true);
    expect(result).toEqual({ answer: 'done' });
    expect(callResults).toHaveLength(1);
    expect(callResults[0][0]).toMatchObject({ id: '1', name: 'get_api_schema', error: expect.any(Object) });
    expect(callResults[0][0].result).toMatch(/not available/);
  });
});
