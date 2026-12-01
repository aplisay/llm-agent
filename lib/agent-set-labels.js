/**
 * Helpers for agent-set label fixup and agent-target validation.
 *
 * Within an /agent-sets document, member agents reference each other in
 * `transfer_agent` / `subagent` / `delegate` builtin functions using shortform labels:
 *
 *   { "agent": { "source": "static", "from": "label:sales" } }
 *
 * On create/update the API resolves those to real agent UUIDs before the
 * agents are saved (model validation requires a UUID). The original label is
 * preserved alongside the resolved id as `fromLabel`, so a set document can be
 * round-tripped: GET returns resolved UUIDs plus their labels, and PUT
 * re-resolves every labelled reference against the (possibly changed) set.
 */

import { isKeyedFunction } from './agent-set-functions.js';
import { isDecisionModelName } from './decision-limits.js';
import { listenerEndpoint } from './listener-endpoint.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LABEL_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const DTMF_KEY_REGEX = /^[0-9*#]{1,8}$/;

const AGENT_TARGET_PLATFORMS = ['transfer_agent', 'subagent', 'delegate'];
/** Platforms whose `agent` target must be a headless `text` agent. */
const TEXT_TARGET_PLATFORMS = new Set(['subagent', 'delegate']);

export class AgentSetValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AgentSetValidationError';
    this.status = 400;
  }
}

export { UUID_REGEX, LABEL_REGEX, DTMF_KEY_REGEX, AGENT_TARGET_PLATFORMS };

/**
 * Iterate every `agent` target parameter in an agent's functions.
 * Functions are stored either as an array or as an object keyed by function
 * name; both shapes are accepted everywhere in the platform.
 * Yields the property object so callers can mutate `from` in place.
 */
function* agentTargetParams(functions) {
  const list = Array.isArray(functions) ? functions : Object.values(functions || {});
  for (const func of list) {
    if (func?.implementation === 'builtin' && AGENT_TARGET_PLATFORMS.includes(func.platform)) {
      const param = func.input_schema?.properties?.agent;
      if (param) {
        yield { func, param };
      }
    }
  }
}

/**
 * Iterate the entries of an agent's `options.bridgedTransferToAgent` map
 * (DTMF key → agent reference), normalising each value to its object form
 * `{ agent, includeHistory?, fromLabel? }` in place so callers can mutate the
 * `agent` reference. Shorthand string values are rewritten to objects on the
 * first pass; shape errors are left for model validation to report.
 */
function* bridgedTransferEntries(options) {
  const map = options?.bridgedTransferToAgent;
  if (!map || typeof map !== 'object' || Array.isArray(map)) {
    return;
  }
  for (const [key, value] of Object.entries(map)) {
    if (typeof value === 'string') {
      map[key] = { agent: value };
    }
    const entry = map[key];
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      yield { key, entry };
    }
  }
}

/**
 * Resolve `label:` references (and stale `fromLabel` annotations) in an
 * agent's functions — and in `options.bridgedTransferToAgent` values —
 * against a label → agentId map, mutating the definitions in place.
 *
 * @param {Array} functions agent functions array (mutated)
 * @param {Map<string,string>} labelMap label → agent UUID
 * @param {string} owningLabel label of the agent owning these functions (for error messages)
 * @param {object} [options] agent options object (mutated); only
 *   `options.bridgedTransferToAgent` values are touched
 * @throws {AgentSetValidationError} on a reference to a label not in the set
 */
export function fixupLabelReferences(functions, labelMap, owningLabel = '?', options = undefined) {
  for (const { func, param } of agentTargetParams(functions)) {
    if (param.source !== 'static') {
      continue;
    }
    let label;
    const fromValue = `${param.from ?? ''}`;
    if (fromValue.startsWith('label:')) {
      label = fromValue.slice('label:'.length);
    } else if (param.fromLabel) {
      // Round-tripped document: re-resolve the original label
      label = `${param.fromLabel}`;
    } else {
      continue;
    }
    if (!labelMap.has(label)) {
      throw new AgentSetValidationError(
        `Agent "${owningLabel}": function ${func.name} references label "${label}" which is not a member of this agent set`);
    }
    param.from = labelMap.get(label);
    param.fromLabel = label;
  }
  for (const { key, entry } of bridgedTransferEntries(options)) {
    let label;
    const agentValue = `${entry.agent ?? ''}`;
    if (agentValue.startsWith('label:')) {
      label = agentValue.slice('label:'.length);
    } else if (entry.fromLabel) {
      label = `${entry.fromLabel}`;
    }
    if (label !== undefined) {
      if (!labelMap.has(label)) {
        throw new AgentSetValidationError(
          `Agent "${owningLabel}": options.bridgedTransferToAgent["${key}"] references label "${label}" which is not a member of this agent set`);
      }
      entry.agent = labelMap.get(label);
      entry.fromLabel = label;
    }
    // The optional per-entry summariser (pre-fired text agent) resolves the
    // same way, annotated with summaryFromLabel for round-tripping.
    let summaryLabel;
    const summaryValue = `${entry.summaryAgent ?? ''}`;
    if (summaryValue.startsWith('label:')) {
      summaryLabel = summaryValue.slice('label:'.length);
    } else if (entry.summaryFromLabel) {
      summaryLabel = `${entry.summaryFromLabel}`;
    }
    if (summaryLabel !== undefined) {
      if (!labelMap.has(summaryLabel)) {
        throw new AgentSetValidationError(
          `Agent "${owningLabel}": options.bridgedTransferToAgent["${key}"].summaryAgent references label "${summaryLabel}" which is not a member of this agent set`);
      }
      entry.summaryAgent = labelMap.get(summaryLabel);
      entry.summaryFromLabel = summaryLabel;
    }
  }
}

/**
 * Validate every static-UUID agent target in a functions array:
 *  - targets inside `members` (label → member def) are checked for the right
 *    agent type without a database round trip;
 *  - any other UUID is resolved via the supplied `lookupAgent(id)` callback
 *    (scoped to the caller) and checked for existence and type.
 *
 * Expected target types: `transfer_agent` → 'interactive-audio',
 * `subagent` and `delegate` → 'text'.
 *
 * @param {Array} functions agent functions array
 * @param {object} opts
 * @param {Map<string,object>} [opts.membersById] agentId → member agent (in-set targets)
 * @param {Function} [opts.lookupAgent] async (agentId) => agent row or null
 * @param {string} [opts.owningLabel] for error messages
 * @param {object} [opts.options] agent options; `options.bridgedTransferToAgent`
 *   values are validated as interactive-audio agent targets
 */
export async function validateAgentTargets(functions, { membersById = new Map(), lookupAgent, owningLabel = '?', options = undefined } = {}) {
  const resolveTarget = async (targetId, expectedType, context, { converses = false, delegate = false } = {}) => {
    let target = membersById.get(targetId);
    if (!target && lookupAgent) {
      target = await lookupAgent(targetId);
    }
    if (!target) {
      throw new AgentSetValidationError(
        `Agent "${owningLabel}": ${context} references agent ${targetId} which does not exist or is not accessible`);
    }
    const targetType = target.type || 'interactive-audio';
    if (targetType !== expectedType) {
      throw new AgentSetValidationError(
        `Agent "${owningLabel}": ${context} must target a ${expectedType} agent, but ${targetId} is type ${targetType}`);
    }
    // A decision model answers a fixed question set and has no chat, so it can
    // neither hold a GPT-Live conversation nor write a hand-back summary. It is
    // a valid `subagent` target only (docs/typesafe-jev.md).
    if (converses && isDecisionModelName(target.modelName)) {
      throw new AgentSetValidationError(
        `Agent "${owningLabel}": ${context} cannot target a decision model agent (${targetId} runs ${target.modelName}); `
        + 'decision models answer a result schema only and are valid as subagent targets');
    }
    // In-set targets carry no functions here; validateDelegateResultContracts covers them.
    if (delegate) {
      assertDelegateAnswersInText(target, { targetLabel: target.name || targetId, via: `"${owningLabel}" (${context})` });
    }
  };
  for (const { func, param } of agentTargetParams(functions)) {
    if (param.source !== 'static') {
      continue;
    }
    const targetId = `${param.from ?? ''}`;
    if (!UUID_REGEX.test(targetId)) {
      // Shape errors are reported by model validation; nothing to resolve here
      continue;
    }
    const expectedType = TEXT_TARGET_PLATFORMS.has(func.platform) ? 'text' : 'interactive-audio';
    const delegate = func.platform === 'delegate';
    await resolveTarget(targetId, expectedType, `function ${func.name} (${func.platform})`, { converses: delegate, delegate });
  }
  for (const { key, entry } of bridgedTransferEntries(options)) {
    const targetId = `${entry.agent ?? ''}`;
    if (UUID_REGEX.test(targetId)) {
      // A caller handed off by DTMF always lands on a voice agent
      await resolveTarget(targetId, 'interactive-audio', `options.bridgedTransferToAgent["${key}"]`);
    }
    const summaryId = `${entry.summaryAgent ?? ''}`;
    if (UUID_REGEX.test(summaryId)) {
      // The pre-fired summariser is a headless text agent
      await resolveTarget(summaryId, 'text', `options.bridgedTransferToAgent["${key}"].summaryAgent`, { converses: true });
    }
  }
}

/**
 * The agents and listeners whose `delegate` function or hand-back
 * `summaryAgent` targets `targetId`: the references that a decision model
 * (docs/typesafe-jev.md) cannot serve. Pure; the rows come from the caller.
 *
 * @param {string} targetId
 * @param {{ agents?: Array<{ id, name?, label?, functions?, options? }>, instances?: Array<{ id, agentId, bridgedTransferToAgent? }> }} rows
 * @returns {Array<{ agentId?: string, instanceId?: string, name?: string, context: string }>}
 */
export function conversingReferrers(targetId, { agents = [], instances = [] } = {}) {
  const found = [];
  for (const agent of agents) {
    if (!agent || agent.id === targetId) continue;
    const name = agent.name || agent.label || agent.id;
    for (const { func, param } of agentTargetParams(agent.functions)) {
      if (func.platform === 'delegate' && param.source === 'static' && `${param.from ?? ''}` === targetId) {
        found.push({ agentId: agent.id, name, kind: 'delegate', context: `function ${func.name} (delegate)` });
      }
    }
    for (const { key, entry } of bridgedTransferEntries(agent.options)) {
      if (`${entry.summaryAgent ?? ''}` === targetId) {
        found.push({ agentId: agent.id, name, kind: 'summaryAgent', context: `options.bridgedTransferToAgent["${key}"].summaryAgent` });
      }
    }
  }
  for (const instance of instances) {
    if (!instance) continue;
    for (const { key, entry } of bridgedTransferEntries({ bridgedTransferToAgent: instance.bridgedTransferToAgent })) {
      if (`${entry.summaryAgent ?? ''}` === targetId) {
        found.push({ instanceId: instance.id, agentId: instance.agentId, name: `listener ${instance.id}`, kind: 'summaryAgent', context: `bridgedTransferToAgent["${key}"].summaryAgent` });
      }
    }
  }
  return found;
}

/**
 * Load the rows `conversingReferrers` needs: every agent in `where` (the
 * caller's tenancy scope) except `excludeAgentIds`, and those agents'
 * listeners. Imports the database lazily so this module stays pure to load.
 */
export async function findConversingReferrers(targetId, { where, transaction, excludeAgentIds = new Set() } = {}) {
  const { Agent, Instance } = await import('./database.js');
  const agents = (await Agent.findAll({ where, attributes: ['id', 'name', 'label', 'functions', 'options'], transaction }))
    .filter((agent) => !excludeAgentIds.has(agent.id));
  const instances = agents.length
    ? await Instance.findAll({ where: { agentId: agents.map((a) => a.id) }, attributes: ['id', 'agentId', 'bridgedTransferToAgent'], transaction })
    : [];
  return conversingReferrers(targetId, { agents, instances });
}

/**
 * Refuse a change that makes a decision model the target of a `delegate` or
 * a `summaryAgent`. The forward check (validateAgentTargets) covers a new
 * reference; this covers the target changing under an existing one.
 *
 * @throws {AgentSetValidationError}
 */
export function assertNotConversingTarget({ label, referrers }) {
  if (!referrers?.length) return;
  const [first] = referrers;
  throw new AgentSetValidationError(
    `Agent "${label}" cannot run a decision model while ${first.name} targets it with ${first.context}: `
    + 'a decision model has no conversation to delegate and writes no summary, so change that reference first');
}

export const AGENT_TYPES = ['interactive-audio', 'text'];

/** An agent's type as the target checks read it. */
export function agentKind(agent) {
  return agent?.type || 'interactive-audio';
}

/**
 * Every reference to `targetId` and the type of target it needs, the same
 * references validateAgentTargets checks from the other side. A listener of the
 * target itself needs an interactive-audio agent: a text agent cannot listen.
 * Pure; the rows come from the caller.
 *
 * @param {string} targetId
 * @param {{ agents?: Array<{ id, name?, label?, functions?, options? }>,
 *   instances?: Array<{ id, agentId, agentName?, endpoint?, createdAt?, bridgedTransferToAgent? }> }} rows
 *   `agentName` is the listener's agent's name or label, `endpoint` comes from listenerEndpoint
 * @returns {Array<{ agentId: string, agentName?: string, instanceId?: string, endpoint?: string, createdAt?: Date,
 *   needs: string, context: string }>}
 */
export function kindReferrers(targetId, { agents = [], instances = [] } = {}) {
  const found = [];
  const handBack = (map, context, add) => {
    for (const { key, entry } of bridgedTransferEntries({ bridgedTransferToAgent: map })) {
      if (`${entry.agent ?? ''}` === targetId) add('interactive-audio', `${context}["${key}"]`);
      if (`${entry.summaryAgent ?? ''}` === targetId) add('text', `${context}["${key}"].summaryAgent`);
    }
  };
  for (const agent of agents) {
    if (!agent || agent.id === targetId) continue;
    const add = (needs, context) => found.push({ agentId: agent.id, agentName: agent.name || agent.label || null, needs, context });
    for (const { func, param } of agentTargetParams(agent.functions)) {
      if (param.source === 'static' && `${param.from ?? ''}` === targetId) {
        add(TEXT_TARGET_PLATFORMS.has(func.platform) ? 'text' : 'interactive-audio', `function ${func.name} (${func.platform})`);
      }
    }
    handBack(agent.options?.bridgedTransferToAgent, 'options.bridgedTransferToAgent', add);
  }
  for (const instance of instances) {
    if (!instance) continue;
    const add = (needs, context) => found.push({
      instanceId: instance.id, agentId: instance.agentId, agentName: instance.agentName ?? null,
      endpoint: instance.endpoint ?? null, createdAt: instance.createdAt, needs, context,
    });
    if (instance.agentId === targetId) add('interactive-audio', 'listens on this agent');
    handBack(instance.bridgedTransferToAgent, 'bridgedTransferToAgent', add);
  }
  return found;
}

/**
 * Load the rows kindReferrers needs and run it for each of `targetIds`: the
 * agents in `where` (the caller's tenancy scope), so a referrer the caller
 * cannot read is never found or named, and those agents' listeners. Agents in
 * `excludeAgentIds` are left out as referrers (a set write checks the members it
 * writes forwards); agents in `removedAgentIds` are left out with their listeners.
 *
 * @returns {Promise<Map<string, Array>>} target id to its referrers
 */
export async function findKindReferrers(targetIds, { where, transaction, excludeAgentIds = new Set(), removedAgentIds = new Set() } = {}) {
  const { Agent, Instance, PhoneNumber, PhoneRegistration } = await import('./database.js');
  const agents = (await Agent.findAll({ where, attributes: ['id', 'name', 'label', 'functions', 'options'], order: [['id', 'ASC']], transaction }))
    .filter((agent) => !removedAgentIds.has(agent.id));
  const names = new Map(agents.map((agent) => [agent.id, agent.name || agent.label || null]));
  // The number and registration are only those bound to these listeners, so the scope stays the caller's.
  const instances = (agents.length
    ? await Instance.findAll({
      where: { agentId: [...names.keys()] },
      attributes: ['id', 'agentId', 'bridgedTransferToAgent', 'createdAt'],
      include: [
        { model: PhoneNumber, as: 'number', attributes: ['number'] },
        { model: PhoneRegistration, as: 'registration', attributes: ['id', 'name'] },
      ],
      order: [['id', 'ASC']],
      transaction,
    })
    : []).map((instance) => ({
    id: instance.id, agentId: instance.agentId, agentName: names.get(instance.agentId),
    endpoint: listenerEndpoint(instance, { withoutIds: true }), createdAt: instance.createdAt,
    bridgedTransferToAgent: instance.bridgedTransferToAgent,
  }));
  const referring = agents.filter((agent) => !excludeAgentIds.has(agent.id));
  return new Map(targetIds.map((id) => [id, kindReferrers(id, { agents: referring, instances })]));
}

/** `2026-12-01 10:15 UTC`. */
function utcMinute(date) {
  const at = new Date(date);
  return Number.isNaN(at.getTime()) ? 'at an unknown time' : `${at.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/**
 * Refuse a change of an agent's type while something refers to it in a way
 * that needs the type it had. The forward check (validateAgentTargets) covers a
 * new reference; this covers the target changing under an existing one.
 *
 * @param {{ label?: string|null, agentId?: string, from: string, to: string, referrers?: Array }} args
 *   `referrers` from findKindReferrers. With no `label`, the agent `agentId` is called "this agent" throughout.
 * @throws {AgentSetValidationError} naming every referrer that needs another type
 */
export function assertKindChangeAllowed({ label, agentId, from, to, referrers }) {
  if (from === to) return;
  const blocking = (referrers || []).filter((r) => r.needs !== to);
  if (!blocking.length) return;
  const named = blocking.map((r) => {
    const self = !label && r.agentId === agentId;
    const agent = self ? 'this agent' : r.agentName ? `agent "${r.agentName}"` : 'an agent with no name';
    if (!r.instanceId) return `${agent} (${r.context})`;
    if (r.endpoint) return `the listener on ${agent} that answers ${r.endpoint} (${r.context})`;
    // The row does not record how the listener was made, and a released number leaves its listener with no number.
    return `a browser listener, or a listener whose number was released, on ${agent}, made ${utcMinute(r.createdAt)} (${r.context})`;
  });
  throw new AgentSetValidationError(
    `${label ? `Agent "${label}"` : 'This agent'} cannot change type from ${from} to ${to} while these need it to be type ${from}: `
    + `${named.join('; ')}. Change or remove those references first`);
}

/**
 * Validate the `agents` array of an agent-set document: labels present,
 * well-formed, and unique.
 *
 * @param {Array} agents agent-set member definitions
 * @returns {Map<string, object>} label → member definition
 */
export function validateSetLabels(agents) {
  if (!Array.isArray(agents) || !agents.length) {
    throw new AgentSetValidationError('An agent set must contain a non-empty "agents" array');
  }
  const byLabel = new Map();
  for (const member of agents) {
    const label = member?.label;
    if (!label || typeof label !== 'string' || !LABEL_REGEX.test(label)) {
      throw new AgentSetValidationError(
        `Every agent in a set needs a "label" matching ${LABEL_REGEX} (got ${JSON.stringify(label)})`);
    }
    if (byLabel.has(label)) {
      throw new AgentSetValidationError(`Duplicate agent label "${label}" in agent set`);
    }
    byLabel.set(label, member);
  }
  return byLabel;
}

/**
 * Function names both a GPT-Live voice agent and its delegate declare.
 *
 * At call start the worker gives the backend the union of the delegate's tools
 * and the voice agent's own functions and builtins (docs/gpt-live.md); a name
 * declared on both sides resolves in the delegate's favour and the voice
 * agent's copy is never callable. The `delegate` declaration itself is not a
 * tool and is ignored. Functions are stored as an array or as an object keyed
 * by name; both shapes are accepted.
 *
 * @param {Array|object} voiceFunctions the voice agent's functions
 * @param {Array|object} delegateFunctions the delegate text agent's functions
 * @returns {string[]} colliding names, in the voice agent's declaration order
 */
export function delegateToolCollisions(voiceFunctions, delegateFunctions) {
  const names = (functions) => {
    const list = Array.isArray(functions) ? functions : Object.values(functions || {});
    return list
      .filter((f) => f && typeof f.name === 'string' && !(f.implementation === 'builtin' && f.platform === 'delegate'))
      .map((f) => f.name);
  };
  const delegateNames = new Set(names(delegateFunctions));
  return [...new Set(names(voiceFunctions).filter((name) => delegateNames.has(name)))];
}

/**
 * True when a delegate on this model runs as OpenAI-hosted (responses)
 * delegation. Mirrors `delegation_mode` in agents/pipecat/pipecat_aplisay/gpt_live.py
 * and `delegationMode` in agents/livekit/lib/gpt-live.ts.
 */
export function runsHostedDelegation(modelName) {
  const name = `${modelName ?? ''}`.trim();
  const colon = name.indexOf(':');
  return (colon >= 0 ? name.slice(colon + 1) : name).toLowerCase().startsWith('openai/');
}

/**
 * Names of the `result` builtins an agent could not use as a hosted GPT-Live
 * backend. There the backend's plain reply is the answer and the worker has no
 * `result` handler, so each call fails and the answer is lost. Client
 * delegation goes through the subagent endpoint, where `result` does work.
 */
export function unusableDelegateResults(agent) {
  if (!runsHostedDelegation(agent?.modelName)) return [];
  const list = Array.isArray(agent.functions) ? agent.functions : Object.values(agent.functions || {});
  return list
    .filter((f) => f?.implementation === 'builtin' && f.platform === 'result' && typeof f.name === 'string')
    .map((f) => f.name);
}

/**
 * @param {{ modelName?: string, functions?: Array|object }} target the delegate target
 * @param {{ targetLabel: string, via: string }} names for the message: the target, and what delegates to it
 * @throws {AgentSetValidationError} when the target carries a `result` builtin it cannot use
 */
export function assertDelegateAnswersInText(target, { targetLabel, via }) {
  const names = unusableDelegateResults(target);
  if (!names.length) return;
  throw new AgentSetValidationError(
    `Agent "${targetLabel}" is the GPT-Live backend of ${via} and runs ${target.modelName}, so it answers in plain text: `
    + `remove its result function ${names.map((n) => `"${n}"`).join(', ')} (list it in removeFunctions). `
    + 'OpenAI-hosted delegation never runs a result function, so every answer sent through one is lost');
}

/** Members whose static `delegate` target is in the set; the worker resolves outside targets at call start. */
function* inSetDelegatePairs(members) {
  const byId = new Map((members || []).map((m) => [m.id, m]));
  for (const member of members || []) {
    for (const { func, param } of agentTargetParams(member.functions)) {
      if (func.platform !== 'delegate' || param.source !== 'static') {
        continue;
      }
      const target = byId.get(`${param.from ?? ''}`);
      if (target && target !== member) {
        yield { member, func, target };
      }
    }
  }
}

function declaresKeyedFunction(functions, name) {
  const list = Array.isArray(functions) ? functions : Object.values(functions || {});
  return list.some((f) => f?.name === name && isKeyedFunction(f));
}

/**
 * Keyed copies a save kept on a member only by omission that its in-set delegate also declares. The worker never calls
 * them, and keeping them would stop a document moving a keyed function to the delegate. See PR #344.
 *
 * @param {Array<{ id: string, functions?: Array|object, sentNames?: Set<string> }>} members every member of the
 *   resulting set, delegate targets fixed up to UUIDs; `sentNames` is absent when the document sent no `functions`
 * @returns {Map<string, string[]>} member id to the names of functions to drop
 */
export function keyedCopiesShadowedByDelegate(members) {
  const shadowed = new Map();
  for (const { member, target } of inSetDelegatePairs(members)) {
    if (!member.sentNames) {
      continue;
    }
    const names = delegateToolCollisions(member.functions, target.functions)
      .filter((name) => !member.sentNames.has(name) && declaresKeyedFunction(member.functions, name));
    if (names.length) {
      shadowed.set(member.id, names);
    }
  }
  return shadowed;
}

/**
 * Reject an agent-set document in which a member's `delegate` function points
 * at another member and the two declare a function of the same name: inside a
 * set both definitions are known at save time, so the clash can be reported
 * here rather than logged at call start. Targets outside the set are not
 * checked (the worker resolves them at call start).
 *
 * @param {Array<{ label: string, id: string, functions?: Array|object }>} members
 *   every member of the resulting set, with `delegate` targets already fixed up
 *   to UUIDs
 * @throws {AgentSetValidationError}
 */
export function validateDelegateToolCollisions(members) {
  for (const { member, func, target } of inSetDelegatePairs(members)) {
    const clashes = delegateToolCollisions(member.functions, target.functions);
    if (clashes.length) {
      // Renaming a keyed function detaches it from the caller that wired it, which updates it in place by name.
      const keyed = clashes.some((name) =>
        declaresKeyedFunction(member.functions, name) || declaresKeyedFunction(target.functions, name));
      throw new AgentSetValidationError(
        `Agent "${member.label}": function ${func.name} delegates to "${target.label}", `
        + `but both agents declare a function named ${clashes.map((n) => `"${n}"`).join(', ')}; `
        + (keyed
          ? 'remove one copy of each so the backend tool set has no duplicate names '
            + '(a function that references a key is removed only by listing its name in that member\'s removeFunctions)'
          : 'rename one so the backend tool set has no duplicate names'));
    }
  }
}

/**
 * Reject an agent-set document in which a member delegates to another member
 * that runs OpenAI-hosted delegation and declares a `result` builtin
 * (docs/gpt-live.md, "Delegation modes"). Untouched members of a patched set
 * take part, so adding the function to either side is caught.
 *
 * @param {Array<{ label: string, id: string, modelName?: string, functions?: Array|object }>} members
 *   every member of the resulting set, with `delegate` targets already fixed up to UUIDs
 * @throws {AgentSetValidationError}
 */
export function validateDelegateResultContracts(members) {
  for (const { member, func, target } of inSetDelegatePairs(members)) {
    assertDelegateAnswersInText(target, { targetLabel: target.label, via: `"${member.label}" (function ${func.name})` });
  }
}

/**
 * Refuse a change that leaves an agent carrying a `result` builtin it could
 * not use while something delegates to it: the target side of the check,
 * for referrers the save does not rewrite.
 *
 * @param {{ label: string, agent: { modelName?: string, functions?: Array|object }, referrers?: Array }} args
 *   `referrers` from findConversingReferrers
 * @throws {AgentSetValidationError}
 */
export function assertNotDelegateWithResult({ label, agent, referrers }) {
  const delegating = (referrers || []).find((r) => r.kind === 'delegate');
  if (!delegating) return;
  assertDelegateAnswersInText(agent, { targetLabel: label, via: `${delegating.name} (${delegating.context})` });
}
