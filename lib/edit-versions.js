/**
 * Versions on agents and agent sets. An agent's version goes up when a write
 * changes what it stores, other than its keys. A set's version goes up once
 * for each write that changes its name, its description, its members or any
 * member. Reads return both. See docs/agent-sets-and-subagents.md.
 *
 * This module reads no database, so anything may import it.
 */
import { isDeepStrictEqual } from 'node:util';
import { stepReady } from './schema-guards.js';

/** The agent fields a version covers. Keys are write-only, so no reader holds a copy to overwrite. */
export const VERSIONED_AGENT_FIELDS = [
  'name', 'description', 'modelName', 'prompt', 'promptMetadata', 'options', 'functions', 'mcpServers', 'type',
  'label', 'agentSetId',
];

/** False until `upgrade-db` has added the version columns. */
export function versionsReady() {
  return stepReady('editVersions');
}

// A JSON round trip, so a property set to undefined in memory compares equal to the stored row, which has none.
function plain(value) {
  return value === undefined || value === null ? null : JSON.parse(JSON.stringify(value));
}

/** A copy of the stored values a version covers, taken before a write changes them. */
export function agentSnapshot(agent) {
  return Object.fromEntries(VERSIONED_AGENT_FIELDS.map((field) => [field, plain(agent.getDataValue(field))]));
}

/** Whether a write has changed a value the version covers since `snapshot` was taken. */
export function agentChangedSince(agent, snapshot) {
  return VERSIONED_AGENT_FIELDS.some((field) => !isDeepStrictEqual(snapshot[field], plain(agent.getDataValue(field))));
}

/** Raise the version of a row that is about to be saved. Does nothing before the upgrade. */
export function raiseVersion(row) {
  if (versionsReady()) row.version = (row.version ?? 1) + 1;
}
