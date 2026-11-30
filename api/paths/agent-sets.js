import { Agent, AgentSet } from '../../lib/database.js';
import { scopeWhereForUser } from '../../lib/scope.js';
import { requirePermission } from '../../lib/auth/permissions.js';
import { internalErrorBody } from '../../lib/error-answers.js';
import {
  validateSetLabels,
  fixupLabelReferences,
  validateAgentTargets,
  validateDelegateToolCollisions,
  validateDelegateResultContracts,
  keyedCopiesShadowedByDelegate,
  findConversingReferrers,
  assertNotConversingTarget,
  assertNotDelegateWithResult,
  unusableDelegateResults,
  AGENT_TYPES,
  agentKind,
  findKindReferrers,
  assertKindChangeAllowed,
  AgentSetValidationError
} from '../../lib/agent-set-labels.js';
import { isDecisionModelName } from '../../lib/decision-limits.js';
import { mergeMemberFunctions, functionNames } from '../../lib/agent-set-functions.js';
import { assertAgentsNotWired, WiredListenerError } from '../../lib/deployment-guard.js';
import {
  agentSnapshot,
  agentChangedSince,
  raiseVersion,
  assertVersionsReady,
  assertMemberVersions,
  VersionConflictError,
  VersionsNotReadyError,
  membersSnapshot,
  sameSnapshot,
  checkAsSave,
  RowsChanged,
  WriteRaceError,
  writeAfterChecks
} from '../../lib/edit-versions.js';
import { presentAttributes } from '../../lib/schema-guards.js';

let log;

export default function (logger) {
  log = logger;
  return {
    POST: agentSetCreate,
    GET: agentSetList
  };
};

const MEMBER_FIELDS = ['name', 'description', 'modelName', 'prompt', 'promptMetadata', 'options', 'functions', 'mcpServers', 'keys', 'type'];

/** Default the agent type from the model name's handler prefix when not given explicitly. */
export function defaultType(def) {
  return def.type
    ?? (typeof def.modelName === 'string' && def.modelName.startsWith('text:') ? 'text' : 'interactive-audio');
}

/** Serialise a member agent for API responses (no keys, ever). */
export function renderMember(agent) {
  return { ...agent.dataValues, keys: undefined };
}

/** Fetch and serialise a full agent set with its members. */
export async function renderSet(setId, user, { transaction } = {}) {
  const set = await AgentSet.findOne({
    where: { id: setId, ...scopeWhereForUser(user) },
    include: [{ model: Agent, as: 'agents' }],
    order: [[{ model: Agent, as: 'agents' }, 'label', 'ASC']],
    transaction
  });
  if (!set) {
    return null;
  }
  return {
    id: set.id,
    name: set.name,
    description: set.description,
    version: set.version,
    createdAt: set.createdAt,
    updatedAt: set.updatedAt,
    agents: (set.agents || []).map(renderMember)
  };
}

/**
 * Create (or, for updateAgentSet, reconcile) the members of a set inside a
 * transaction: build/refresh rows, resolve label references against the new
 * membership, validate cross-references, then save.
 *
 * Member `functions` are merged, not blindly replaced: stored functions that
 * reference a write-only key entry (platform-wired tools) survive a document
 * that omits them, and are deleted only via the member's `removeFunctions`
 * list (see lib/agent-set-functions.js).
 *
 * Raises the version of each existing member whose stored definition changes.
 * `changed` is true when any member was added, removed or changed.
 *
 * With `dryRun` it writes nothing: it builds the members and runs the checks
 * save() would run. Writes do that before their transaction, then call it again
 * inside with `validate: false` (see writeSet).
 */
export async function reconcileMembers({ set, byLabel, existing = [], user, transaction, patch = false, removeLabels = [], dryRun = false, validate = true }) {
  const existingByLabel = new Map(existing.map((agent) => [agent.label, agent]));
  const removeSet = new Set(removeLabels);
  const snapshots = new Map(existing.map((agent) => [agent.id, agentSnapshot(agent)]));

  // Deletion.
  //  - replace mode (default): full-state reconcile — destroy any existing
  //    member whose label is no longer in the document.
  //  - patch mode: never delete by omission — only destroy members whose label
  //    was explicitly listed in `removeLabels`.
  const toRemove = existing.filter((agent) =>
    patch ? removeSet.has(agent.label) : !byLabel.has(agent.label));
  // Fail closed: a member still answering a number/registration must be
  // undeployed explicitly first — destroying it would cascade the listener
  // away and silently disconnect the endpoint. This also turns an
  // accidentally-truncated full-document update into a loud 409 instead of
  // a silent outage.
  await assertAgentsNotWired(toRemove, { transaction });
  for (const agent of dryRun ? [] : toRemove) {
    await agent.destroy({ transaction });
  }

  // Build new rows / pair up existing ones. Rows are built before fixup so
  // every member has a UUID for the label map. In replace mode `byLabel` is the
  // whole set; in patch mode it is only the subset being upserted.
  const members = [...byLabel.entries()].map(([label, def]) => ({
    label,
    def,
    agent: existingByLabel.get(label) || Agent.build({
      label,
      agentSetId: set.id,
      userId: user.id,
      organisationId: user.organisationId ?? null,
      type: defaultType(def)
    })
  }));

  // `label:` references and in-set target-type checks must resolve against the
  // WHOLE resulting set. In patch mode that includes existing members left
  // untouched, so seed the maps with them (minus any being removed) before
  // overlaying the members written this call. In replace mode the document IS
  // the whole set, so these seeds stay empty and behaviour is unchanged.
  const removedIds = new Set(toRemove.map((a) => a.id));
  const labelMap = new Map();
  const membersById = new Map();
  if (patch) {
    for (const agent of existing) {
      if (removedIds.has(agent.id)) continue;
      labelMap.set(agent.label, agent.id);
      membersById.set(agent.id, { type: agent.type || 'interactive-audio', modelName: agent.modelName });
    }
  }
  for (const { label, agent } of members) labelMap.set(label, agent.id);
  // modelName lets the target check refuse a decision-kind member as a delegate or summariser. The
  // type follows what the copy loop below saves: only an explicit `type` changes a stored member's.
  for (const { agent, def } of members) {
    membersById.set(agent.id, {
      type: def.type !== undefined ? defaultType(def) : (agent.type || 'interactive-audio'),
      modelName: def.modelName ?? agent.modelName,
    });
  }

  const lookupAgent = (agentId) => Agent.findOne({
    where: { id: agentId, ...scopeWhereForUser(user) },
    transaction
  });

  for (const { label, def, agent } of members) {
    // `functions` is merged, never blindly replaced: keyed (platform-wired)
    // functions on the stored row survive a document that omits them, and a
    // member's `removeFunctions` deletes stored functions by name — see
    // lib/agent-set-functions.js. Capture the stored value before the copy.
    const priorFunctions = agent.isNewRecord ? undefined : agent.functions;
    const mergedFunctions = mergeMemberFunctions(priorFunctions, def.functions, def.removeFunctions);
    for (const field of MEMBER_FIELDS) {
      if (def[field] !== undefined) {
        agent[field] = field === 'type' ? defaultType(def) : def[field];
      }
    }
    if (mergedFunctions !== undefined) {
      agent.functions = mergedFunctions;
    }
    if (agent.functions || agent.options?.bridgedTransferToAgent) {
      fixupLabelReferences(agent.functions || [], labelMap, label, agent.options);
      agent.functions && agent.changed('functions', true);
      agent.options?.bridgedTransferToAgent && agent.changed('options', true);
      await validateAgentTargets(agent.functions || [], { membersById, lookupAgent, owningLabel: label, options: agent.options });
    }
  }
  // A member that becomes a decision model may not be the delegate or the
  // summariser of an agent this document does not rewrite (docs/typesafe-jev.md).
  const writtenIds = new Set(members.map(({ agent }) => agent.id));
  for (const { label, agent } of members) {
    if (!isDecisionModelName(agent.modelName)) continue;
    const referrers = await findConversingReferrers(agent.id, { where: scopeWhereForUser(user), transaction, excludeAgentIds: writtenIds });
    assertNotConversingTarget({ label, referrers });
  }
  // A member may not change type while an agent this document does not rewrite, or a listener, needs the old one.
  const retyped = members
    .filter(({ agent }) => !agent.isNewRecord && AGENT_TYPES.includes(agent.type))
    .map(({ label, agent }) => ({ label, agent, from: agentKind({ type: snapshots.get(agent.id).type }) }))
    .filter(({ agent, from }) => agent.type !== from);
  if (retyped.length) {
    const referrers = await findKindReferrers(retyped.map(({ agent }) => agent.id), {
      where: scopeWhereForUser(user), transaction, excludeAgentIds: writtenIds, removedAgentIds: removedIds,
    });
    for (const { label, agent, from } of retyped) {
      assertKindChangeAllowed({ label, from, to: agent.type, referrers: referrers.get(agent.id) });
    }
  }
  // A GPT-Live member's `delegate` target inside the set must not declare a
  // function the voice member also declares (docs/gpt-live.md). Untouched
  // members of a patched set take part too: either side of the pair may be
  // the one left alone.
  const resulting = members.map(({ label, def, agent }) => ({
    label,
    id: agent.id,
    modelName: agent.modelName,
    functions: agent.functions,
    sentNames: def.functions === undefined ? undefined : new Set(functionNames(def.functions)),
  }));
  if (patch) {
    const written = new Set(members.map(({ agent }) => agent.id));
    for (const agent of existing) {
      if (removedIds.has(agent.id) || written.has(agent.id)) continue;
      resulting.push({ label: agent.label, id: agent.id, modelName: agent.modelName, functions: agent.functions });
    }
  }
  // Drop keyed copies the delegate shadows, so a document can move a keyed function to it. See PR #344.
  const shadowed = keyedCopiesShadowedByDelegate(resulting);
  for (const entry of resulting) {
    const names = shadowed.get(entry.id);
    if (names) {
      const { agent } = members.find((m) => m.agent.id === entry.id);
      agent.functions = mergeMemberFunctions(agent.functions, undefined, names);
      entry.functions = agent.functions;
    }
  }
  validateDelegateToolCollisions(resulting);
  // A hosted GPT-Live backend answers in plain text and cannot carry a `result`
  // builtin (docs/gpt-live.md): in-set pairs here, outside referrers below.
  validateDelegateResultContracts(resulting);
  const inSetIds = new Set(resulting.map(({ id }) => id));
  for (const { label, agent } of members) {
    if (!unusableDelegateResults(agent).length) continue;
    const referrers = await findConversingReferrers(agent.id, { where: scopeWhereForUser(user), transaction, excludeAgentIds: inSetIds });
    assertNotDelegateWithResult({ label, agent, referrers });
  }
  if (dryRun) {
    for (const { agent } of members) {
      await checkAsSave(agent);
    }
    return { members, changed: false };
  }
  let changed = toRemove.length > 0;
  for (const { agent } of members) {
    if (agent.isNewRecord) {
      changed = true;
    }
    else if (agentChangedSince(agent, snapshots.get(agent.id))) {
      raiseVersion(agent);
      changed = true;
    }
    await agent.save({ transaction, validate });
  }
  return { members, changed };
}

// The dry run builds members from the documents and may annotate them in place.
const copyDocuments = (byLabel) => new Map([...byLabel].map(([label, def]) => [label, structuredClone(def)]));

/**
 * Create a set and its members in one transaction. The members' checks run
 * first, outside it, against an unsaved set. Returns the set rendered inside
 * the transaction.
 */
export async function createSet({ user, name, description, byLabel }) {
  const fields = { name, description, userId: user.id, organisationId: user.organisationId ?? null };
  await reconcileMembers({ set: AgentSet.build(fields), byLabel: copyDocuments(byLabel), user, dryRun: true });
  return AgentSet.sequelize.transaction(async (transaction) => {
    const set = await AgentSet.create(fields, { transaction });
    await reconcileMembers({ set, byLabel, user, transaction, validate: false });
    return renderSet(set.id, user, { transaction });
  });
}

/**
 * Write a set's name, description and members in one transaction. The set row
 * is locked first, so writes to one set run one at a time. The set's version
 * goes up once if anything changed. Returns null when the set is not found,
 * else the set rendered inside the transaction and its version before the write.
 *
 * A write may name the versions it started from: `baseVersion` for the whole
 * set, or `memberVersions` (label to version) for the members it changes or
 * removes. A stale one throws VersionConflictError and nothing is written.
 */
export async function writeSet({ setId, user, name, description, byLabel, patch = false, removeLabels = [], baseVersion, memberVersions }) {
  assertVersionsReady(baseVersion, memberVersions);
  return writeAfterChecks('agent set', async () => {
    // The members' checks run here, before the transaction, on a plain read.
    const read = await AgentSet.findOne({ where: { id: setId, ...scopeWhereForUser(user) } });
    if (!read) {
      return null;
    }
    const readMembers = await Agent.findAll({ where: { agentSetId: read.id } });
    // A base that is stale now stays stale: refuse before the checks, then again under the lock.
    assertBases(read, readMembers, { byLabel, removeLabels, baseVersion, memberVersions });
    const checked = membersSnapshot(readMembers);
    await reconcileMembers({
      set: read, byLabel: copyDocuments(byLabel), existing: readMembers, user, patch, removeLabels, dryRun: true
    });
    return AgentSet.sequelize.transaction((transaction) => writeLockedSet({
      transaction, checked, setId, user, name, description, byLabel, patch, removeLabels, baseVersion, memberVersions
    }));
  });
}

function assertBases(set, members, { byLabel, removeLabels, baseVersion, memberVersions }) {
  if (baseVersion !== undefined && set.version !== baseVersion) {
    throw new VersionConflictError({ subject: 'agent set', baseVersion, currentVersion: set.version });
  }
  if (memberVersions) {
    assertMemberVersions(members, [...byLabel.keys(), ...removeLabels], memberVersions);
  }
}

async function writeLockedSet({
  transaction, checked, setId, user, name, description, byLabel, patch, removeLabels, baseVersion, memberVersions
}) {
  const set = await AgentSet.findOne({
    where: { id: setId, ...scopeWhereForUser(user) },
    transaction,
    lock: transaction.LOCK.NO_KEY_UPDATE
  });
  if (!set) {
    return null;
  }
  const versionBefore = set.version;
  const existing = await Agent.findAll({ where: { agentSetId: set.id }, transaction });
  assertBases(set, existing, { byLabel, removeLabels, baseVersion, memberVersions });
  if (!sameSnapshot(checked, membersSnapshot(existing))) {
    throw new RowsChanged();
  }
  set.set({
    ...(name !== undefined && { name }),
    ...(description !== undefined && { description })
  });
  const { changed } = await reconcileMembers({ set, byLabel, existing, user, transaction, patch, removeLabels, validate: false });
  if (changed || set.changed()) {
    raiseVersion(set);
  }
  await set.save({ transaction });
  return { set: await renderSet(set.id, user, { transaction }), versionBefore };
}

export function sendAgentSetError(req, res, err) {
  if (err instanceof VersionConflictError || err instanceof VersionsNotReadyError || err instanceof WriteRaceError) {
    return res.status(err.status).send(err.body);
  }
  if (err instanceof AgentSetValidationError) {
    return res.status(400).send({ message: err.message });
  }
  if (err instanceof WiredListenerError) {
    return res.status(err.status).send({ message: err.message });
  }
  if (err.name === 'SequelizeValidationError') {
    return res.status(400).send({ message: err.errors.map((e) => e.message).join('; ') });
  }
  req.log.error(err, 'agent set operation failed');
  return res.status(500).send({ message: err.message });
}

const agentSetCreate = async (req, res) => {
  if (!requirePermission(res, 'agentSet', 'create')) return;
  const { name, description, agents } = req.body;
  const user = res.locals.user;

  try {
    // An EMPTY set may be created (a placeholder a builder session then fills
    // in) — but only on create: PUT keeps requiring a non-empty document so a
    // truncated update can never silently wipe a team's members.
    const byLabel = Array.isArray(agents) && agents.length ? validateSetLabels(agents) : new Map();
    const set = await createSet({ user, name, description, byLabel });
    log.info({ setId: set.id, labels: [...byLabel.keys()] }, 'agent set created');
    res.send(set);
  }
  catch (err) {
    sendAgentSetError(req, res, err);
  }
};

agentSetCreate.apiDoc = {
  summary: 'Creates a set of agents from a single document.',
  description: `Creates a group of agents as a single unit. Each member carries a shortform \`label\`
                (unique within the set). Members may reference each other in \`transfer_agent\` and
                \`subagent\` builtin functions using \`{"source": "static", "from": "label:<label>"}\`;
                these references are fixed up to the real agent UUIDs on creation (the original label is
                retained as \`fromLabel\` so the document can be round-tripped through PUT).
                \`agents\` may be an empty array on create only — a placeholder set to be filled in by a
                later update; PUT always requires a non-empty document.`,
  operationId: 'createAgentSet',
  tags: ["Agent Sets"],
  requestBody: {
    content: {
      'application/json': {
        schema: {
          $ref: '#/components/schemas/AgentSetInput'
        }
      }
    }
  },
  responses: {
    200: {
      description: 'Created agent set, with member label references resolved to agent IDs.',
      content: {
        'application/json': {
          schema: {
            $ref: '#/components/schemas/AgentSet'
          }
        }
      }
    },
    default: {
      description: 'An error occurred',
      content: {
        'application/json': {
          schema: {
            $ref: '#/components/schemas/Error'
          }
        }
      }
    }
  }
};

const agentSetList = async (req, res) => {
  if (!requirePermission(res, 'agentSet', 'read')) return;
  try {
    const sets = await AgentSet.findAll({
      where: scopeWhereForUser(res.locals.user),
      include: [{
        model: Agent,
        as: 'agents',
        attributes: presentAttributes(Agent, ['id', 'label', 'name', 'modelName', 'type', 'version'])
      }],
      order: [['updatedAt', 'DESC']]
    });
    res.send({
      agentSets: sets.map((set) => ({
        id: set.id,
        name: set.name,
        description: set.description,
        version: set.version,
        createdAt: set.createdAt,
        updatedAt: set.updatedAt,
        agents: set.agents
      }))
    });
  }
  catch (err) {
    req.log.error(err, 'listing agent sets');
    res.status(500).send(internalErrorBody());
  }
};

agentSetList.apiDoc = {
  summary: 'Returns a list of this user\'s agent sets.',
  description: 'Summary index: each set lists member agents by id, label, name, modelName, type and version. Use GET /agent-sets/{agentSetId} for full member definitions.',
  operationId: 'listAgentSets',
  tags: ["Agent Sets"],
  responses: {
    200: {
      description: 'Agent set summaries.',
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: {
              agentSets: {
                type: 'array',
                items: {
                  $ref: '#/components/schemas/AgentSetListItem'
                }
              }
            }
          }
        }
      }
    },
    default: {
      description: 'An error occurred',
      content: {
        'application/json': {
          schema: {
            $ref: '#/components/schemas/Error'
          }
        }
      }
    }
  }
};
