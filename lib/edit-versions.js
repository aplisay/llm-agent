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

/**
 * The agent fields a write's checks read, and the two that place it in a set.
 * Under its lock, a write starts again only when one of these changed after its
 * checks ran. tests/edit-versions-locks.test.mjs pins this list to the checks.
 */
export const CHECKED_AGENT_FIELDS = ['modelName', 'type', 'options', 'functions', 'promptMetadata', 'mcpServers', 'label', 'agentSetId'];

/** False until `upgrade-db` has added the version columns. */
export function versionsReady() {
  return stepReady('editVersions');
}

// A JSON round trip, so a property set to undefined in memory compares equal to the stored row, which has none.
function plain(value) {
  return value === undefined || value === null ? null : JSON.parse(JSON.stringify(value));
}

// Read through the model's getters: a recording key is stored encrypted with a new random value on each write,
// so its stored form differs between two writes of the same key.
const valueOf = (agent, field) => plain(agent.get(field));

/** A copy of the values a version covers (or of `fields`), taken before a write changes them. */
export function agentSnapshot(agent, fields = VERSIONED_AGENT_FIELDS) {
  return Object.fromEntries(fields.map((field) => [field, valueOf(agent, field)]));
}

/** A copy of the values a write's checks read, to compare with the row the write locks. */
export function checkedSnapshot(agent) {
  return agentSnapshot(agent, CHECKED_AGENT_FIELDS);
}

/** Whether any value in `snapshot` has changed since it was taken. */
export function agentChangedSince(agent, snapshot) {
  return Object.keys(snapshot).some((field) => !isDeepStrictEqual(snapshot[field], valueOf(agent, field)));
}

/** Raise the version of a row that is about to be saved. Does nothing before the upgrade. */
export function raiseVersion(row) {
  if (versionsReady()) row.version = (row.version ?? 1) + 1;
}

/** The members of a set and the values their checks read, in a form two reads can be compared by. */
export function membersSnapshot(agents) {
  return agents
    .map((agent) => ({ id: agent.id, ...checkedSnapshot(agent) }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

export function sameSnapshot(a, b) {
  return isDeepStrictEqual(a, b);
}

/**
 * The checks save() runs, run now: the model's checks, and the field checks of
 * the fields that changed. A model check may ask a voice vendor for its list,
 * so writes run this before their transaction, then save with validate: false.
 */
export function checkAsSave(row) {
  if (row.isNewRecord) return row.validate();
  const changed = row.changed() || [];
  return row.validate({ skip: Object.keys(row.constructor.getAttributes()).filter((name) => !changed.includes(name)) });
}

/** Thrown inside a write's transaction when the rows it locked are not the rows its checks ran on. */
export class RowsChanged extends Error {}

/** A write whose rows changed between its checks and its transaction on every try. Nothing was written. */
export class WriteRaceError extends Error {
  constructor(subject) {
    super(`The ${subject} changed while this write was being checked. Send it again.`);
    this.name = 'WriteRaceError';
    this.status = 409;
  }

  get body() {
    return { code: 'write_conflict', message: this.message };
  }
}

const WRITE_TRIES = 3;

/**
 * Run a write that makes its checks before its transaction: `attempt(n)` checks,
 * then opens the transaction and throws RowsChanged when what it locked is not
 * what it checked. Tried again from the start, up to three times.
 */
export async function writeAfterChecks(subject, attempt) {
  for (let n = 1; ; n += 1) {
    try {
      return await attempt(n);
    }
    catch (err) {
      if (!(err instanceof RowsChanged)) throw err;
      if (n === WRITE_TRIES) throw new WriteRaceError(subject);
    }
  }
}
