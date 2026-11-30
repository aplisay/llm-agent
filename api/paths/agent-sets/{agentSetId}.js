import { Agent, AgentSet } from '../../../lib/database.js';
import { scopeWhereForUser } from '../../../lib/scope.js';
import { validateSetLabels } from '../../../lib/agent-set-labels.js';
import { renderSet, sendAgentSetError, writeSet } from '../agent-sets.js';
import { requirePermission } from '../../../lib/auth/permissions.js';
import { assertAgentsNotWired, WiredListenerError } from '../../../lib/deployment-guard.js';
import {
  assertVersionsReady, deleteBase, logNoBase, BaseVersionError, VersionConflictError, VersionsNotReadyError
} from '../../../lib/edit-versions.js';

let log;

export default function (logger) {
  log = logger;
  return {
    GET: agentSetGet,
    PUT: agentSetUpdate,
    DELETE: agentSetDelete,
  };
};

const agentSetIdParameter = {
  description: "ID of the agent set",
  in: 'path',
  name: 'agentSetId',
  required: true,
  schema: {
    type: 'string',
    format: 'uuid'
  }
};

const versionErrorResponses = {
  409: {
    description: `\`version_conflict\`: \`baseVersion\` is not the set's current version, so nothing was written.
                  \`write_conflict\`: a member was added or removed, or a member's model, type, options, functions,
                  prompt metadata, MCP servers or label changed, while this write was being checked, on each of three
                  tries, so nothing was written: send it again. Otherwise a member removed by this request still has a phone
                  number or SIP registration listening on it: undeploy first.`,
    content: { 'application/json': { schema: { $ref: '#/components/schemas/VersionConflict' } } }
  },
  503: {
    description: '`versions_not_ready`: `baseVersion` was given, and the database lacks the upgrade that adds versions.',
    content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } }
  }
};

const agentSetGet = async (req, res) => {
  if (!requirePermission(res, 'agentSet', 'read')) return;
  const { agentSetId } = req.params;
  try {
    const rendered = await renderSet(agentSetId, res.locals.user);
    if (!rendered) {
      return res.status(404).send({ message: `Agent set with ID ${agentSetId} not found` });
    }
    res.send(rendered);
  }
  catch (err) {
    req.log.error(err, 'fetching agent set');
    res.status(500).send({ message: err.message });
  }
};

agentSetGet.apiDoc = {
  summary: 'Returns an agent set with its full member definitions.',
  operationId: 'getAgentSet',
  tags: ["Agent Sets"],
  parameters: [agentSetIdParameter],
  responses: {
    200: {
      description: 'Agent set. Member `keys` are never returned.',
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

const agentSetUpdate = async (req, res) => {
  if (!requirePermission(res, 'agentSet', 'update')) return;
  const { agentSetId } = req.params;
  const { name, description, agents, baseVersion } = req.body;
  const user = res.locals.user;

  try {
    const byLabel = validateSetLabels(agents);
    const written = await writeSet({ setId: agentSetId, user, name, description, byLabel, baseVersion });
    if (!written) {
      return res.status(404).send({ message: `Agent set with ID ${agentSetId} not found` });
    }
    log.info({ setId: agentSetId, labels: [...byLabel.keys()] }, 'agent set updated');
    if (baseVersion === undefined) {
      logNoBase(req.log, user, { agentSetId, operation: 'updateAgentSet' });
    }
    res.send(written.set);
  }
  catch (err) {
    sendAgentSetError(req, res, err);
  }
};

agentSetUpdate.apiDoc = {
  summary: 'Updates an agent set as a group.',
  description: `Reconciles the set against the supplied document, matching members by \`label\`:
                existing labels are updated in place (keeping their agent IDs), new labels are created,
                and members whose label is absent from the document are deleted. All \`label:\` references
                (and previously fixed-up \`fromLabel\` annotations) are re-resolved against the new membership.
                The whole operation is transactional: it either fully applies or fails leaving the set unchanged.
                A member's stored functions that reference a write-only key entry (their \`key\` property —
                platform-wired tools such as calendar booking) are PRESERVED even when the incoming member's
                \`functions\` omits them: an incoming function of the same name replaces the stored one, and a
                name listed in the member's \`removeFunctions\` deletes it, but omission alone never strips a
                keyed function. Documents written before such wiring therefore round-trip safely. The one
                exception is a member whose in-set \`delegate\` target declares a function of the same name:
                the member's omitted copy is dropped, because the delegate's copy is the one called.
                Send \`baseVersion\`, the set's \`version\` from the read the document was built from: when the set
                has changed since, the write is refused with 409 \`version_conflict\` and nothing is written. A
                write with no \`baseVersion\` is applied over whatever is there.`,
  operationId: 'updateAgentSet',
  tags: ["Agent Sets"],
  parameters: [agentSetIdParameter],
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
      description: 'Updated agent set.',
      content: {
        'application/json': {
          schema: {
            $ref: '#/components/schemas/AgentSet'
          }
        }
      }
    },
    400: {
      description: `The document is not valid, and nothing was written. Among the reasons: a member's \`type\` changes
        while an agent this document does not rewrite (a member it leaves out of a patch, or an agent outside the set) or a
        listener refers to that member in a way that needs the type it has. Members the document rewrites are checked
        against their new definitions. The message names each referrer you can read.`,
      content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } }
    },
    ...versionErrorResponses,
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

const agentSetDelete = async (req, res) => {
  if (!requirePermission(res, 'agentSet', 'delete')) return;
  const { agentSetId } = req.params;
  let baseVersion;
  try {
    baseVersion = deleteBase(req);
    assertVersionsReady(baseVersion);
    // The set row is locked before its members, in the same order as every other write to a set.
    const deleted = await AgentSet.sequelize.transaction(async (transaction) => {
      const set = await AgentSet.findOne({
        where: { id: agentSetId, ...scopeWhereForUser(res.locals.user) },
        transaction,
        lock: transaction.LOCK.UPDATE
      });
      if (!set) return false;
      if (baseVersion !== undefined && set.version !== baseVersion) {
        throw new VersionConflictError({ subject: 'agent set', baseVersion, currentVersion: set.version });
      }
      const members = await Agent.findAll({ where: { agentSetId: set.id }, transaction });
      // Fail closed: never cascade a live number/registration away with the set.
      await assertAgentsNotWired(members, { transaction });
      await Agent.destroy({ where: { agentSetId: set.id }, transaction });
      await set.destroy({ transaction });
      return true;
    });
    if (!deleted) {
      return res.status(404).send({ message: `Agent set with ID ${agentSetId} not found` });
    }
    log.info({ setId: agentSetId }, 'agent set deleted');
    if (baseVersion === undefined) {
      logNoBase(req.log, res.locals.user, { agentSetId, operation: 'deleteAgentSet' });
    }
    res.status(200).send();
  }
  catch (err) {
    if (err instanceof WiredListenerError) {
      return res.status(err.status).send({ message: err.message });
    }
    if (err instanceof VersionConflictError || err instanceof VersionsNotReadyError || err instanceof BaseVersionError) {
      return res.status(err.status).send(err.body);
    }
    req.log.error(err, 'deleting agent set');
    res.status(500).send({ message: err.message });
  }
};

agentSetDelete.apiDoc = {
  summary: 'Deletes an agent set and all of its member agents.',
  operationId: 'deleteAgentSet',
  tags: ["Agent Sets"],
  parameters: [agentSetIdParameter, {
    description: 'The set\'s `version` from the caller\'s last read. When the set has changed since, nothing is deleted. Send it here: a delete whose body carries `baseVersion` answers 400.',
    in: 'query',
    name: 'baseVersion',
    required: false,
    schema: { type: 'string', pattern: '^[1-9][0-9]{0,14}$' }
  }],
  responses: {
    200: {
      description: 'Deleted agent set.',
    },
    409: {
      description: `\`version_conflict\`: \`baseVersion\` is not the set's current version, so nothing was deleted.
                    Otherwise a member still has a phone number or SIP registration listening on it: undeploy first.`,
      content: {
        'application/json': {
          schema: {
            $ref: '#/components/schemas/VersionConflict'
          }
        }
      }
    },
    503: versionErrorResponses[503],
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
