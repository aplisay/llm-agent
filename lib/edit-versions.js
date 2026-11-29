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
