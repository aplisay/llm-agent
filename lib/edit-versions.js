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

/** A write that sent a base version when the database has no versions yet. Nothing was written. */
export class VersionsNotReadyError extends Error {
  constructor() {
    super('This server cannot check versions until its database is upgraded. Send the write without baseVersion.');
    this.name = 'VersionsNotReadyError';
    this.status = 503;
  }

  get body() {
    return { code: 'versions_not_ready', message: this.message };
  }
}

/**
 * A write whose base version is not the current one: the agent or set changed
 * after the caller read it. Nothing was written. `changed` lists the members
 * whose version differs, when the write named members.
 */
export class VersionConflictError extends Error {
  constructor({ subject, baseVersion, currentVersion, changed }) {
    super(`The ${subject} changed after you read it. Read it again and retry.`);
    this.name = 'VersionConflictError';
    this.status = 409;
    Object.assign(this, { baseVersion, currentVersion, changed });
  }

  get body() {
    return {
      code: 'version_conflict',
      message: this.message,
      ...(this.baseVersion !== undefined && { baseVersion: this.baseVersion, currentVersion: this.currentVersion }),
      ...(this.changed && { changed: this.changed }),
    };
  }
}

/** Throws VersionsNotReadyError when a write sends a base before the upgrade. */
export function assertVersionsReady(...bases) {
  if (bases.some((base) => base !== undefined) && !versionsReady()) throw new VersionsNotReadyError();
}

/**
 * Throws VersionConflictError unless the members a write changes or removes
 * have the versions in `memberVersions` (label to version). A label missing
 * from it must not be a member yet.
 */
export function assertMemberVersions(existing, labels, memberVersions) {
  const byLabel = new Map(existing.map((agent) => [agent.label, agent]));
  const changed = [...new Set(labels)]
    .map((label) => ({ label, agent: byLabel.get(label), base: Object.hasOwn(memberVersions, label) ? memberVersions[label] : null }))
    .filter(({ agent, base }) => (agent?.version ?? null) !== (base ?? null))
    .map(({ label, agent, base }) => ({
      agentId: agent?.id ?? null, label, baseVersion: base ?? null, currentVersion: agent?.version ?? null,
    }));
  if (changed.length) throw new VersionConflictError({ subject: 'agent set', changed });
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

/** A base version sent where it is not read, or not a whole number. */
export class BaseVersionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BaseVersionError';
    this.status = 400;
  }

  get body() {
    return { message: this.message };
  }
}

// Plain digits only: "1.7", "01", "1e0" and " 1" are refused, not read as 1.
const QUERY_BASE = /^[1-9][0-9]{0,14}$/;

/** A delete's base version, from its query string. One sent in the body is refused, not ignored. */
export function deleteBase(req) {
  if (req.body && typeof req.body === 'object' && Object.hasOwn(req.body, 'baseVersion')) {
    throw new BaseVersionError('A delete takes baseVersion in the query string, not in the body.');
  }
  const raw = req.query?.baseVersion;
  if (raw === undefined) return undefined;
  if (Number.isSafeInteger(raw) && raw >= 1) return raw;
  if (typeof raw === 'string' && QUERY_BASE.test(raw)) return Number(raw);
  throw new BaseVersionError('baseVersion must be a whole number of 1 or more, in plain digits.');
}

/**
 * The line a write to a set, or to one of its members, logs when it sends no
 * base version: which set, which operation, and who wrote. An API key has no
 * id apart from its value, so the key itself is not named.
 */
export function logNoBase(logger, user, fields) {
  logger.info({ ...fields, userId: user?.id ?? null, organisationId: user?.organisationId ?? null },
    'agent set written with no baseVersion');
}
