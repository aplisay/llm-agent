import { Agent, AgentSet, Instance, PhoneNumber } from '../../../lib/database.js';
import { scopeWhereForUser } from '../../../lib/scope.js';
import {
  validateAgentTargets,
  findConversingReferrers,
  assertNotConversingTarget,
  assertNotDelegateWithResult,
  AGENT_TYPES,
  agentKind,
  findKindReferrers,
  assertKindChangeAllowed,
  unusableDelegateResults,
  AgentSetValidationError,
} from '../../../lib/agent-set-labels.js';
import { isDecisionModelName } from '../../../lib/decision-limits.js';
import { assertAgentsNotWired, WiredListenerError } from '../../../lib/deployment-guard.js';
import { errorBody } from '../../../lib/error-answers.js';
import { isBuiltinAgentId, renderBuiltinAgent } from '../../../lib/builtin-agents.js';
import { isModelAllowed } from '../../../lib/auth/model-access.js';
import { requirePermission } from '../../../lib/auth/permissions.js';
import {
  agentSnapshot,
  checkedSnapshot,
  agentChangedSince,
  raiseVersion,
  assertVersionsReady,
  VersionConflictError,
  VersionsNotReadyError,
  checkAsSave,
  RowsChanged,
  WriteRaceError,
  writeAfterChecks,
  deleteBase,
  logNoBase,
  BaseVersionError,
} from '../../../lib/edit-versions.js';

let log;

export default function (logger) {
  log = logger;
  return {
    GET: agentGet,
    PUT: agentUpdate,
    DELETE: agentDelete,
  };
};


// The fields of a listener's number that GET /phone-endpoints also gives.
// Named here because an included row is not sent through its own toJSON.
const LISTENER_NUMBER_FIELDS = ['number', 'handler', 'outbound', 'aplisayId', 'provisioned', 'callReceived', 'createdAt', 'instanceId'];

function agentWhere(req, res) {
  const { agentId } = req.params;
  return { id: agentId, ...scopeWhereForUser(res.locals.user) };
}

/**
 * Read an agent for a write inside `transaction`, given the set an earlier read
 * found it in. A member's set row is locked before the member is read, as every
 * write to a set does, so writes to one set run one at a time. A set-less
 * agent's own row is locked. FOR NO KEY UPDATE, so a new row that refers to the
 * agent, such as a call, is not held up. The caller tries again when the agent
 * is no longer in `agentSetId`.
 */
async function readForWrite(where, agentSetId, transaction) {
  const set = agentSetId
    ? await AgentSet.findOne({ where: { id: agentSetId }, transaction, lock: transaction.LOCK.NO_KEY_UPDATE })
    : null;
  const agent = await Agent.findOne({ where, transaction, ...(!agentSetId && { lock: transaction.LOCK.NO_KEY_UPDATE }) });
  return { agent, set };
}

function assertBase(agent, baseVersion) {
  if (baseVersion !== undefined && agent.version !== baseVersion) {
    throw new VersionConflictError({
      subject: 'agent', baseVersion, currentVersion: agent.version, changed: [{ agentId: agent.id, label: agent.label ?? null }],
    });
  }
}

const versionResponses = (verb) => {
  const deleting = verb === 'deleted';
  const raced = deleting ? 'the agent' : 'the agent\'s model, type, options, functions, prompt metadata, MCP servers or set';
  return {
    409: {
      description: `\`version_conflict\`: \`baseVersion\` is not the agent's current version, so nothing was ${verb}.${deleting
        ? ' Otherwise the agent still has a phone number or SIP registration listening on it: undeploy first.' : ''}
        Or \`write_conflict\`: ${raced} changed while this write was being checked, on each of three tries.
        Nothing was ${verb}. Send it again.`,
      content: { 'application/json': { schema: { $ref: '#/components/schemas/VersionConflict' } } }
    },
    503: {
      description: '`versions_not_ready`: `baseVersion` was given, and the database lacks the upgrade that adds versions.',
      content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } }
    }
  };
};

const agentGet = async (req, res) => {
  let { agentId } = req.params;
  if (isBuiltinAgentId(agentId)) {
    // R1/F7 — built-ins are gated by their `builtin:<id>` access prefix.
    if (!isModelAllowed(agentId, res.locals.user?._allowedModels)) {
      return res.status(404).send({ error: `Agent with ID ${agentId} not found` });
    }
    const builtin = renderBuiltinAgent(agentId, res.locals.user);
    return builtin
      ? res.send(builtin)
      : res.status(404).send({ error: `Agent with ID ${agentId} not found` });
  }
  try {
    let agent = await Agent.findOne({
      where: agentWhere(req, res),
      include: [
        {
          model: Instance,
          as: 'listeners',
          include: [
            {
              model: PhoneNumber,
              as: 'number',
              attributes: LISTENER_NUMBER_FIELDS,
            },
          ]
        }
      ]
    });
    if (!agent) {
      return res.status(404).send({ error: `Agent with ID ${agentId} not found` });
    }
    // R1 — reading is restricted to models in the principal's effective allow-list.
    if (!isModelAllowed(agent.modelName, res.locals.user?._allowedModels)) {
      return res.status(403).send({ message: 'model_not_permitted', detail: `Model ${agent.modelName} is not permitted for your account.` });
    }
    req.log.info({ id: agent.id, listeners: agent.listeners.map((listener) => listener.id) }, 'Agent fetched');
    res.send({ ...agent.dataValues, keys: undefined });
  }
  catch (err) {
    req.log.error(err);
    res.status(404).send(errorBody(err, `Agent with ID ${agentId} not found`));
  }
};

agentGet.apiDoc = {
  summary: 'Returns an existing agent',
  operationId: 'getAgent',
  tags: ["Agent"],
  parameters: [
    {
      description: "ID of the agent to fetch",
      in: 'path',
      name: 'agentId',
      required: true,
      schema: {
        type: 'string'
      }
    }
  ],
  responses: {
    200: {
      description: `Agent Definition.Note that \`keys\` are never returned, even if set. 
                    For security reasons these are write only.
                    Also returns an array of listeners that are active for this agent`,

      content: {
        'application/json': {
          schema: {
            type: 'object',
            description: 'Agent information',
            properties: {
              version: {
                $ref: '#/components/schemas/EditVersion'
              },
              id: {
                description: "Agent unique ID",
                type: "string",
                format: "uuid",
                example: "32555d87-948e-48f2-a53d-fc5f261daa79"
              },
              modelName: {
                $ref: '#/components/schemas/ModelName'
              },
              prompt: {
                $ref: '#/components/schemas/Prompt'
              },
              promptMetadata: {
                $ref: '#/components/schemas/PromptMetadata'
              },
              options: {
                $ref: '#/components/schemas/AgentOptions'
              },
              functions: {
                $ref: '#/components/schemas/Functions'
              },
              mcpServers: {
                $ref: '#/components/schemas/McpServers'
              },
              listeners: {
                type: 'array',
                items: {
                  properties:
                  {
                    id: {
                      description: "Listener unique ID",
                      type: "string",
                      format: "uuid",
                      example: "32555d87-948e-48f2-a53d-fc5f261daa79"
                    },
                    number: {
                      description: "The telephone number allocated to the listener, if any",
                      type: "object",
                      nullable: true,
                      properties: {
                        number: {
                          description: "The number in E.164 format, without the leading +",
                          type: "string",
                          example: "442080996945"
                        },
                        handler: { type: "string" },
                        outbound: { type: "boolean" },
                        aplisayId: { description: "The number's trunk", type: "string", nullable: true },
                        provisioned: { type: "boolean" },
                        callReceived: { type: "string", format: "date-time", nullable: true },
                        createdAt: { type: "string", format: "date-time" },
                        instanceId: { description: "The listener's ID", type: "string", format: "uuid" }
                      }
                    }
                  }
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

const agentUpdate = async (req, res) => {
  let { name, description, prompt, promptMetadata, options, functions, mcpServers, keys, modelName, type, baseVersion } = req.body;
  let { agentId } = req.params;

  if (isBuiltinAgentId(agentId)) {
    return res.status(403).send({ message: `Agent ${agentId} is a read-only built-in and cannot be modified` });
  }
  if (!requirePermission(res, 'agent', 'update')) return;
  // R1 — a modelName CHANGE must stay within the principal's allow-list, else a
  // restricted user could PUT an existing agent onto a disallowed model (escaping
  // the create-time gate).
  if (modelName !== undefined && !isModelAllowed(modelName, res.locals.user?._allowedModels)) {
    return res.status(403).json({ message: 'model_not_permitted', detail: `Model ${modelName} is not permitted for your account.` });
  }
  try {
    assertVersionsReady(baseVersion);
    let agent = await Agent.findOne({ where: agentWhere(req, res) });
    if (!agent) {
      throw new Error(`Agent with ID ${agentId} not found`);
    }
    // Static transfer_agent/subagent targets and options.bridgedTransferToAgent
    // targets must reference accessible agents of the right type
    (functions || options?.bridgedTransferToAgent) && await validateAgentTargets(functions || [], {
      lookupAgent: (targetId) => Agent.findOne({ where: { id: targetId, ...scopeWhereForUser(res.locals.user) } }),
      options
    });
    if (modelName !== undefined && isDecisionModelName(modelName)) {
      // Nothing may delegate to, or summarise with, an agent that becomes a decision model (docs/typesafe-jev.md).
      const referrers = await findConversingReferrers(agentId, { where: scopeWhereForUser(res.locals.user) });
      assertNotConversingTarget({ label: agent.name || agentId, referrers });
    }
    const resulting = { modelName: modelName ?? agent.modelName, functions: functions ?? agent.functions };
    if ((modelName !== undefined || functions !== undefined) && unusableDelegateResults(resulting).length) {
      // A hosted GPT-Live backend answers in plain text, so a delegate target may not carry a `result` builtin (docs/gpt-live.md).
      const referrers = await findConversingReferrers(agentId, { where: scopeWhereForUser(res.locals.user) });
      assertNotDelegateWithResult({ label: agent.name || agentId, agent: resulting, referrers });
    }
    const values = Object.fromEntries(
      Object.entries({ name, description, prompt, promptMetadata, options, functions, mcpServers, keys, modelName, type })
        .filter(([, value]) => value !== undefined));
    const saved = await writeAfterChecks('agent', async (attempt) => {
      const read = attempt === 1 ? agent : await Agent.findOne({ where: agentWhere(req, res) });
      if (!read) return null;
      assertBase(read, baseVersion);
      const checked = checkedSnapshot(read);
      if (AGENT_TYPES.includes(values.type) && values.type !== agentKind(read)) {
        // The type compared under the lock is the one this check ran on.
        const referrers = await findKindReferrers([read.id], { where: scopeWhereForUser(res.locals.user) });
        assertKindChangeAllowed({
          label: read.name || read.label || null, agentId: read.id, from: agentKind(read), to: values.type, referrers: referrers.get(read.id),
        });
      }
      // The checks run here, before the transaction: they may ask a voice vendor for its list.
      read.set(values);
      await checkAsSave(read);
      return Agent.sequelize.transaction(async (transaction) => {
        const { agent: current, set } = await readForWrite(agentWhere(req, res), checked.agentSetId, transaction);
        if (!current) return null;
        assertBase(current, baseVersion);
        if (agentChangedSince(current, checked)) throw new RowsChanged();
        const before = agentSnapshot(current);
        current.set(values);
        const changed = agentChangedSince(current, before);
        if (changed) raiseVersion(current);
        await current.save({ transaction, validate: false });
        if (changed && set) {
          raiseVersion(set);
          await set.save({ transaction });
        }
        return current;
      });
    });
    if (!saved) {
      throw new Error(`Agent with ID ${agentId} not found`);
    }
    req.log.info({ ...saved.dataValues, keys: undefined }, 'Agent updated');
    if (baseVersion === undefined && saved.agentSetId) {
      logNoBase(req.log, res.locals.user, { agentSetId: saved.agentSetId, agentId, operation: 'updateAgent' });
    }
    res.send({ ...saved.dataValues, keys: undefined });
  }
  catch (err) {
    if (err instanceof VersionConflictError || err instanceof VersionsNotReadyError || err instanceof WriteRaceError) {
      return res.status(err.status).send(err.body);
    }
    req.log.error(err);
    if (err instanceof AgentSetValidationError) {
      return res.status(400).send({ message: err.message });
    }
    err.message?.includes('not found')
      ? res.status(404).send({ message: `Agent with ID ${agentId} not found` })
      : res.status(400).send(errorBody(err, 'Agent update failed'));
  }
};
agentUpdate.apiDoc = {
  summary: 'Updates an existing agent',
  description: `All fields on an agent, except for the \`id\` may be mutated using this method.
                Send \`baseVersion\`, the agent's \`version\` from the read the change was made on: when the agent
                has changed since, the write is refused with 409 \`version_conflict\` and nothing is written. A
                write with no \`baseVersion\` is applied over whatever is there.`,
  operationId: 'updateAgent',
  tags: ["Agent"],
  parameters: [
    {
      description: "ID of the agent to modify",
      in: 'path',
      name: 'agentId',
      required: true,
      schema: {
        type: 'string'
      }
    }
  ],
  requestBody: {
    content: {
      'application/json': {
        schema: {
          type: "object",
          properties: {
            name: {
              description: 'Display name for the agent',
              type: 'string',
            },
            description: {
              description: 'Description of the agent',
              type: 'string',
            },
            modelName: {
              $ref: '#/components/schemas/ModelName',
            },
            type: {
              $ref: '#/components/schemas/AgentType',
            },
            prompt: {
              $ref: '#/components/schemas/Prompt',
            },
            options: {
              $ref: '#/components/schemas/AgentOptions',
            },
            functions: {
              $ref: '#/components/schemas/Functions'
            },
            mcpServers: {
              $ref: '#/components/schemas/McpServers'
            },
            keys: {
              $ref: '#/components/schemas/Keys'
            },
            baseVersion: {
              $ref: '#/components/schemas/BaseVersion'
            }
          },
          required: [],
        }
      }
    }
  },
  responses: {
    200: {
      description: 'Updated Agent. Note that `keys` are never returned for security reasons.',
      content: {
        'application/json': {
          schema: {
            type: 'object',
            description: 'Agent information',
            properties: {
              version: {
                $ref: '#/components/schemas/EditVersion'
              },
              id: {
                description: "Agent unique ID",
                type: "string",
                format: "uuid",
                example: "32555d87-948e-48f2-a53d-fc5f261daa79"
              },
              name: {
                description: 'Display name for the agent',
                type: 'string',
              },
              description: {
                description: 'Description of the agent',
                type: 'string',
              },
              modelName: {
                $ref: '#/components/schemas/ModelName'
              },
              options: {
                $ref: '#/components/schemas/AgentOptions'
              },
              prompt: {
                $ref: '#/components/schemas/Prompt'
              },
              promptMetadata: {
                $ref: '#/components/schemas/PromptMetadata'
              },
              functions: {
                $ref: '#/components/schemas/Functions'
              },
              mcpServers: {
                $ref: '#/components/schemas/McpServers'
              }
            }
          }
        }
      }
    },
    400: {
      description: `The write is not valid, and nothing was written. Among the reasons: \`type\` changes while another
        agent or a listener refers to this agent in a way that needs the type it has (a \`transfer_agent\` function or a
        hand-back \`bridgedTransferToAgent\` agent needs \`interactive-audio\`; a \`subagent\` or \`delegate\` function or
        a hand-back \`summaryAgent\` needs \`text\`; a listener on this agent needs \`interactive-audio\`). The message
        names each referrer you can read: an agent by its name, a listener by the number or registration it answers, or
        by the time it was made when it has neither. Change or remove those references first.`,
      content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } }
    },
    ...versionResponses('written'),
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



const agentDelete = async (req, res) => {
  let { agentId } = req.params;
  if (isBuiltinAgentId(agentId)) {
    return res.status(403).send({ message: `Agent ${agentId} is a read-only built-in and cannot be deleted` });
  }
  if (!requirePermission(res, 'agent', 'delete')) return;
  req.log.info({ id: agentId }, 'Agent delete called');
  try {
    const baseVersion = deleteBase(req);
    assertVersionsReady(baseVersion);
    let agentSetId = null;
    const deleted = await writeAfterChecks('agent', async () => {
      const read = await Agent.findOne({ where: agentWhere(req, res), attributes: ['id', 'agentSetId'] });
      if (!read) return false;
      return Agent.sequelize.transaction(async (transaction) => {
        const { agent, set } = await readForWrite(agentWhere(req, res), read.agentSetId, transaction);
        if (!agent) return false;
        if ((agent.agentSetId ?? null) !== (read.agentSetId ?? null)) throw new RowsChanged();
        assertBase(agent, baseVersion);
        agentSetId = agent.agentSetId;
        // Fail closed: an agent still answering a number/registration must be
        // undeployed before it can be deleted (cascade would silently disconnect).
        await assertAgentsNotWired([agent], { transaction });
        await agent.destroy({ transaction });
        if (set) {
          raiseVersion(set);
          await set.save({ transaction });
        }
        return true;
      });
    });
    if (!deleted) {
      return res.status(404).send({ message: `Agent with ID ${agentId} not found` });
    }
    if (baseVersion === undefined && agentSetId) {
      logNoBase(req.log, res.locals.user, { agentSetId, agentId, operation: 'deleteAgent' });
    }
    res.status(200).send();
  }
  catch (err) {
    if (err instanceof WiredListenerError) {
      return res.status(err.status).send({ message: err.message });
    }
    if (err instanceof VersionConflictError || err instanceof VersionsNotReadyError || err instanceof WriteRaceError
      || err instanceof BaseVersionError) {
      return res.status(err.status).send(err.body);
    }
    res.status(404).send(errorBody(err, `Agent with ID ${agentId} not found`));
    req.log.error(err, 'deleting instance');
  }

};
agentDelete.apiDoc = {
  summary: 'Deletes an agent',
  operationId: 'deleteAgent',
  tags: ["Agent"],
  parameters: [
    {
      description: "ID of the agent to delete",
      in: 'path',
      name: 'agentId',
      required: true,
      schema: {
        type: 'string'
      }
    },
    {
      description: 'The agent\'s `version` from the caller\'s last read. When the agent has changed since, nothing is deleted. Send it here: a delete whose body carries `baseVersion` answers 400.',
      in: 'query',
      name: 'baseVersion',
      required: false,
      schema: { type: 'string', pattern: '^[1-9][0-9]{0,14}$' }
    }
  ],
  responses: {
    200: {
      description: 'Deleted Agent.',
    },
    ...versionResponses('deleted'),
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

