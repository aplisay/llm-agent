/**
 * A database that has not had the edit versions upgrade. lib/database.js
 * finds this at boot, leaves the version columns out of the models and
 * switches the step off. Writes then raise nothing.
 */
import { stepOff } from '../lib/schema-guards.js';
import { versionsReady, raiseVersion, agentSnapshot, agentChangedSince } from '../lib/edit-versions.js';

function row(values) {
  return { ...values, getDataValue(field) { return this[field]; } };
}

describe('edit versions', () => {
  test('a change to a covered field counts, a change to keys or a key reorder does not', () => {
    const agent = row({ prompt: 'Hello', functions: [{ name: 'a', input_schema: { type: 'object', properties: {} } }], keys: [] });
    const before = agentSnapshot(agent);
    agent.keys = [{ name: 'CRM', value: 'k' }];
    agent.functions = [{ input_schema: { properties: {}, type: 'object' }, name: 'a' }];
    expect(agentChangedSince(agent, before)).toBe(false);
    agent.functions[0].description = undefined;
    expect(agentChangedSince(agent, before)).toBe(false);
    agent.prompt = 'Hello there';
    expect(agentChangedSince(agent, before)).toBe(true);
  });

  test('a covered field changed in place still counts', () => {
    const agent = row({ functions: [{ name: 'to_orders', input_schema: { properties: { agent: { from: 'id-1' } } } }] });
    const before = agentSnapshot(agent);
    agent.functions[0].input_schema.properties.agent.from = 'id-2';
    expect(agentChangedSince(agent, before)).toBe(true);
  });

  test('a write raises the version by one', () => {
    const set = { version: 4 };
    raiseVersion(set);
    expect(set.version).toBe(5);
  });

  describe('with the edit versions step off', () => {
    beforeAll(() => stepOff('editVersions'));

    test('versions are not ready, and a write raises nothing', () => {
      expect(versionsReady()).toBe(false);
      const set = {};
      raiseVersion(set);
      expect(set).toEqual({});
    });
  });
});
