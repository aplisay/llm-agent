import { Sequelize, Model, DataTypes, Op, Transaction } from 'sequelize';
import { createHash, randomBytes, createCipheriv, createDecipheriv } from 'crypto';
import Listener from 'pg-listen';
import { acquireBootLock } from './boot-lock.js';
import logger from './logger.js';
import { getHandler } from './handlers/index.js';
import Voices from './voices/index.js';
import {
  getVoiceNamesForAgentValidation,
  getTtsVendorsForAgentValidation,
  unreadVoiceListsNote,
  isExternalTtsForModel,
  modelSupportsDelegation,
  modelSupportsExternalTts,
  nativeTtsVendorForModel,
} from './model-voices.js';
import { validateToolsCallsMetadataUsage } from './handlers/toolsCalls-metadata-capability.js';
import { validatePromptMetadata } from './prompt-metadata-validate.js';
import { initPhoneRegistration, registrarHA1 } from './database-models/phone-registration.js';
import { notADeviceLine } from './pbx/line-accounts.js';
import { initB2buaNode } from './database-models/b2bua-node.js';
import { initNumberReservation } from './database-models/number-reservation.js';
import { initCustomVoice } from './database-models/custom-voice.js';
import { initDirectoryEntry } from './database-models/directory-entry.js';
import { initExtension } from './database-models/extension.js';
import { initExtensionMember } from './database-models/extension-member.js';
import { initDevice } from './database-models/device.js';
import { initDeviceFetchLog } from './database-models/device-fetch-log.js';
import { initPhone } from './database-models/phone.js';
import { initPhonePerson } from './database-models/phone-person.js';
import { initPhoneRule } from './database-models/phone-rule.js';
import { initLine, LINE_NUMBER_SEQUENCE, LINE_NUMBER_START } from './database-models/line.js';
import { initPhoneChange } from './database-models/phone-change.js';
import { initCallEvent } from './database-models/call-event.js';
import { initBrand } from './database-models/brand.js';
import { initOutboundEvent } from './database-models/outbound-event.js';
import { EXTENSION_CHARGE_STARTED_KEY, GUARDED_STEPS, guardedTables, missingParts, stepOff, stepReady } from './schema-guards.js';
import { customVoiceSupportsModel, modelSupportsCustomVoices } from './custom-voices/drivers.js';
export { B2BUA_NODE_TYPES } from './database-models/b2bua-node.js';
export { RESERVATION_TTL_MS } from './database-models/number-reservation.js';
import { encryptSecret, decryptSecret, credentialsEncryptionEnabled } from './utils/credentials.js';
import { createAgentConcurrencyLimits } from './concurrency/agent-concurrency-limits.js';
// Import-cycle note: lib/outbound-filter.js is deliberately dependency-free so the
// Trunk model can validate an operator filter pattern without pulling in the
// policy module (which imports this file).
import { validateOutboundCallFilter } from './outbound-filter.js';
import { validateXaiVoiceAgent } from './grok-limits.js';
import { validateElevenLabsAgent } from './elevenlabs-agents.js';
import { validateDecisionAgent } from './decision-limits.js';
import { validateTtsSpeed } from './tts-speed.js';
import { STT_FORMATTING_FIELDS, validateSttFormatting } from './stt-formatting.js';
import { validateBackgroundAudio } from './background-audio-options.js';
import { poolConfig } from './db-pool-config.js';

const schemaVersion = 84;  // 84: edit versions. `agent_sets` and `agents` gain `version` (integer, default 1),
                           //     raised by writes that change what they store (lib/edit-versions.js).
                           //     Waits for upgrade-db.
                           // 83: users.email in lower case, for better-auth's exact match (lowercaseUserEmails).
                           //     No DDL. Waits for upgrade-db.
                           // 82: transcripts of calls with no agent. `transaction_logs` gains `speaker` (the call
                           //     row that spoke) and `source_id` (the writer's id for the text, so a text sent
                           //     twice is one row). Waits for upgrade-db.
                           // 81: emergency address records. `phone_numbers` gains `emergency_record_sent`,
                           //     `emergency_record_code`, `emergency_record_submitted_at`,
                           //     `emergency_record_checked_at`, `emergency_record_state_since`,
                           //     `emergency_record_error`, `emergency_record_error_at`,
                           //     `emergency_record_claimed_until` and `emergency_record_claim_version`.
                           //     Waits for upgrade-db.
                           // 80: asking a desk phone to fetch its settings. `devices` gains `resync_version`,
                           //     `resync_requested_at`, `resync_attempts` and `resync_state`. Waits for upgrade-db.
                           // 79: the monthly extension charge. `organisations.charge_unpaid_since`. Waits for
                           //     upgrade-db. The charges themselves are usage rows, with no new table.
                           // 78: call redaction. `calls` gains `redacted_at` and `redacted_by`, set by
                           //     DELETE /calls/{callId} (lib/call-redaction.js). Waits for upgrade-db.
                           // 77: the outbound policy of an organisation. New table `outbound_events` (each
                           //     decision of the policy) and `brands.outbound_ceiling`. Waits for upgrade-db.
                           // 76: desk phone provisioning. New table `device_fetch_logs`. `devices` gains
                           //     `token_expires_at`, `token_used_at`, `certificate_fingerprint`,
                           //     `certificate_serial`, `certificate_issuer` and `line_limit`, and the index
                           //     `devices_token` (vendor, token_hash). Waits for
                           //     upgrade-db like 72 to 74 (lib/schema-guards.js).
                           // 75: a desk phone line account (`phone_registrations`, mode 'registrar', kind 'device')
                           //     keeps its hash and no password. No DDL: upgrade-db empties `password` on the
                           //     rows that exist (clearLinePasswords). New rows are written that way on any schema.
                           // 74: brands. New table `brands` (a brand's defaults for a new organisation).
                           //     `organisations.brand` (indexed) and `auth_keys.brand`. 72 to 74 wait for
                           //     upgrade-db. Until then the boot switches their features off
                           //     (guardSchemaSteps, lib/schema-guards.js).
                           // 73: the phone system directory. New tables `directory_entries`, `extensions`,
                           //     `extension_members`, `devices`, `phones`, `phone_people`, `phone_rules`, `lines`
                           //     (with the sequence `line_number_seq`), `phone_changes` and `call_events`.
                           //     `phone_numbers` gains `extension_id` and the emergency address columns.
                           //     `organisations` gains `capabilities`, `address`, `main_number`,
                           //     `busy_status_visible` and `outbound_policy`. A line of a desk phone is a
                           //     `phone_registrations` row of mode 'registrar' and kind 'device'.
                           // 72: `phone_registrations.ha1` beside the sealed password of a registrar account
                           //     (MD5 of user:realm:password), written by the model when a registrar row's
                           //     password, username or registrar changes and filled or repaired by
                           //     backfillRegistrarHA1(), so a SIP edge verifies digest credentials without
                           //     holding CREDENTIALS_KEY. `previous_ha1` and `previous_ha1_until` keep the
                           //     rotated-out hash for a 24 hour grace window. Never exposed.
                           // 71: `custom_voices.description`: search text for voice lists, apart from the prompt
                           //     (docs/custom-voices.md). Also ensured on every boot below.
                           // 70: `custom_voices.visibility` ('organisation' | 'platform', default 'organisation') and
                           //     `withdrawn_at`, index (visibility, status): platform voices every organisation can
                           //     use (docs/custom-voices.md). Both columns are also ensured on every boot below.
                           // 69: `custom_voices` (docs/implementation/custom-voices.md): voices an organisation made at a
                           //     vendor, one row each, never destroyed; `organisations.custom_voice_limit`
                           //     (default 3, null = unlimited). Both are also ensured on every boot below.
                           // 68: hot-path indexes built CONCURRENTLY by migrateHotPathIndexes(), same
                           //     mechanism as 67: `calls` (organisation_id, index) and (user_id, index) for
                           //     the per-call MAX(index) and the scoped list, partial `platform_call_id`
                           //     for the platform webhooks, partial `parent_id` for linked calls;
                           //     `usage_records` partial (updated_at) WHERE NOT finalised for the stale
                           //     meter sweep; `users` (email) for sign-in; `chat_sessions` partial (owner)
                           //     WHERE ended_at IS NULL for the reaper and takeover.
                           // 67: `call_id` indexes on `transaction_logs` and `invocation_logs`
                           //     (`transaction_logs_call_id`, `invocation_logs_call_id`). Postgres does not
                           //     index a foreign key column by itself, so every per-call log read was a
                           //     sequential scan of the whole table. Built by migrateLogCallIdIndexes() with
                           //     CREATE INDEX CONCURRENTLY, not a model `indexes:` entry: sync({alter}) would
                           //     build it with a plain CREATE INDEX, which blocks writes to a large table
                           //     for the whole build.
                           // 66: registrar accounts (regserver) — `phone_registrations.mode` ('client' |
                           //     'registrar'), `kind` ('pbx'), `bindings` JSONB and `bindings_updated_at`, plus
                           //     the partial unique index `phone_registrations_registrar_username` (username
                           //     WHERE mode = 'registrar': one realm per deployment, so an issued username is
                           //     unique across every organisation). Rows are created with minted credentials
                           //     and served by regserver; regclient's claim excludes them. `b2bua_nodes` gains
                           //     `bindings` and the type 'regserver'. Design: aplisay-strategy
                           //     implementation/regserver-tactical-spec.md §2.
                           // 65: transaction_logs.type gains 'agent-speech' — the output audit STT's reading of
                           //     what the agent's audio actually said (options.tts.output), logged next to
                           //     the 'agent' turn the model produced. See docs/auxiliary-stt.md.
                           // 64: transaction_logs.type gains 'user-aux' — the auxiliary ("second opinion")
                           //     STT transcript of the caller's speech (options.stt.aux), logged next to
                           //     the primary 'user' entry. See docs/auxiliary-stt.md.
                           // 63: `number_reservations` — a claim onto a CHARGEABLE trunk must present a
                           //     reservation minted by a key holding `phoneEndpoint:reserve` (the carrier
                           //     seam) unless the caller holds `trunk:create`; the claim consumes it.
                           // 62: registration trunks — `phone_registrations.trunk_id` (FK trunks, SET NULL),
                           //     `did_source`, `did_country`. A registration created with `trunk: true` owns
                           //     a trunks row (`reg-<uuid>` unless a super names it, flags.provider =
                           //     'registration', flags.registrationId) so numbers attach to it through the
                           //     existing e164-ddi path and inbound calls resolve by (number, trunk). The
                           //     regclient reads the three columns to decide how to forward. Design record
                           //     lives in polite-ai docs/connection-setup-and-registration-trunks-design.md.
                           // 61: phone_numbers identity — a surrogate `id` UUID becomes the primary key
                           //     and `number` stops being one. Uniqueness is now (number, organisation_id),
                           //     with a partial unique index on `number` where organisation_id IS NULL so the
                           //     unallocated pool still holds a number once, plus (number, aplisay_id) so a
                           //     trunk carries a number once. Run by migratePhoneNumbersIdentity() in the
                           //     gated chain BEFORE PhoneNumber.sync — sync({alter}) will not move a primary
                           //     key. Nothing public reads `id`; the API still addresses a DDI by number,
                           //     qualified by the caller's organisation.
                           // 60: `b2bua_nodes.private_address` — the address a node reports for itself
                           //     inside the VPC, added to the model in #266 without a version bump, so no
                           //     existing database ever got the column and every node heartbeat failed on
                           //     `column "private_address" ... does not exist`. B2buaNode joins the gated
                           //     alter chain here to carry it; the unconditional create-if-missing sync
                           //     stays as well, for the same reason chat_sessions keeps both. llm-agent
                           //     dials this address in preference to the public one when
                           //     REGCLIENT_USE_PRIVATE_NODE_ADDRESS is set, which is what keeps the node
                           //     trace API's 8443 off the public internet.
                           // 59: billing — DROP the rate_cards period-overlap EXCLUDE constraint, exactly as
                           //     v53 did for tariffs. resolveRateCard (greatest start_date <= billedAt wins)
                           //     makes overlapping / open-ended same-name cards unambiguous, so the constraint
                           //     was too strict: it made the sanctioned "supersede with a later card" workflow
                           //     impossible for a card already in use, since the incumbent cannot be end-dated
                           //     once costed usage references it. Unique (name, start_date) remains the guard.
                           // 58: `trunks.outbound_call_filter` — the operator's per-trunk allow pattern for
                           //     outbound destinations on a chargeable (our-carrier) trunk. Authoritative over
                           //     the tenant-supplied `agents.options.outboundCallFilter`, which may only narrow
                           //     it. Null = the UK geographic/mobile default (lib/outbound-authorisation.js).
                           // 57: listener-level transfer overrides — `instances.bridged_transfer_to_agent`,
                           //     `instances.bridged_transfer_transcribe`, `instances.dtmf_timeout`: per-listener
                           //     wholesale overrides of the same-named agent options (docs/transfer-back-plan.md).
                           // 56: `agents.prompt_metadata` — declared call metadata stated to the model in its
                           //     system prompt (docs/prompt-metadata.md); resolved per call by every worker.
                           // 55: `chat_sessions` — persisted interactive text-agent chat sessions
                           //     (transcript, set linkage, mode, usage joins on usage_records.session_id)
                           //     backing the builder session-history API (GET /chat-sessions).
                           // 54: `organisations.chargeable_number_limit` (max numbers an org may hold on
                           //     chargeable/non-owned trunks; default 3, null = unlimited). Enforced in
                           //     createPhoneEndpoint for chargeable-trunk DDIs only.
                           // 53: billing Phase D7 — DROP the tariffs period-overlap EXCLUDE constraint;
                           //     resolveTariff (latest start_date <= billedAt wins) makes overlapping /
                           //     open-ended same-name versions unambiguous, so the constraint was too strict.
                           // 52: billing Phase D5 — `tariff_prefixes.minimum_micros` (minimum carrier charge
                           //     per call, a floor on connect + per-minute × duration).
                           // 51: billing Phase D5 — tariff peak/off-peak + rounding + call-start: tariffs gains
                           //     timezone, schedule (JSONB per-weekday peak window), call_start_micros,
                           //     rounding_seconds; tariff_prefixes replaces per_minute_micros with
                           //     peak_per_minute_micros + off_peak_per_minute_micros.
                           // 50: billing Phase D3 — `trunks.chargeable` (positive per-trunk flag: our public/
                           //     carrier trunks whose outbound minutes WE pay for). recordUsageMinutes bills the
                           //     destination only when the carried leg's outbound trunk is chargeable — supersedes
                           //     the earlier TrunkOrganisation-ownership heuristic (registration B2BUA / BYO / inbound
                           //     trunks are simply left chargeable=false).
                           // 49: billing Phase D3 — `calls.outbound_trunk_id` (the real Trunk.id a carried
                           //     originate/bridged leg egressed on; null for inbound/webrtc/REFER/registration).
                           //     recordUsageMinutes gates destination billing on it (not owned by the org →
                           //     stamps usage metadata.destinationRaw for the resolver).
                           // 48: billing Phase D — destination tariffs: `tariffs` (named/dated, default_country)
                           //     + `tariff_prefixes` (prefix, connect_micros, per_minute_micros) for telco-style
                           //     longest-prefix destination-number call charging (linked from a rate card's
                           //     `destination` dimension line by tariff name).
                           // 47: billing Phase 5 — `users.rate_history` JSONB (per-user rate override; the
                           //     costing resolver prefers it over the org's rate when it covers billedAt).
                           // 46: billing Phase 3 — `balance_credits` idempotency table (unique idempotency_key)
                           //     backing POST /api/organisations/{id}/balance/credit (Stripe top-up seam).
                           // 45: re-apply the v44 billing schema. Some DBs reached dbVersion=44 from an
                           //     intermediate model that only had the organisations.* billing columns, so the
                           //     usage_records billing/cost columns + the rate_cards table never landed (and
                           //     44===44 gated the alter-sync out). Bumping forces UsageRecord.sync({alter}) to
                           //     add billed_at/media/cost_micros/applied_cost_micros/currency/rate_name/
                           //     rate_card_start/cost_status (+ the org_id,billed_at and cost_status indexes) and
                           //     RateCard.sync to create rate_cards. Idempotent on DBs already fully on v44.
                           // 44: billing — RateCard table + organisations.{rate_history,balance,billing_config,billing_blocked} + usage_records billing/cost columns

/**
 * Cap on `options.fallback.message.text`. Generous for an announcement, but
 * bounded: the rendered audio is cached as uncompressed PCM and held on a
 * caller who is already waiting on a call that failed.
 */
const FALLBACK_MESSAGE_MAX_CHARS = 1000;

/** Set after concurrency models + store are initialised (end of model definitions). */
let agentConcurrencyLimits;

// This is the maximum size of a notification payload we will send
//  to the client.  Postgres has a max of 8k for the whole JSON so we
//  sandbag this to be much smaller to ensure that we don't come close, even with 
//  a large key.
const MAX_NOTIFY_DATA = 6000;


const { POSTGRES_DB,
  POSTGRES_USER,
  POSTGRES_HOST,
  POSTGRES_PASSWORD,
  POSTGRES_PORT,
  POSTGRES_KEY,
  POSTGRES_CERT,
  POSTGRES_CA,
  POSTGRES_RO_SERVER_NAME,
  NODE_ENV,
  DB_FORCE_SYNC,
  DB_SKIP_SCHEMA_WORK,
  CREDENTIALS_KEY } = process.env;

const forceSync = NODE_ENV === 'development' || DB_FORCE_SYNC === 'true';
// For a process whose database user may not change the schema, such as the
// provisioning service with a user of its own. DB_FORCE_SYNC=true wins, so
// upgrade-db always does the work.
const skipSchemaWork = DB_SKIP_SCHEMA_WORK === 'true' && DB_FORCE_SYNC !== 'true';


const sequelize = new Sequelize(
  POSTGRES_DB,
  POSTGRES_USER,
  POSTGRES_PASSWORD,
  {
    dialect: 'postgres',
    host: POSTGRES_HOST,
    port: POSTGRES_PORT,
    dialectOptions: POSTGRES_CA ? {
      ssl: {
        ca: POSTGRES_CA,
        key: POSTGRES_KEY,
        cert: POSTGRES_CERT,
        servername: POSTGRES_RO_SERVER_NAME
      }
    } : {},
    // Sized per process and shared by every route, so a few slow public reads
    // can hold all of it. The bulk call-log reads are capped below the pool
    // size (middleware/concurrency-gate.js) to keep connections free for the
    // workers' agent-db calls. See docs/db-pool-and-bulk-reads.md.
    pool: poolConfig(),
    logging: logger.trace.bind(logger)
  });

// These need separate DB connections as Sequelize pools connections, but subscriptions are per connection
//  so any attempt to LISTEN through Sequelize turns out to be super brittle due to connection churn.
const LISTENER_CONNECTION = {
  connectionString: `postgres://${POSTGRES_USER}:${POSTGRES_PASSWORD}@${POSTGRES_HOST}:${POSTGRES_PORT}/${POSTGRES_DB}`,
  ...(POSTGRES_CA && {
    ssl: {
      ca: POSTGRES_CA,
      key: POSTGRES_KEY,
      cert: POSTGRES_CERT,
      servername: POSTGRES_RO_SERVER_NAME
    }
  })
};
let listener = new Listener(LISTENER_CONNECTION);

// Resolve cache misses from Call -> Instance.streamLog: log writes may reach a different process from call creation.
// Cache both enabled and disabled results with a bounded size; see PR #293.
const STREAM_TARGET_MEMO_MAX = 5000;
const streamIds = new Map();

function rememberStreamTarget(callId, target) {
  if (!streamIds.has(callId) && streamIds.size >= STREAM_TARGET_MEMO_MAX) {
    streamIds.delete(streamIds.keys().next().value);
  }
  streamIds.set(callId, target);
}

/**
 * The instance id to notify for a call's transaction logs, or false when its
 * instance does not stream (or the call is unknown). Same-process writers hit
 * the memo Call.afterCreate warmed; any other process pays one indexed lookup
 * per call and then hits its own memo.
 */
async function streamTargetFor(callId, options = {}) {
  if (!callId) return false;
  if (streamIds.has(callId)) return streamIds.get(callId);
  const call = await Call.findByPk(callId, {
    attributes: ['id', 'instanceId'],
    include: [{ model: Instance, attributes: ['id', 'streamLog'] }],
    transaction: options.transaction,
  });
  const target = call?.Instance?.streamLog ? call.Instance.id : false;
  rememberStreamTarget(callId, target);
  return target;
}


class Metadata extends Model {

}

Metadata.init({
  key: {
    type: DataTypes.STRING,
    primaryKey: true,
    allowNull: false
  },
  value: {
    type: DataTypes.STRING,
    allowNull: true
  }
}, {
  sequelize,
  timestamps: true,
  underscored: true,
  charset: 'utf8',
  collate: 'utf8_general_ci',
});

/**
 * A group of agents created and managed as a single unit via the /agent-sets API.
 * Member agents reference each other by shortform `label` within the set; the
 * API fixes those labels up to real agent UUIDs on create/update.
 *
 * @class AgentSet
 */
class AgentSet extends Model {
}

AgentSet.init({
  id: {
    type: DataTypes.UUID,
    primaryKey: true,
    defaultValue: DataTypes.UUIDV4
  },
  name: {
    type: DataTypes.STRING
  },
  description: {
    type: DataTypes.TEXT
  },
  // Guarded by the editVersions step (lib/schema-guards.js): removed from the model until upgrade-db adds it.
  version: {
    type: DataTypes.INTEGER,
    allowNull: false,
    defaultValue: 1
  }
},
  {
    sequelize,
    timestamps: true,
    underscored: true,
    charset: 'utf8',
    collate: 'utf8_general_ci',
  }
);

class Agent extends Model {
  /**
   *
   * Static helper to return an agent, instance, and phoneNumber by textual phone number
   *
   * @static
   * @param {*} target
   * @return {object} {number, instance, agent}
   * @memberof Agent
   */
  static async fromNumber(target) {
    // No trunk arrives on this path, so this is the one lookup that resolves a
    // bare number; with (number, organisation) identity the row with an
    // instance attached is the one that can answer a call.
    const number = await PhoneNumber.findOne({
      where: { number: target },
      order: [[sequelize.literal('"PhoneNumber"."instance_id" IS NULL'), 'ASC']],
      include: [
        {
          model: Instance,
          include: [
            Agent,
            User,
            Organisation,
          ]
        }
      ]
    });
    const instance = number?.Instance;
    const agent = instance?.Agent;
    logger.debug({ target, number, instance, agent }, 'database got number');
    return { number, instance, agent };
  }
}

/**
 * The ready custom voice that `options.tts.voice` names, when the agent may use it
 * (one of its own organisation's, or a platform voice) and its model can speak it
 * (docs/custom-voices.md). null otherwise, so a voice id another organisation made
 * never validates. A withdrawn platform voice is still returned: agents that have
 * it keep speaking with it.
 */
export async function usableCustomVoiceForAgent(agent) {
  const voice = agent?.options?.tts?.voice;
  if (!voice || !modelSupportsCustomVoices(agent?.modelName)) return null;
  const row = await CustomVoice.findOne({
    where: {
      vendorVoiceId: String(voice),
      status: 'ready',
      [Op.or]: [
        ...(agent.organisationId ? [{ organisationId: String(agent.organisationId) }] : []),
        { visibility: 'platform' },
      ],
    },
  });
  return row && customVoiceSupportsModel(row, agent.modelName) ? row : null;
}

/**
 * Whether a save may put the agent's custom voice on it. A withdrawn platform voice
 * only passes for an agent that already had it, so no new agent takes it.
 */
async function customVoiceAcceptedOnSave(agent) {
  const row = await usableCustomVoiceForAgent(agent);
  if (!row) return false;
  if (!row.withdrawnAt) return true;
  return !agent.isNewRecord && agent.previous('options')?.tts?.voice === row.vendorVoiceId;
}

// Agent.keys entries carry REST/MCP tool credentials ({name, in, value,
// username, password, header} — the api-doc Keys schema). The secret fields
// (`value`, and `password` for basic auth) are encrypted at rest with
// CREDENTIALS_KEY, exactly like Agent.options.recording.key below: the enc:
// prefix marks an already-encrypted value, so a loaded row can round-trip
// through the setter without double-encrypting, and rows written before this
// column was covered read through unchanged until the startup sweep
// (encryptAgentKeysAtRest) rewrites them.
const AGENT_KEY_SECRET_FIELDS = ['value', 'password'];

function encryptAgentKeyEntry(entry) {
  if (!entry || typeof entry !== 'object') return entry;
  const out = { ...entry };
  for (const field of AGENT_KEY_SECRET_FIELDS) {
    const secret = out[field];
    if (secret != null) {
      out[field] = typeof secret === 'string' && secret.startsWith('enc:')
        ? secret
        : encryptSecret(secret);
    }
  }
  return out;
}

function decryptAgentKeyEntry(entry) {
  if (!entry || typeof entry !== 'object') return entry;
  const out = { ...entry };
  for (const field of AGENT_KEY_SECRET_FIELDS) {
    if (out[field] != null) {
      out[field] = decryptSecret(out[field]);
    }
  }
  return out;
}

/** True when any secret field in a stored keys array is still plaintext. */
function agentKeysNeedEncryption(raw) {
  return Array.isArray(raw) && raw.some((entry) =>
    entry && typeof entry === 'object' && AGENT_KEY_SECRET_FIELDS.some((field) =>
      typeof entry[field] === 'string' && entry[field].length > 0 && !entry[field].startsWith('enc:')));
}

Agent.init({
  id: {
    type: DataTypes.UUID,
    primaryKey: true,
    defaultValue: DataTypes.UUIDV4
  },
  name: {
    type: DataTypes.STRING
  },
  description: {
    type: DataTypes.TEXT
  },
  modelName: {
    type: DataTypes.STRING
  },
  prompt: {
    type: DataTypes.TEXT
  },
  options: {
    type: DataTypes.JSONB,
    set(value) {
      // Encrypt any user-supplied recording key at rest using CREDENTIALS_KEY.
      try {
        if (value && typeof value === 'object' && value.recording && typeof value.recording === 'object') {
          const key = value.recording.key;
          if (key != null) {
            const toStore =
              typeof key === 'string' && key.startsWith('enc:')
                ? key
                : encryptSecret(key);
            value = {
              ...value,
              recording: {
                ...value.recording,
                key: toStore,
              },
            };
          }
        }
      } catch (e) {
        logger.error(e, 'failed to encrypt Agent.options.recording.key');
      }
      this.setDataValue('options', value);
    },
    get() {
      const raw = this.getDataValue('options');
      if (!raw || typeof raw !== 'object' || !raw.recording || typeof raw.recording !== 'object') {
        return raw;
      }
      const storedKey = raw.recording.key;
      if (storedKey == null) {
        return raw;
      }
      try {
        const decryptedKey = decryptSecret(storedKey);
        return {
          ...raw,
          recording: {
            ...raw.recording,
            key: decryptedKey,
          },
        };
      } catch (e) {
        logger.error(e, 'failed to decrypt Agent.options.recording.key');
        return raw;
      }
    },
  },
  functions: {
    type: DataTypes.JSONB
  },
  // Call metadata stated to the model in its system prompt rather than fetched
  // with a get_metadata tool call — see lib/prompt-metadata.js and
  // docs/prompt-metadata.md. Resolved per call by every worker.
  promptMetadata: {
    type: DataTypes.JSONB
  },
  mcpServers: {
    type: DataTypes.JSONB
  },
  keys: {
    // REST/MCP tool credentials; secret fields are encrypted at rest — see
    // encryptAgentKeyEntry above. The getter hands consumers (the function
    // handler, the LLM drivers, agent-db worker distribution via toJSON)
    // usable values, so everything must read through it rather than
    // getDataValue/dataValues.
    type: DataTypes.JSONB,
    set(value) {
      try {
        if (Array.isArray(value)) {
          value = value.map(encryptAgentKeyEntry);
        }
      } catch (e) {
        logger.error(e, 'failed to encrypt Agent.keys');
      }
      this.setDataValue('keys', value);
    },
    get() {
      const raw = this.getDataValue('keys');
      if (!Array.isArray(raw)) {
        return raw;
      }
      try {
        return raw.map(decryptAgentKeyEntry);
      } catch (e) {
        logger.error(e, 'failed to decrypt Agent.keys');
        return raw;
      }
    },
  },
  type: {
    // 'interactive-audio' agents are connected to live audio sessions (the default,
    //  and the only type that existed before agent sets/subagents were added).
    // 'text' agents are headless: they are invoked like a function (by a voice agent
    //  via a `subagent` builtin, or directly via POST /agents/{id}/invoke) and return
    //  their work product by calling a builtin `result` function.
    type: DataTypes.STRING,
    allowNull: false,
    defaultValue: 'interactive-audio',
    validate: {
      isIn: [['interactive-audio', 'text']]
    }
  },
  label: {
    // Shortform label, unique within an agent set, used for intra-set references
    //  (e.g. transfer_agent / subagent targets) in the /agent-sets JSON document.
    type: DataTypes.STRING,
    validate: {
      is: /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/
    }
  },
  agentSetId: {
    type: DataTypes.UUID,
    allowNull: true,
    references: {
      model: 'agent_sets',
      key: 'id'
    }
  },
  // Guarded by the editVersions step (lib/schema-guards.js): removed from the model until upgrade-db adds it.
  version: {
    type: DataTypes.INTEGER,
    allowNull: false,
    defaultValue: 1
  }
},
  {
    sequelize,
    timestamps: true,
    underscored: true,
    charset: 'utf8',
    collate: 'utf8_general_ci',
    indexes: [
      {
        unique: true,
        fields: ['agent_set_id', 'label']
      }
    ],
    validate: {
      async handlerLimitations() {
        logger.debug({ getHandler, modelName: this.modelName }, 'Handler');
        let Handler = await getHandler(this.modelName);
        logger.debug({ getHandler, Handler, modelName: this.modelName }, 'Handler');
        if (!Handler) {
          throw new Error(`Unknown model name: ${this.modelName}`);
        }
        const agentType = this.type || 'interactive-audio';
        const handlerAgentType = Handler.agentType || 'interactive-audio';
        if (agentType !== handlerAgentType) {
          throw new Error(`Agent type ${agentType} is not valid for model ${this.modelName} which implements ${handlerAgentType} agents`);
        }
        validateToolsCallsMetadataUsage({ Handler, functions: this.functions });
        validatePromptMetadata({ Handler, promptMetadata: this.promptMetadata });
        if (this.options?.tts?.voice || this.options?.tts?.vendor) {
          const voicesInstance = new Voices();
          // Validate external voices against the discrete TTS catalogue only on supported rows.
          // See docs/realtime-external-tts.md.
          const externalTts = isExternalTtsForModel({
            modelName: this.modelName,
            vendor: this.options?.tts?.vendor,
          });
          if (externalTts && !modelSupportsExternalTts(this.modelName)) {
            throw new Error(
              `TTS vendor "${this.options.tts.vendor}" not supported by ${this.modelName}: `
              + 'this realtime model speaks with its own voice (leave options.tts.vendor unset '
              + `or set it to "${nativeTtsVendorForModel(this.modelName)}")`);
          }
          if (this.options?.tts?.voice) {
            const allowedNames = await getVoiceNamesForAgentValidation({
              modelName: this.modelName,
              Handler,
              voicesInstance,
              discreteTts: externalTts,
            });
            if (!allowedNames.has(this.options.tts.voice)
              && (externalTts || !(await customVoiceAcceptedOnSave(this)))) {
              logger.error({ options: this.options, voices: [...allowedNames] }, 'Voice not supported');
              throw new Error(`Voice ${this.options.tts.voice} not supported by ${this.modelName}${unreadVoiceListsNote({
                modelName: this.modelName,
                vendor: this.options.tts.vendor,
                discreteTts: externalTts,
              })}`);
            }
          }
          // Reject an unsupported/placeholder TTS vendor (e.g. "unknown") at create
          // time, so a misconfigured voice agent fails here with a clear message
          // instead of barfing in the worker at call time. (Empty set = couldn't
          // determine the catalogue → don't reject.)
          if (this.options?.tts?.vendor) {
            const allowedVendors = await getTtsVendorsForAgentValidation({
              modelName: this.modelName,
              Handler,
              voicesInstance,
              discreteTts: externalTts,
            });
            const vendor = String(this.options.tts.vendor).toLowerCase();
            if (allowedVendors.size && !allowedVendors.has(vendor)) {
              logger.error({ options: this.options, vendors: [...allowedVendors] }, 'TTS vendor not supported');
              throw new Error(
                `TTS vendor "${this.options.tts.vendor}" not supported by ${this.modelName} `
                + `(supported: ${[...allowedVendors].sort().join(', ')})`);
            }
          }
        }
        // Validates the `agent` parameter on transfer_agent/subagent builtins:
        //  must be a static or metadata source; static values must be a real agent
        //  UUID (shortform `label:` references are only legal inside an /agent-sets
        //  document and are fixed up to UUIDs before the agents are saved).
        const validateAgentTarget = (name, func) => {
          const agentParam = func.input_schema?.properties?.agent;
          if (!agentParam) {
            throw new Error(`${name}: ${func.platform} function must include a parameter called "agent"`);
          }
          if (agentParam.source !== 'static' && agentParam.source !== 'metadata') {
            throw new Error(`${name}: ${func.platform} function "agent" parameter cannot be generated, must be either "static" or "metadata"`);
          }
          if (agentParam.source === 'static'
            && !`${agentParam.from}`.match(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)) {
            throw new Error(`${name}: ${func.platform} function static "agent" parameter must be an agent UUID (labels are only valid within an agent-set document)`);
          }
        };
        if (this.options?.transferTone !== undefined && this.options?.transferTone !== null) {
          const tone = this.options.transferTone;
          if (tone !== true && tone !== false && (typeof tone !== 'object' || Array.isArray(tone))) {
            throw new Error('options.transferTone must be a boolean or an object');
          }
          if (typeof tone === 'object') {
            // Tone shape is coarse on purpose (enum frequency + length) so the
            //  worker can later serve pre-generated tones; only the silence
            //  timings are free-form. Keep these in sync with the workers'
            //  confidence_tone.py / confidence-tone.ts.
            const enums = {
              frequency: ['low', 'medium', 'high'],
              length: ['short', 'medium', 'long'],
              volume: ['low', 'medium', 'high'],
            };
            for (const [field, allowed] of Object.entries(enums)) {
              const value = tone[field];
              if (value === undefined) continue;
              if (!allowed.includes(value)) {
                throw new Error(`options.transferTone.${field} must be one of ${allowed.map(v => `'${v}'`).join(', ')}`);
              }
            }
            const ranges = {
              gapMs: [0, 60000],
              graceMs: [0, 30000],
            };
            for (const [field, [lo, hi]] of Object.entries(ranges)) {
              const value = tone[field];
              if (value === undefined) continue;
              if (typeof value !== 'number' || !Number.isFinite(value) || value < lo || value > hi) {
                throw new Error(`options.transferTone.${field} must be a number between ${lo} and ${hi}`);
              }
            }
            if (tone.enabled !== undefined && typeof tone.enabled !== 'boolean') {
              throw new Error('options.transferTone.enabled must be a boolean');
            }
          }
        }
        validateBackgroundAudio(this.options?.backgroundAudio);
        if (this.options?.fallback?.message !== undefined && this.options?.fallback?.message !== null) {
          // Validate fallback voices before call setup so configuration errors cannot disable announcements during failure. See
          // docs/agent-failover.md.
          const message = this.options.fallback.message;
          if (typeof message !== 'object' || Array.isArray(message)) {
            throw new Error(
              'options.fallback.message must be an object with a "text" property'
              + (typeof message === 'string' ? ' (a bare string is not accepted)' : ''));
          }
          if (typeof message.text !== 'string' || !message.text.trim()) {
            throw new Error('options.fallback.message.text is required and must be a non-empty string');
          }
          if (message.text.length > FALLBACK_MESSAGE_MAX_CHARS) {
            throw new Error(
              `options.fallback.message.text must be ${FALLBACK_MESSAGE_MAX_CHARS} characters or fewer`);
          }
          for (const field of ['vendor', 'voice', 'language']) {
            if (message[field] !== undefined && typeof message[field] !== 'string') {
              throw new Error(`options.fallback.message.${field} must be a string`);
            }
          }
          // Fallback announcements always use a discrete TTS, including for realtime agents; validate against that catalogue.
          // See lib/fallback-message/CONTRACT.md.
          if (message.voice || message.vendor) {
            const voicesInstance = new Voices();
            if (message.voice) {
              const allowedNames = await getVoiceNamesForAgentValidation({
                modelName: this.modelName,
                Handler,
                voicesInstance,
                discreteTts: true,
              });
              if (!allowedNames.has(message.voice)) {
                throw new Error(
                  `options.fallback.message.voice ${message.voice} is not a usable TTS voice `
                  + `(the announcement is spoken by a TTS, not by ${this.modelName})`
                  + unreadVoiceListsNote({ modelName: this.modelName, vendor: message.vendor, discreteTts: true }));
              }
            }
            if (message.vendor) {
              const allowedVendors = await getTtsVendorsForAgentValidation({
                modelName: this.modelName,
                Handler,
                voicesInstance,
                discreteTts: true,
              });
              const vendor = String(message.vendor).toLowerCase();
              if (allowedVendors.size && !allowedVendors.has(vendor)) {
                throw new Error(
                  `options.fallback.message.vendor "${message.vendor}" is not a usable TTS vendor `
                  + `(supported: ${[...allowedVendors].sort().join(', ')})`);
              }
            }
          }
        }
        if (this.options?.outboundCallFilter !== undefined && this.options?.outboundCallFilter !== null) {
          // Agent-level allow pattern for outbound destinations (originate + transfer
          //  targets). Reject an unusable pattern at write time rather than failing
          //  closed mid-call. NB on a chargeable (our-carrier) trunk this filter can
          //  only NARROW the trunk's own filter — see lib/outbound-authorisation.js.
          const filterError = validateOutboundCallFilter(this.options.outboundCallFilter);
          if (filterError) {
            throw new Error(`options.${filterError}`);
          }
        }
        if (this.options?.bridgedTransferToAgent !== undefined && this.options?.bridgedTransferToAgent !== null) {
          // Human-to-agent transfers: a map of DTMF sequences (dialled by the
          //  transfer TARGET after a bridged transfer) to the voice agent the
          //  caller should be handed to when that sequence is detected. Values
          //  are an agent UUID string or { agent, includeHistory }; `label:`
          //  shortforms are only legal inside an /agent-sets document and are
          //  resolved to UUIDs (annotated with fromLabel) before save.
          validateBridgedTransferToAgentShape(this.options.bridgedTransferToAgent, {
            hasTransfer: Handler.hasTransfer,
            hasAgentTransfer: Handler.hasAgentTransfer,
            modelName: this.modelName,
          });
        }
        if (this.options?.bridgedTransferTranscribe !== undefined && this.options?.bridgedTransferTranscribe !== null) {
          // Transcription of the human↔human bridged segment after a bridged
          //  transfer: true enables it with defaults, or an object tunes the
          //  gateway-native STT (provider/language apply where the gateway
          //  runs its own STT — voiceblender; the sipbridge topology uses the
          //  agent's configured STT). See docs/call-transfers.md.
          validateBridgedTransferTranscribeShape(this.options.bridgedTransferTranscribe, {
            hasTransfer: Handler.hasTransfer,
            modelName: this.modelName,
          });
        }
        // `formatted` and the Deepgram options; the side blocks check theirs below.
        //  See docs/stt-formatting.md.
        validateSttFormatting(this.options?.stt, 'options.stt');
        if (this.options?.stt?.aux !== undefined && this.options?.stt?.aux !== null) {
          // Auxiliary ("second opinion") STT: a second, independent recognition of
          //  the caller's speech, logged as `user-aux` transaction-log entries next
          //  to the primary `user` ones and metered as `stt-aux` usage. Same shape
          //  as options.stt. Only the workers that can tap the caller's audio
          //  alongside the primary stack (LiveKit, Pipecat) implement it — see
          //  docs/auxiliary-stt.md.
          validateAuxSttShape(this.options.stt.aux, {
            hasAuxStt: Handler.hasAuxStt,
            modelName: this.modelName,
          });
        }
        // Workers clamp to each vendor's own range; see docs/tts-speed.md.
        validateTtsSpeed(this.options?.tts?.speed);
        if (this.options?.tts?.output !== undefined && this.options?.tts?.output !== null) {
          // Output audit STT: an independent recognition of what the agent's
          //  audio actually said, logged as `agent-speech` next to the `agent`
          //  turn the model produced and metered as `stt-output` usage. Same
          //  shape as options.stt. Same workers as the auxiliary STT — see
          //  docs/auxiliary-stt.md.
          validateOutputSttShape(this.options.tts.output, {
            hasOutputStt: Handler.hasOutputStt,
            modelName: this.modelName,
          });
        }
        // Grok voice rows: xAI's reserved function names and server-side tools
        //  in vendorSpecific fail at call time, so they are refused here (docs/grok.md).
        validateXaiVoiceAgent({ modelName: this.modelName, functions: this.functions, options: this.options });
        // ElevenLabs Agents rows: a reserved system-tool name and the platform-owned settings
        //  in vendorSpecific fail at call time, so they are refused here (docs/elevenlabs-agents.md).
        validateElevenLabsAgent({ modelName: this.modelName, functions: this.functions, options: this.options });
        // Decision-kind rows (docs/typesafe-jev.md); options.decision is refused everywhere else.
        validateDecisionAgent({ modelName: this.modelName, functions: this.functions, options: this.options, mcpServers: this.mcpServers });
        const functions = Object.entries(this.functions || {});
        // A GPT-Live agent names its backend text agent with ONE builtin `delegate`
        //  function (docs/gpt-live.md): the session has a single backend, so a
        //  second declaration can only be a mistake.
        const delegates = functions.filter(([, f]) => f?.implementation === 'builtin' && f?.platform === 'delegate');
        if (delegates.length > 1) {
          throw new Error(
            `An agent may declare at most one delegate function (found ${delegates.map(([n, f]) => f.name || n).join(', ')})`);
        }
        return functions.every(([name, func]) => {
          if (func.implementation !== 'builtin')
            return true;
          if (!func.platform || !func.platform?.length) {
            throw new Error(`Builtin function ${name} must specify platform function name to be used`);
          }
          switch (func.platform) {
            case 'hangup':
            case 'metadata':
            case 'transfer':
            case 'transfer_status':
              // These platform functions ride on the telephony/transfer support in the handler
              if (!Handler.hasTransfer) {
                throw new Error(`Model ${this.modelName} does not support transfer, but transfer function was found in functions`);
              }
              break;
            case 'transfer_agent':
              if (!Handler.hasAgentTransfer) {
                throw new Error(`Model ${this.modelName} does not support agent-to-agent transfer, but a transfer_agent function was found in functions`);
              }
              break;
            case 'subagent':
              if (!Handler.hasSubagent) {
                throw new Error(`Model ${this.modelName} does not support subagent invocation, but a subagent function was found in functions`);
              }
              break;
            case 'delegate':
              // Names the backend text agent of a two-layer voice model (GPT-Live):
              //  only rows flagged `delegation` in the model registry run one.
              if (!modelSupportsDelegation(this.modelName)) {
                throw new Error(
                  `Model ${this.modelName} does not delegate to a backend agent, but a delegate function was found in functions `
                  + '(delegate is only valid on models flagged hasDelegation in GET /models, such as pipecat:openai/gpt-live-1 or livekit:openai/gpt-live-1)');
              }
              break;
            case 'transfer_summary':
              // Collects the result of the summaryAgent pre-fired at a
              // bridgedTransferToAgent hand-back (docs/transfer-back-plan.md).
              // Rides on the same capability set as the hand-back itself.
              if (!Handler.hasAgentTransfer || !Handler.hasSubagent) {
                throw new Error(`Model ${this.modelName} does not support hand-back summaries, but a transfer_summary function was found in functions`);
              }
              break;
            case 'send_dtmf':
              // Out-of-band (RFC 4733) DTMF over a SIP call. Only the LiveKit
              // and Pipecat workers can synthesise telephone-event tones; on a
              // WebRTC/browser session the builtin errors at call time.
              if (!Handler.hasDtmf) {
                throw new Error(`Model ${this.modelName} does not support sending DTMF, but a send_dtmf function was found in functions`);
              }
              break;
            case 'result':
              if (agentType !== 'text') {
                throw new Error(`The result platform function is only valid on agents of type "text" (function ${name})`);
              }
              break;
            case 'create_agent_set':
            case 'update_agent_set':
            case 'patch_agent_set':
            case 'list_voices':
            case 'ask_user':
            case 'test_agent':
            case 'request_review':
              // Builder builtins ride the chat-session tool plane; like `result`
              //  they are only meaningful on text agents. Outside a chat session
              //  the set-CRUD builtins fail closed at dispatch and
              //  ask_user/test_agent/request_review yield empty results.
              if (agentType !== 'text') {
                throw new Error(`The ${func.platform} platform function is only valid on agents of type "text" (function ${name})`);
              }
              break;
            default:
              throw new Error(`Unknown platform function: ${func.platform}`);
          }
          switch (func.platform) {
            case 'hangup':
              if (func.input_schema.properties && Object.keys(func.input_schema.properties).length > 0) {
                throw new Error('Hangup function must have no parameters');
              }
              return true;
            case 'metadata':
              if (!func.input_schema.properties
                || Object.keys(func.input_schema.properties).length !== 1
                || !func.input_schema.properties.keys) {
                throw new Error('Metadata function must have a single parameter called "keys"');
              }
              return true;
            case 'transfer':
              if (!func.input_schema.properties || !func.input_schema.properties.number) {
                throw new Error('Transfer function must include a parameter called "number"');
              }
              // Allow optional callerId and operation parameters; only enforce rules for number
              if (func.input_schema.properties.number.source === 'generated') {
                throw new Error('Transfer function "number" parameter cannot be generated, must be either "static" or "metadata"');
              }
              return true;
            case 'transfer_status':
              if (func.input_schema.properties && Object.keys(func.input_schema.properties).length > 0) {
                throw new Error('Transfer_status function must have no parameters');
              }
              return true;
            case 'transfer_agent': {
              validateAgentTarget(name, func);
              const includeHistory = func.input_schema?.properties?.includeHistory;
              if (includeHistory && includeHistory.source !== 'static') {
                throw new Error(`${name}: transfer_agent "includeHistory" parameter must be a static source`);
              }
              return true;
            }
            case 'subagent':
              validateAgentTarget(name, func);
              return true;
            case 'delegate': {
              // Same target rules as subagent (static UUID / label, or metadata;
              //  never generated). The voice model never calls it, so it takes no
              //  other parameters: the backend's inputs are the conversation.
              validateAgentTarget(name, func);
              const extra = Object.keys(func.input_schema?.properties || {}).filter((key) => key !== 'agent');
              if (extra.length) {
                throw new Error(
                  `${name}: delegate function takes only the "agent" parameter (found ${extra.join(', ')})`);
              }
              return true;
            }
            case 'send_dtmf': {
              const digits = func.input_schema?.properties?.digits;
              if (!digits) {
                throw new Error(`Send_dtmf function must include a parameter called "digits" (function ${name})`);
              }
              // Unlike transfer's `number`, the digit string may be `generated`
              // (the LLM enters what it learned in-call, e.g. an IVR selection or
              // account number): sending tones on the existing call is not a
              // redirect, so there is no anti-fraud constraint on the source.
              // When the value is fixed by the agent designer (static), validate
              // the alphabet up-front; generated/metadata values are checked at
              // call time by the worker.
              if (digits.source === 'static' && digits.from !== undefined
                && !/^[0-9*#]+$/.test(String(digits.from))) {
                throw new Error(`Send_dtmf static "digits" may only contain the characters 0-9, * and # (function ${name})`);
              }
              return true;
            }
            case 'result':
              // Any (generated) parameter shape is allowed: it defines the work
              //  product the text agent must produce.
              return true;
            case 'create_agent_set':
            case 'update_agent_set':
            case 'patch_agent_set':
            case 'list_voices':
            case 'ask_user':
            case 'test_agent':
            case 'request_review':
              // Builder builtins: parameter shapes are defined by the chat
              //  session dispatcher, no structural constraints here.
              return true;
          }
        });
      },
    }
  }
);



class Instance extends Model {
  /**
   *
   *
   * @param {string} handler name of the handler plugin
   * @param {string} number phone number to link to this instance ot '*' for any available number
   * @return {string} the number allocated
   * @throws {Error} if no number is available for this handler or any other error occurs
   * @memberof Instance
   */
  async linkNumber(handler, number, organisationId) {
    let where = {
      [Op.or]: [
        { organisationId },
        { organisationId: null }
      ]
    };
    // If we have a number, not a wildcard then we can match reservations
    // or unreserved numbers, but only if our organisation owns them
    // otherwise wildcards only match unreserved numbers
    if (number && number !== '*') {
      // Database numbers are fully qualified E.164 without a '+' so remove it if prepended
      number = number.replace(/^\+/, '');
      where = { ...where, number };
    }
    else {
      // We can only match unreserved numbers owned by us or no organisation
      where = {
        ...where,
        // We can only match numbers which are supported by this handler
        handler,
        // and aren't already in use
        instanceId: { [Op.eq]: null },
        reservation: { [Op.not]: true },
      };
    }
    logger.debug({ where, organisationId }, "linkNumber");
    // Transaction to find a matching number which isn't currently linked
    //  to an instance, and link it to this instance. Needs full isolation
    //  level to ensure we can do an atomic select/update on an unallocated number.
    let allocated = await sequelize.transaction({
      isolationLevel: Transaction.ISOLATION_LEVELS.SERIALIZABLE,
    },
      async transaction => {
        const row = await PhoneNumber.findOne({
          where,
          // The org's own row before a pool row for the same number.
          order: [[sequelize.literal('organisation_id IS NULL'), 'ASC'], ["number", "asc"]],
          transaction
        });
        if (!row) {
          throw new Error(`Not found: no phone number matching ${number} exists for this user/organisation`);
        }
        if (row.handler !== handler) {
          throw new Error(`Not supported: ${row.number} routes to ${row.handler} but this agent uses ${handler}`);
        }
        if (row.instanceId) {
          throw new Error(`In use: number ${row.number} is already linked to instance ${row.instanceId}`);
        }

        await row.update({ instanceId: this.id }, { transaction });
        return row.number;
      });
    return allocated;

  }

  /**
   * Links a phone registration to this instance
   *
   * @param {string} handler name of the handler plugin
   * @param {string} registrationId phone registration ID to link to this instance
   * @param {string} organisationId organisation ID
   * @return {string} the registration ID allocated
   * @throws {Error} if registration is not available for this handler or any other error occurs
   * @memberof Instance
   */
  async linkRegistration(handler, registrationId, organisationId) {
    logger.debug({ registrationId, handler, organisationId }, "linkRegistration");
    // Transaction to find the registration and link it to this instance.
    // Needs full isolation level to ensure we can do an atomic select/update.
    let allocated = await sequelize.transaction({
      isolationLevel: Transaction.ISOLATION_LEVELS.SERIALIZABLE,
    },
      async transaction => {
        const row = await PhoneRegistration.findByPk(registrationId, { transaction });
        if (!row) {
          throw new Error(`Not found: no phone registration with id ${registrationId} exists`);
        }
        if (row.handler !== handler) {
          throw new Error(`Not supported: registration ${registrationId} routes to ${row.handler} but this agent uses ${handler}`);
        }
        if (row.instanceId) {
          throw new Error(`In use: registration ${registrationId} is already linked to instance ${row.instanceId}`);
        }
        // Verify organisation ownership (optional check, but good practice)
        if (row.organisationId && row.organisationId !== organisationId) {
          throw new Error(`Access denied: registration ${registrationId} belongs to a different organisation`);
        }

        await row.update({ instanceId: this.id }, { transaction });
        return row.id;
      });
    return allocated;
  }
}

Instance.init({
  id: {
    type: DataTypes.UUID,
    primaryKey: true,
    defaultValue: DataTypes.UUIDV4
  },
  agentId: {
    type: DataTypes.UUID,
    references: {
      model: 'agents',
      key: 'id'
    },
    required: true
  },
  type: {
    type: DataTypes.ENUM,
    values: ['jambonz', 'ultravox', 'livekit', 'pipecat'],
    required: true
  },
  key: {
    type: DataTypes.STRING
  },
  streamLog: {
    type: DataTypes.BOOLEAN,
    defaultValue: false
  },
  websocket: {
    type: DataTypes.JSONB,
    defaultValue: false
  },
  metadata: {
    type: DataTypes.JSONB,
    defaultValue: {}
  },
  recording: {
    type: DataTypes.JSONB,
    allowNull: true,
    set(value) {
      // Encrypt any user-supplied recording key at rest using CREDENTIALS_KEY.
      try {
        if (value && typeof value === 'object') {
          const key = value.key;
          if (key != null) {
            const toStore =
              typeof key === 'string' && key.startsWith('enc:')
                ? key
                : encryptSecret(key);
            value = {
              ...value,
              key: toStore,
            };
          }
        }
      } catch (e) {
        logger.error(e, 'failed to encrypt Instance.recording.key');
      }
      this.setDataValue('recording', value);
    },
    get() {
      const raw = this.getDataValue('recording');
      if (!raw || typeof raw !== 'object') {
        return raw;
      }
      const storedKey = raw.key;
      if (storedKey == null) {
        return raw;
      }
      try {
        const decryptedKey = decryptSecret(storedKey);
        return {
          ...raw,
          key: decryptedKey,
        };
      } catch (e) {
        logger.error(e, 'failed to decrypt Instance.recording.key');
        return raw;
      }
    },
  },
  agentLimit: {
    type: DataTypes.INTEGER,
    allowNull: true,
    defaultValue: null,
  },
  // Listener-level transfer overrides (docs/transfer-back-plan.md): when set,
  //  each field wholesale-replaces the same-named agent option for every call
  //  on this listener. `label:` references are resolved to UUIDs (with
  //  fromLabel annotations) at activation time, so the stored map is always
  //  UUID-valued like the agent-side option.
  bridgedTransferToAgent: {
    type: DataTypes.JSONB,
    allowNull: true,
  },
  bridgedTransferTranscribe: {
    type: DataTypes.JSONB,
    allowNull: true,
  },
  dtmfTimeout: {
    type: DataTypes.INTEGER,
    allowNull: true,
  },
},
  {
    sequelize,
    timestamps: true,
    underscored: true,
    charset: 'utf8',
    collate: 'utf8_general_ci',
  }
);
Instance.belongsTo(Agent, { foreignKey: 'agentId', onDelete: 'CASCADE' });
Agent.hasMany(Instance, { foreignKey: 'agentId', onDelete: 'CASCADE', as: 'listeners' });


class Call extends Model {
  /**
   * Keep numbering and INSERT in one transaction; managed transactions roll back hook failures and release the lock.
   * See PR #299.
   */
  static async create(values, options = {}) {
    if (options.transaction) return super.create(values, options);
    return sequelize.transaction((transaction) => super.create(values, { ...options, transaction }));
  }

  set streamLog(value) {
    if (value) {
      rememberStreamTarget(this.id, value);
    } else {
      streamIds.delete(this.id);
    }
  }
  static async initIndex() {
    await sequelize.query(`
      WITH numbered_rows AS (
        SELECT id, organisation_id,
          ROW_NUMBER() OVER (PARTITION BY organisation_id ORDER BY created_at) as new_index
        FROM calls 
        WHERE index IS NULL
        ORDER by created_at
      )
      UPDATE calls 
      SET index = numbered_rows.new_index 
      FROM numbered_rows 
      WHERE calls.id = numbered_rows.id`);
  }
  async end(reason, { endedAt } = {}) {
    const call = this;
    // Phase 1: complete the call record. This is the critical write and must NOT
    // be blocked or rolled back by usage/billing processing — a metering or billing
    // failure (e.g. a usage_records schema mismatch) must never leave an incomplete
    // call record.
    // `endedAt` lets a caller with authoritative platform timing (e.g. the Ultravox
    // webhook reporting the real call-end instant) override the default of "now";
    // duration is computed from the call's own startedAt. `reason` is accepted for
    // caller convenience/logging but the recorded status is always 'ended normally'.
    try {
      call.endedAt = endedAt || new Date();
      call.duration =
        call.startedAt && call.endedAt.valueOf() - call.startedAt.valueOf();
      call.live = false;
      call.status = 'ended normally';
      await call.save();
    } finally {
      await agentConcurrencyLimits.releaseCall(call.id).catch((err) => {
        logger.warn(err, 'agent concurrency release on call end');
      });
    }
    // Phase 2: best-effort usage/billing, AFTER the record is durably saved and
    // concurrency released. Fully isolated so any error here cannot propagate into
    // call teardown or leave the record incomplete.
    try {
      await call.recordUsageMinutes();
    } catch (e) {
      logger.warn(e, 'recordUsageMinutes failed after call end (record already saved)');
    }
    // The meters no producer finalises itself, notably subagent tokens.
    // Lazy import: usage.js imports this module.
    try {
      const { finaliseCallUsage } = await import('./usage.js');
      await finaliseCallUsage(call.id, { log: logger });
    } catch (e) {
      logger.warn(e, 'finaliseCallUsage failed after call end (record already saved)');
    }
  }

  /**
   * Classify a leg's audio media/transport from its own caller/called ids:
   * browser/WebRTC legs carry the literal 'WebRTC' sentinel, telephony legs carry
   * E.164 numbers. Each Call row is one leg, so this reflects that leg's egress —
   * provided derived legs (bridge/transfer children) are created with their OWN
   * ids, not the parent's. A pricing dimension for voice rows; NOT in meterKey.
   * @returns {'webrtc'|'telephony'|null}
   */
  static mediaFromIds(callerId, calledId) {
    if (callerId === 'WebRTC' || calledId === 'WebRTC') return 'webrtc';
    if (callerId || calledId) return 'telephony';
    return null;
  }

  /**
   * Mirror this call's billable duration into the usage ledger as a finalised
   * `voice` / `milliseconds` meter, so minute usage lives alongside token and
   * character usage in one table for billing. Best-effort and idempotent: every
   * handler funnels through `Call.end()`, and a metering failure must never break
   * call teardown.
   *
   * @memberof Call
   */
  async recordUsageMinutes() {
    const call = this;
    try {
      if (!call.duration) return;
      const provider = call.platform || null;
      const detail = call.modelName || null;
      // Audio media/transport for this leg's voice row (a pricing dimension),
      // derived from the leg's own ids. NOT part of meterKey.
      // The blind-bridge tail leg (the `telephony:bridged-call` sentinel, emitted
      // by both the LiveKit and Pipecat bridge paths) is definitionally a telephony
      // bridge, but it is created carrying the WebRTC-origin caller/called ids,
      // which mediaFromIds would otherwise misclassify as 'webrtc'. Pin it to
      // telephony so it matches the bridged-call audio-path rate line.
      const media = call.modelName === 'telephony:bridged-call'
        ? 'telephony'
        : Call.mediaFromIds(call.callerId, call.calledId);
      // Destination (carrier) billing gate (Phase D3): a leg carried out on one of
      // OUR public/carrier trunks (Trunk.chargeable) → freeze the dialled number as
      // the anchor the costing resolver longest-prefix-matches against the org's
      // tariff. Everything else — a non-chargeable trunk (customer PBX via a
      // registration B2BUA, a BYO carrier, an inbound trunk) or no outbound trunk at
      // all (WebRTC / REFER) — is not destination-billable. The resolver normalises
      // this raw number using the resolved tariff's own default country.
      let destinationRaw = null;
      if (call.outboundTrunkId && call.calledId) {
        const trunk = await Trunk.findByPk(call.outboundTrunkId, { attributes: ['chargeable'] });
        if (trunk?.chargeable) destinationRaw = call.calledId;
      }
      const meterKey = UsageRecord.meterKey({
        agentId: call.agentId, technology: 'voice', provider, detail, unit: 'milliseconds',
      });
      const [row, created] = await UsageRecord.findOrCreate({
        where: { sessionId: call.id, meterKey },
        defaults: {
          sessionId: call.id, meterKey, callId: call.id,
          organisationId: call.organisationId, userId: call.userId, agentId: call.agentId,
          technology: 'voice', provider, detail, unit: 'milliseconds', media,
          quantity: call.duration, finalised: true,
          ...(destinationRaw ? { metadata: { destinationRaw } } : {}),
        },
      });
      if (!created) {
        await row.update({
          quantity: call.duration, finalised: true, media,
          ...(destinationRaw ? { metadata: { ...(row.metadata || {}), destinationRaw } } : {}),
        });
      }
      // Cost-at-finalisation for the voice/minutes row. Lazy import avoids a
      // database.js <-> rates.js module cycle; costUsageRow is never-throw.
      const { costUsageRow } = await import('./rates.js');
      await costUsageRow(row);
    } catch (e) {
      logger.warn(e, 'failed to record voice usage minute row on call end');
    }
  }

  async start(context = {}) {
    const call = this;
    // Hot-path billing refusal (Phase 5): an org may be hard-blocked
    // (billingBlocked) by the balanceNegative callback or an admin. Refuse the
    // call before reserving concurrency. Reuse the org from context when the
    // handler already loaded it; otherwise one indexed PK lookup.
    const org = context.organisation
      ?? (call.organisationId
        ? await Organisation.findByPk(call.organisationId, { attributes: ['id', 'billingBlocked'] }).catch(() => null)
        : null);
    if (org?.billingBlocked) {
      call.status = 'failed: billing blocked';
      call.live = false;
      await call.save().catch(() => {});
      const err = new Error('Billing blocked for this organisation');
      err.code = 'BILLING_BLOCKED';
      throw err;
    }
    try {
      await agentConcurrencyLimits.reserveForCall(call, context);
    } catch (e) {
      // Preserve concurrency-limit failures on the call row.
      if (e?.code === 'AGENT_CONCURRENCY_LIMIT_EXCEEDED' && e?.scope) {
        call.status = `failed: ${e.scope} concurrency limit`;
        call.live = false;
        await call.save().catch(() => {});
      }
      throw e;
    }
    try {
      call.startedAt = new Date();
      call.live = true;
      call.status = 'in progress';
      await call.save();
    } catch (e) {
      await agentConcurrencyLimits.releaseCall(call.id).catch((err) => {
        logger.warn(err, 'agent concurrency release after failed call start save');
      });
      throw e;
    }
  }

}

Call.init({
  id: {
    type: DataTypes.UUID,
    primaryKey: true,
    defaultValue: DataTypes.UUIDV4
  },
  parentId: {
    type: DataTypes.UUID,
    allowNull: true,
    references: {
      model: 'calls',
      key: 'id'
    }
  },
  instanceId: {
    type: DataTypes.UUID,
    references: {
      model: 'instances',
      key: 'id'
    },
    required: true
  },
  index: {
    type: DataTypes.INTEGER,
    required: false,
    allowNull: true
  },
  metadata: {
    type: DataTypes.JSONB,
    defaultValue: {}
  },
  platform: {
    type: DataTypes.STRING,
    required: false,
  },
  modelName: {
    type: DataTypes.STRING,
    required: false,
  },
  // The real Trunk.id a CARRIED outbound leg egressed on (an originate leg or a
  // telephony:bridged-call child). Null for inbound / WebRTC / REFER transfers /
  // registration-B2BUA egress. Destination (carrier) billing is gated on this:
  // recordUsageMinutes charges only when it is set AND the org does not own it.
  outboundTrunkId: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  options: {
    type: DataTypes.JSONB,
    required: false,
  },
  platformCallId: {
    type: DataTypes.STRING,
    required: false,
  },
  calledId: {
    type: DataTypes.STRING,
    required: true
  },
  callerId: {
    type: DataTypes.STRING,
    required: true
  },
  encryptionKey: {
    type: DataTypes.STRING,
    allowNull: true,
    set(value) {
      const toStore =
        typeof value === 'string' && value.startsWith('enc:')
          ? value
          : encryptSecret(value);
      this.setDataValue('encryptionKey', toStore);
    },
    get() {
      const raw = this.getDataValue('encryptionKey');
      return decryptSecret(raw);
    },
  },
  recordingId: {
    type: DataTypes.STRING,
    allowNull: true
  },
  streamUrl: {
    type: DataTypes.STRING,
  },
  startedAt: {
    type: DataTypes.DATE,
  },
  endedAt: {
    type: DataTypes.DATE
  },
  status: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  live: {
    type: DataTypes.BOOLEAN
  },
  duration: {
    type: DataTypes.INTEGER,
  },
  // Set by DELETE /calls/{callId}: the row stays as the billing record, its
  // caller data is gone, and customer reads leave it out (lib/call-redaction.js).
  redactedAt: {
    type: DataTypes.DATE,
    allowNull: true,
  },
  redactedBy: {
    type: DataTypes.STRING,
    allowNull: true,
  }
},
  {
    sequelize,
    timestamps: true,
    underscored: true,
    charset: 'utf8',
    collate: 'utf8_general_ci',
    hooks: {
      beforeCreate: async (call, options = {}) => {
        // The per-organisation call number is MAX(index) + 1, which two calls
        // starting at once would both compute alike (nothing else orders them,
        // and index has no unique constraint). A transaction-scoped advisory
        // lock keyed on the organisation makes concurrent creates for one
        // organisation queue behind each other's commit, in this process or
        // any other, while calls for other organisations are unaffected. The
        // lock goes with the transaction (Call.create always supplies one),
        // so nothing is left to release.
        const org = call.organisationId == null ? null : String(call.organisationId);
        if (options.transaction) {
          await sequelize.query(
            'SELECT pg_advisory_xact_lock(hashtext(:org))',
            { replacements: { org: org ?? '' }, transaction: options.transaction },
          );
        }
        const [result] = await sequelize.query(
          'SELECT COALESCE(MAX(index), 0) + 1 AS next_index FROM calls WHERE organisation_id = :org',
          { type: sequelize.QueryTypes.SELECT, replacements: { org }, transaction: options.transaction },
        );
        logger.debug({ result }, 'index result');
        call.index = result.next_index;
      },
      afterCreate: async (call, options) => {
        if ((await Instance.findByPk(call.instanceId, options))?.streamLog) {
          logger.debug(`Streaming logs for call ${call.id}`);
          call.streamLog = call.instanceId;
        }
      }
    }
  }
);

Call.belongsTo(Instance, { foreignKey: 'instanceId', onDelete: 'SET NULL' });
Call.belongsTo(Agent, { foreignKey: 'agentId', onDelete: 'SET NULL' });
// Self-referential relationship to track bridged call lineage
Call.belongsTo(Call, { as: 'parent', foreignKey: 'parentId' });
Call.hasMany(Call, { as: 'children', foreignKey: 'parentId' });

class TransactionLog extends Model {
  static async on(id, handler) {
    let tag = 'progress' + id.replace(/-/g, '');
    logger.debug(`Setting up listener for ${tag}`);
    if (handler) {
      listener.notifications.on(tag, async (payload) => {
        // Payload as passed to listener.notify() (see below)
        logger.debug(payload, `Received notification for ${tag}`);
        if (payload.fetch$record) {
          logger.debug(payload, `Fetching record ${payload.fetch$record}`);
          let log = await TransactionLog.findByPk(payload.fetch$record);
          payload = {
            [log.type]: JSON.parse(log.data),
            callId: log.callId
          };
          logger.debug(payload, `Got payload`);
        }
        handler(payload);
      });
      logger.debug(`Waiting for notifications for ${tag}`);

      await listener.listenTo(tag);
    } else {
      // Drop this process's handlers for the channel as well as the LISTEN:
      // a later subscriber to the same instance must not replay to dead ones.
      listener.notifications.removeAllListeners(tag);
      await listener.unlisten(tag);
    }
  }
  static async notify(transactionLog, options) {
    try {
      const notify = await streamTargetFor(transactionLog.callId, options);
      logger.debug({ transactionLog, notify, length: transactionLog?.data?.length }, `Notifying ${transactionLog.callId}`);
      if (notify) {
        let { type, data, callId, updatedAt, isFinal } = transactionLog;
        if (data?.length >= MAX_NOTIFY_DATA) {
          type = 'fetch$record';
          data = transactionLog.id;
        }
        else {
          try {
            data = JSON.parse(transactionLog.data);
          }
          catch (e) {
            data = transactionLog.data;
          }
        }
        logger.debug({ [type]: data }, `Notifying logs progress${notify.replace(/-/g, '')}`);
        if (data) {
          await listener.notify(`progress${notify.replace(/-/g, '')}`, { [type]: data, isFinal, callId, timestamp: updatedAt });
        }
      }
    }
    catch (err) {
      // Fan-out is best-effort: neither the lookup nor the notify may fail the
      // write that carries the transcript.
      logger.warn({ err: err?.message, callId: transactionLog?.callId }, 'transaction log notify skipped');
    }
    return transactionLog;
  }
}

TransactionLog.init({
  callId: {
    type: DataTypes.UUID,
    references: {
      model: 'calls',
      key: 'id'
    },
    required: true
  },
  type: {
    type: DataTypes.ENUM,
    values: ['start', 'hangup', 'goodbye', 'answer', 'inject', 'call', 'call_failed', 'agent', 'user', 'user-aux', 'agent-speech', 'function_calls', 'rest_callout', 'function_results', 'error'],
    required: true
  },
  data: {
    type: DataTypes.JSONB
  },
  isFinal: {
    type: DataTypes.BOOLEAN,
  },
  // Set on the transcript of a call with no agent (lib/pbx/call-records.js). Not a
  // foreign key: `speaker` is the call itself or one of its legs.
  speaker: {
    type: DataTypes.UUID,
  },
  sourceId: {
    type: DataTypes.UUID,
  }
},
  {
    sequelize,
    timestamps: true,
    underscored: true,
    charset: 'utf8',
    collate: 'utf8_general_ci',
    hooks: {
      afterCreate: TransactionLog.notify,
      afterUpdate: TransactionLog.notify
    }
  }
);

TransactionLog.belongsTo(Call, { foreignKey: 'callId', onDelete: 'CASCADE' });

class InvocationLog extends Model {}

InvocationLog.init({
  callId: {
    type: DataTypes.UUID,
    references: {
      model: 'calls',
      key: 'id'
    },
    allowNull: false
  },
  organisationId: {
    type: DataTypes.STRING,
    references: {
      model: 'organisations',
      key: 'id'
    },
    allowNull: true
  },
  userId: {
    type: DataTypes.STRING,
    references: {
      model: 'users',
      key: 'id'
    },
    allowNull: true
  },
  subsystem: {
    type: DataTypes.ENUM,
    values: ['livekit-agent', 'pipecat-agent'],
    allowNull: false,
    defaultValue: 'livekit-agent',
  },
  log: {
    // Stored as a JSONB wrapper that contains compressed payload metadata and data.
    // Example shape: { encoding: 'gzip_base64', data: '<base64-gzip(JSON)>' }
    type: DataTypes.JSONB,
    allowNull: false
  }
},
{
  sequelize,
  timestamps: true,
  underscored: true,
  charset: 'utf8',
  collate: 'utf8_general_ci',
});

class CallRecordingDownload extends Model {}

CallRecordingDownload.init({
  id: {
    type: DataTypes.BIGINT,
    primaryKey: true,
    autoIncrement: true,
  },
  callId: {
    type: DataTypes.UUID,
    allowNull: false,
    references: {
      model: 'calls',
      key: 'id',
    },
  },
  organisationId: {
    type: DataTypes.STRING,
    allowNull: false,
    references: {
      model: 'organisations',
      key: 'id',
    },
  },
  userId: {
    type: DataTypes.STRING,
    allowNull: false,
    references: {
      model: 'users',
      key: 'id',
    },
  },
  downloadedAt: {
    type: DataTypes.DATE,
    allowNull: false,
    defaultValue: DataTypes.NOW,
  },
}, {
  sequelize,
  timestamps: false,
  underscored: true,
  charset: 'utf8',
  collate: 'utf8_general_ci',
});

CallRecordingDownload.belongsTo(Call, { foreignKey: 'callId', onDelete: 'CASCADE' });

/**
 * A single metered unit reading for one agent session — the broad usage ledger
 * that underpins billing. Every row is one (technology, provider, detail, unit)
 * tuple with a cumulative `quantity` for a session: LLM tokens (input/output as
 * separate rows), TTS characters, STT/voice milliseconds, function invocations,
 * etc. `technology`/`unit` are deliberately free-form strings (not enums) so new
 * meters need no migration.
 *
 * Provisional totals are updated in place during a session — keyed on
 * (`sessionId`, `meterKey`) — and `finalised` is flipped true once the count is
 * known to be complete. Phase 1 only captures; a future pricing table joins on
 * (technology, provider, detail, unit) to value the `quantity`.
 *
 * @class UsageRecord
 */
class UsageRecord extends Model {
  /** Deterministic per-session meter discriminator (the upsert key alongside sessionId). */
  static meterKey({ agentId, technology, provider, detail, unit }) {
    return [agentId || '', technology || '', provider || '', detail || '', unit || ''].join('|');
  }
}

UsageRecord.init({
  id: {
    type: DataTypes.BIGINT,
    primaryKey: true,
    autoIncrement: true,
  },
  // Universal session grouping key: the call id for voice sessions, or a
  //  generated uuid for headless text-agent invocations (which have no Call).
  sessionId: {
    type: DataTypes.STRING,
    allowNull: false,
  },
  // Stable discriminator for the meter within a session; (session_id, meter_key)
  //  is unique so provisional flushes update the same row. Computed in
  //  beforeValidate from the tuple below if not explicitly set.
  meterKey: {
    type: DataTypes.STRING,
    allowNull: false,
  },
  callId: {
    type: DataTypes.UUID,
    allowNull: true,
    references: { model: 'calls', key: 'id' },
  },
  organisationId: {
    type: DataTypes.STRING,
    allowNull: true,
    references: { model: 'organisations', key: 'id' },
  },
  userId: {
    type: DataTypes.STRING,
    allowNull: true,
    references: { model: 'users', key: 'id' },
  },
  agentId: {
    type: DataTypes.UUID,
    allowNull: true,
    references: { model: 'agents', key: 'id' },
  },
  // Broad category, e.g. 'llm' | 'tts' | 'stt' | 'voice' | 'function'.
  technology: {
    type: DataTypes.STRING,
    allowNull: false,
  },
  // Vendor, e.g. 'anthropic' | 'openai' | 'google' | 'elevenlabs' | 'deepgram'.
  provider: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  // Detailed model/technology name, e.g. 'claude-opus-4-8' | 'eleven_turbo_v2'.
  detail: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  // Unit of measure, e.g. 'input_tokens' | 'output_tokens' | 'cache_read_tokens'
  //  | 'characters' | 'words' | 'milliseconds' | 'invocations'. Durations are
  //  stored as integer milliseconds so every quantity stays integral.
  unit: {
    type: DataTypes.STRING,
    allowNull: false,
  },
  quantity: {
    type: DataTypes.BIGINT,
    allowNull: false,
    defaultValue: 0,
  },
  finalised: {
    type: DataTypes.BOOLEAN,
    allowNull: false,
    defaultValue: false,
  },
  metadata: {
    type: DataTypes.JSONB,
    allowNull: true,
  },
  // --- Billing (schema v44). Cost is stamped at transaction end (cost-at-write),
  // valued per-row and idempotently. ---
  // Canonical billing instant: the interaction START (Call.startedAt for voice,
  // metadata.startedAt for text). Rates resolve AND /usage period-buckets on this,
  // NOT created_at (which stays immutable audit). Populated at cost time.
  billedAt: {
    type: DataTypes.DATE,
    allowNull: true,
  },
  // Audio media/transport for voice rows: 'webrtc' | 'telephony'. Persisted at
  // write from the leg's OWN egress; a pricing dimension for technology='voice'
  // only. NOT part of meterKey.
  media: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  // Frozen cost of this row in MICRO-PENCE (1e-6 GBP). null until costed / when
  // unmatched or errored (see costStatus). Recomputed+overwritten on finalised
  // reflush; the balance decrement applies (costMicros - appliedCostMicros).
  costMicros: {
    type: DataTypes.BIGINT,
    allowNull: true,
  },
  // The portion of costMicros already settled against Organisation.balance — the
  // delta primitive's second operand, making per-row finalisation + the nightly
  // sweep idempotent. Defaults 0 so a null->numeric balance transition settles
  // the full cost exactly once.
  appliedCostMicros: {
    type: DataTypes.BIGINT,
    allowNull: false,
    defaultValue: 0,
  },
  currency: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  // Which rate card valued this row (name + its startDate) — audit of the frozen cost.
  rateName: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  rateCardStart: {
    type: DataTypes.DATE,
    allowNull: true,
  },
  // Costing outcome (free-form STRING, like technology/unit): 'matched' |
  // 'no_rate' (org has no assigned / covering card) | 'no_line' (no rate line
  // matched) | 'errored' (resolver threw — sweep retries). null = not yet costed.
  costStatus: {
    type: DataTypes.STRING,
    allowNull: true,
  },
}, {
  sequelize,
  timestamps: true,
  underscored: true,
  charset: 'utf8',
  collate: 'utf8_general_ci',
  indexes: [
    { unique: true, fields: ['session_id', 'meter_key'] },
    { fields: ['organisation_id', 'created_at'] },
    { fields: ['user_id', 'created_at'] },
    { fields: ['call_id'] },
    { fields: ['organisation_id', 'billed_at'] },
    { fields: ['cost_status'] },
  ],
  hooks: {
    beforeValidate: (record) => {
      if (!record.meterKey) {
        record.meterKey = UsageRecord.meterKey(record);
      }
    },
  },
});

/**
 * A persisted interactive text-agent chat session (schema v55) — the durable
 * record behind the builder's session history. The in-memory TextChatSession
 * (lib/text-chat.js) creates a row on first attach and best-effort updates it
 * per turn; the id IS the chat session id, so token usage joins directly on
 * usage_records.session_id. `setId` is a plain (un-FK'd) column on purpose:
 * history must survive the set being deleted. `agentId` is a STRING, not a
 * UUID — built-in agents ('builtin:set-builder') chat too.
 *
 * @class ChatSession
 */
class ChatSession extends Model {}

ChatSession.init({
  id: {
    type: DataTypes.UUID,
    primaryKey: true,
  },
  agentId: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  organisationId: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  userId: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  // The agent set the session was working on: seeded from an edit/troubleshoot
  // opener, or stamped at the first save of a new-team session.
  setId: {
    type: DataTypes.UUID,
    allowNull: true,
  },
  // How the session was seeded: 'new' | 'edit' | 'troubleshoot'.
  mode: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  // Display title — the set's name where known.
  title: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  modelName: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  startedAt: {
    type: DataTypes.DATE,
    allowNull: false,
  },
  endedAt: {
    type: DataTypes.DATE,
    allowNull: true,
  },
  // A fresh heartbeat establishes liveness across processes; ended_at alone cannot distinguish active sessions from
  // orphans. NULL legacy heartbeats are not live; see docs/chat-session-ownership.md.
  lastSeenAt: {
    type: DataTypes.DATE,
    allowNull: true,
  },
  turns: {
    type: DataTypes.INTEGER,
    allowNull: false,
    defaultValue: 0,
  },
  // [{ role: 'user'|'agent'|'system', text, at }] — capped by the writer.
  transcript: {
    type: DataTypes.JSONB,
    allowNull: true,
  },
  // The server process currently holding this session in memory
  // (lib/process-id.js), or NULL when no process does: a session that has been
  // opened but not yet attached, or one released for another process to pick
  // up. Every write the owner makes to the row is conditional on this column,
  // so a process that has lost a session to another finds out on its next
  // write and drops it, instead of two processes driving one conversation.
  owner: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  // Everything a process needs to carry this conversation on where another
  // left it (lib/text-chat.js snapshotState): the driver's replayable
  // conversation, a paused interactive ask, frames buffered while no socket
  // was attached, the set being worked on, and before the first attach, the
  // seed the opener supplied. Written at every turn boundary by the owner.
  state: {
    type: DataTypes.JSONB,
    allowNull: true,
  },
  // True for a tenant text agent's own conversation: the row exists only so
  // the live session can move between processes, and is deleted when the
  // session ends. Builder sessions are false and are kept as history.
  ephemeral: {
    type: DataTypes.BOOLEAN,
    allowNull: false,
    defaultValue: false,
  },
  // Lineage: the session this one RESUMED after an interruption (server
  // restart, lapsed re-attach grace). The client re-seeds a fresh session
  // with the prior conversation and names its predecessor here, so the
  // history UI can present a resumed chain as one conversation. Plain
  // (un-FK'd), like setId: history must survive its predecessor's pruning.
  resumedFrom: {
    type: DataTypes.UUID,
    allowNull: true,
  },
},
  {
    sequelize,
    timestamps: true,
    underscored: true,
    indexes: [
      { fields: ['organisation_id', 'set_id'] },
      { fields: ['organisation_id', 'agent_id'] },
      { fields: ['organisation_id', 'started_at'] },
      // The list endpoint scopes by userId OR organisationId then orders by
      // started_at — cover the user side too.
      { fields: ['user_id', 'started_at'] },
    ],
  });

/**
 * Named, date-ranged rate card — the per-component price definitions that value
 * UsageRecords at transaction end (schema v44). Identified by (name, startDate);
 * the effective interval is [startDate, endDate) where a null endDate is open
 * until a later card for the same name supersedes it. `detail` JSONB holds the
 * additive, per-dimension rate lines (audio-path | model | tts | stt). Cards are
 * IMMUTABLE once referenced — a price change is a NEW card with a later startDate,
 * which simply takes over from its own start: same-name cards MAY overlap in time
 * and resolveRateCard picks the greatest start_date <= billedAt (schema v59, and
 * v53 for tariffs). The unique (name, start_date) index is the guard.
 * @class RateCard
 */
class RateCard extends Model {}

RateCard.init({
  id: {
    type: DataTypes.BIGINT,
    primaryKey: true,
    autoIncrement: true,
  },
  // Rate-name an organisation's rateHistory points at, e.g. 'customer-rate-1'.
  name: {
    type: DataTypes.STRING,
    allowNull: false,
  },
  // Effective-from (timestamptz). Resolution is a point-in-[startDate, endDate) test.
  startDate: {
    type: DataTypes.DATE,
    allowNull: false,
  },
  // Effective-to (exclusive); null = open until a later same-name card supersedes.
  endDate: {
    type: DataTypes.DATE,
    allowNull: true,
  },
  currency: {
    type: DataTypes.STRING,
    allowNull: false,
    defaultValue: 'gbp',
  },
  // Additive per-dimension rate lines:
  //   { lines: [ { dim, match:{technology,provider?,detail?,unit?,media?}, unit, priceMicros } ] }
  // The resolver picks the most-specific line WITHIN each dim and SUMs across dims;
  // priceMicros = micro-pence (1e-6 GBP) per the line's `unit`.
  detail: {
    type: DataTypes.JSONB,
    allowNull: false,
    defaultValue: { lines: [] },
  },
  description: {
    type: DataTypes.TEXT,
    allowNull: true,
  },
  // User id (string) of the superAdmin who authored this card; audit only.
  createdBy: {
    type: DataTypes.STRING,
    allowNull: true,
  },
}, {
  sequelize,
  timestamps: true,
  underscored: true,
  charset: 'utf8',
  collate: 'utf8_general_ci',
  indexes: [
    { unique: true, fields: ['name', 'start_date'] },
    { fields: ['name'] },
  ],
});

// Frozen-cost correction invariant: a RateCard is IMMUTABLE once any usage row
// references it (by rateName + rateCardStart at cost time). A price change is a
// NEW card with a later startDate (supersede), never an edit — so the cost frozen
// onto historical rows can never silently move. Cosmetic edits (description /
// createdBy) are still allowed. The nightly sweep re-costs uncosted/errored rows
// against the corrected (superseding) card.
RateCard.addHook('beforeUpdate', async (card) => {
  const pricingFields = ['name', 'startDate', 'endDate', 'currency', 'detail'];
  if (!pricingFields.some((f) => card.changed(f))) return;
  const referenced = await UsageRecord.findOne({
    where: { rateName: card.previous('name'), rateCardStart: card.previous('startDate') },
    attributes: ['id'],
  });
  if (referenced) {
    throw new Error(
      `RateCard "${card.previous('name')}" is immutable once referenced by costed usage; `
      + 'supersede it with a new card (later startDate) instead of editing its pricing.',
    );
  }
});

/**
 * Idempotency ledger for balance top-ups (Phase 3 billing, schema v46). polite-ai's
 * Stripe webhook calls POST /api/organisations/{id}/balance/credit with
 * idempotencyKey = PaymentIntent.id; the UNIQUE constraint on `idempotencyKey`
 * makes a Stripe retry safe — a duplicate insert is rejected, so the same payment
 * credits `Organisation.balance` exactly once. Append-only audit of every credit.
 * @class BalanceCredit
 */
class BalanceCredit extends Model {}

BalanceCredit.init({
  id: {
    type: DataTypes.BIGINT,
    primaryKey: true,
    autoIncrement: true,
  },
  organisationId: {
    type: DataTypes.STRING,
    allowNull: false,
    references: { model: 'organisations', key: 'id' },
  },
  // PaymentIntent.id (or any caller-supplied dedupe key). UNIQUE => idempotent retries.
  idempotencyKey: {
    type: DataTypes.STRING,
    allowNull: false,
  },
  // Amount credited, in MICRO-PENCE (1e-6 GBP) — the unit of Organisation.balance.
  amountMicros: {
    type: DataTypes.BIGINT,
    allowNull: false,
  },
  currency: {
    type: DataTypes.STRING,
    allowNull: false,
    defaultValue: 'gbp',
  },
}, {
  sequelize,
  timestamps: true,
  underscored: true,
  charset: 'utf8',
  collate: 'utf8_general_ci',
  indexes: [
    { unique: true, fields: ['idempotency_key'] },
    { fields: ['organisation_id', 'created_at'] },
  ],
});

/**
 * Destination tariff (Phase D billing) — a named, date-ranged prefix deck for
 * telco-style destination-number call charging. A rate card's `destination`
 * dimension line links to a tariff by NAME; the resolver loads the version
 * effective @billedAt and longest-prefix-matches the carried leg's normalised
 * destination. Like RateCard: per-name non-overlap (EXCLUDE gist) and IMMUTABLE
 * once referenced by costed usage (a price change is a NEW dated tariff).
 * @class Tariff
 */
class Tariff extends Model {}

Tariff.init({
  id: { type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true },
  // Tariff name a rate card's `destination` line references, e.g. 'uk-carrier-2026'.
  name: { type: DataTypes.STRING, allowNull: false },
  startDate: { type: DataTypes.DATE, allowNull: false },
  endDate: { type: DataTypes.DATE, allowNull: true },
  currency: { type: DataTypes.STRING, allowNull: false, defaultValue: 'gbp' },
  // ISO-3166 alpha-2 home country used to normalise LOCAL-format dialled numbers
  // (a leading '0') to international digits before prefix-matching this deck.
  defaultCountry: { type: DataTypes.STRING, allowNull: false, defaultValue: 'GB' },
  // IANA timezone the peak `schedule` is evaluated in (DST-aware), e.g.
  // 'Europe/London'. The call-start instant is converted to this zone's wall clock.
  timezone: { type: DataTypes.STRING, allowNull: false, defaultValue: 'Europe/London' },
  // Per-weekday PEAK window (off-peak = the complement). JSONB:
  //   { mon:{start:'08:00',end:'18:00'}, ..., sat:null, sun:null }
  // A null/absent day = all off-peak; a full-day window (00:00-23:59) = all peak.
  schedule: { type: DataTypes.JSONB, allowNull: false, defaultValue: {} },
  // Flat per-call start cost (micro-pence) assessed on EVERY destination-billed
  // call carried on this tariff, on top of the per-prefix connect fee. May be 0.
  callStartMicros: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
  // Duration rounding granularity (seconds) — our cost-recovery policy rounds each
  // call's billed duration UP to the next multiple. Stored for frozen-cost
  // reproducibility; 6 = "round up to the next 6-second increment".
  roundingSeconds: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 6 },
  description: { type: DataTypes.TEXT, allowNull: true },
  // superAdmin user id who authored this tariff; audit only.
  createdBy: { type: DataTypes.STRING, allowNull: true },
}, {
  sequelize,
  timestamps: true,
  underscored: true,
  charset: 'utf8',
  collate: 'utf8_general_ci',
  indexes: [
    { unique: true, fields: ['name', 'start_date'] },
    { fields: ['name'] },
  ],
});

/**
 * One prefix row of a {@link Tariff} deck: a destination prefix (international
 * digits) priced as a per-call connect fee + a PEAK and an OFF-PEAK per-minute rate
 * (micro-pence; any may be 0; peak==off-peak when a carrier has no time split).
 * Longest-prefix match wins; unique per (tariff, prefix).
 * @class TariffPrefix
 */
class TariffPrefix extends Model {}

TariffPrefix.init({
  id: { type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true },
  tariffId: {
    type: DataTypes.BIGINT,
    allowNull: false,
    references: { model: 'tariffs', key: 'id' },
    onDelete: 'CASCADE',
  },
  // International digits-only prefix, e.g. '447' or '447970'.
  prefix: { type: DataTypes.STRING, allowNull: false },
  // One-time per-call connection fee, micro-pence (1e-6 GBP).
  connectMicros: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
  // Peak per-minute rate, micro-pence (applies inside the tariff schedule's peak window).
  peakPerMinuteMicros: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
  // Off-peak per-minute rate, micro-pence (all other times).
  offPeakPerMinuteMicros: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
  // Minimum CARRIER charge for a call to this prefix, micro-pence — a floor on
  // (connect + per-minute × duration). May be 0.
  minimumMicros: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
  // Optional human label, e.g. 'UK Mobile'.
  label: { type: DataTypes.STRING, allowNull: true },
}, {
  sequelize,
  timestamps: true,
  underscored: true,
  charset: 'utf8',
  collate: 'utf8_general_ci',
  indexes: [
    { unique: true, fields: ['tariff_id', 'prefix'] },
  ],
});

Tariff.hasMany(TariffPrefix, { as: 'prefixes', foreignKey: 'tariffId', onDelete: 'CASCADE' });
TariffPrefix.belongsTo(Tariff, { foreignKey: 'tariffId' });

// Frozen-cost invariant (mirrors RateCard): a Tariff is IMMUTABLE once a costed
// usage row's breakdown references it (by tariff name + startDate). Editing it
// would move historical destination cost — supersede with a new dated tariff
// instead. Guards the HEADER pricing fields; prefix-deck edits are gated at the
// CRUD layer (isTariffReferenced) since they live in the child table.
Tariff.addHook('beforeUpdate', async (tariff) => {
  const pricingFields = ['name', 'startDate', 'endDate', 'currency', 'defaultCountry', 'timezone', 'schedule', 'callStartMicros', 'roundingSeconds'];
  if (!pricingFields.some((f) => tariff.changed(f))) return;
  const { Op: SeqOp } = sequelize.Sequelize;
  const prevStart = tariff.previous('startDate');
  const startIso = (prevStart instanceof Date ? prevStart : new Date(prevStart)).toISOString();
  const referenced = await UsageRecord.findOne({
    where: { metadata: { [SeqOp.contains]: { costBreakdown: [{ tariff: tariff.previous('name'), tariffStart: startIso }] } } },
    attributes: ['id'],
  });
  if (referenced) {
    throw new Error(
      `Tariff "${tariff.previous('name')}" is immutable once referenced by costed usage; `
      + 'supersede it with a new tariff (later startDate) instead of editing it.',
    );
  }
});

class PhoneNumber extends Model {
  // A row sent whole, as the workers' routes send it, does not show the
  // emergency address record. Only lib/emergency-records.js gives that, to
  // the one key that may read it. A row included in another row's query is
  // not sent through here: such an include must name its `attributes`.
  toJSON() {
    const json = super.toJSON();
    for (const key of Object.keys(json)) {
      if (/^emergency(Record|Address)/.test(key)) delete json[key];
    }
    return json;
  }
}

PhoneNumber.init({
  // Surrogate key. The number used to be the primary key, which made a number
  // unique across the whole platform; identity is now (number, organisation)
  // — see the indexes below and schema note 61. Nothing public reads this id.
  id: {
    type: DataTypes.UUID,
    defaultValue: DataTypes.UUIDV4,
    primaryKey: true,
  },
  number: {
    type: DataTypes.STRING,
    allowNull: false,
    required: true
  },
  handler: {
    type: DataTypes.STRING,
    enum: ['livekit', 'jambonz', 'pipecat'],
    required: true
  },
  reservation: {
    type: DataTypes.BOOLEAN,
    defaultValue: false
  },
  outbound: {
    type: DataTypes.BOOLEAN,
    defaultValue: false
  },
  provisioned: {
    type: DataTypes.BOOLEAN,
    defaultValue: false
  },
  aplisayId: {
    type: DataTypes.STRING,
    required: false
  },
  callReceived: {
    type: DataTypes.DATE,
    allowNull: true
  },
  // The extension this number rings. Set together with handler 'pbx'.
  extensionId: {
    type: DataTypes.UUID,
    allowNull: true,
    references: { model: 'extensions', key: 'id' },
    onDelete: 'RESTRICT'
  },
  // 'organisation' | 'own' | 'carrier'
  emergencyAddressMode: {
    type: DataTypes.STRING(16),
    allowNull: true
  },
  emergencyAddress: {
    type: DataTypes.JSONB,
    allowNull: true
  },
  emergencyRecordState: {
    type: DataTypes.STRING(16),
    allowNull: true
  },
  emergencyRecordReason: {
    type: DataTypes.TEXT,
    allowNull: true
  },
  emergencyRecordUpdatedAt: {
    type: DataTypes.DATE,
    allowNull: true
  },
  // The rest of the record at the carrier (lib/emergency-records.js).
  // What the carrier last took, with the same keys as the address.
  emergencyRecordSent: {
    type: DataTypes.JSONB,
    allowNull: true
  },
  emergencyRecordCode: {
    type: DataTypes.INTEGER,
    allowNull: true
  },
  emergencyRecordSubmittedAt: {
    type: DataTypes.DATE,
    allowNull: true
  },
  emergencyRecordCheckedAt: {
    type: DataTypes.DATE,
    allowNull: true
  },
  // When the state last changed to its present value.
  emergencyRecordStateSince: {
    type: DataTypes.DATE,
    allowNull: true
  },
  // Why the address in force is not at the carrier. Null when it is.
  emergencyRecordError: {
    type: DataTypes.TEXT,
    allowNull: true
  },
  emergencyRecordErrorAt: {
    type: DataTypes.DATE,
    allowNull: true
  },
  // A claim for one send: its end, and the version its holder must name.
  emergencyRecordClaimedUntil: {
    type: DataTypes.DATE,
    allowNull: true
  },
  emergencyRecordClaimVersion: {
    type: DataTypes.STRING(64),
    allowNull: true
  }
},
  {
    sequelize,
    timestamps: true,
    underscored: true,
    charset: 'utf8',
    collate: 'utf8_general_ci',
    validate: {
      // A number rings an extension or an agent, never both.
      extensionOrAgent() {
        if (this.extensionId && this.instanceId) {
          throw new Error('A number cannot ring an extension and an agent');
        }
      }
    },
    // Names match migratePhoneNumbersIdentity(), so a fresh database gets them
    // from sync and an existing one from the migration, idempotently by name.
    indexes: [
      // An organisation holds a number once.
      { name: 'phone_numbers_number_organisation', unique: true, fields: ['number', 'organisation_id'] },
      // The unallocated pool (no organisation) holds a number once. A plain
      // unique index treats NULLs as distinct, which is the one case that must
      // not be allowed to duplicate.
      { name: 'phone_numbers_number_pool', unique: true, fields: ['number'], where: { organisation_id: null } },
      // A trunk carries a number once. Inbound routing keys on (number, trunk)
      // and chargeable carrier trunks are shared across organisations, so the
      // organisation index alone would let two orgs both hold a number there.
      { name: 'phone_numbers_number_trunk', unique: true, fields: ['number', 'aplisay_id'] },
      { name: 'phone_numbers_extension', fields: ['extension_id'], where: { extension_id: { [Op.ne]: null } } },
    ],
    hooks: {
      // A number attached to an agent does not change hands. The attachment
      // was made by the organisation that holds the number, and moving the
      // row under it would leave one organisation's calls answered by
      // another's agent. Every path that moves a number goes through an
      // instance update (bulk updates skip instance hooks by design), so this
      // is the backstop for the API's own check, not a replacement for it.
      beforeUpdate(row) {
        if (row.changed('organisationId') && (row.previous('instanceId') || row.instanceId)) {
          const err = new Error('A number attached to an agent cannot move between organisations; detach it first');
          err.code = 'number_in_use';
          throw err;
        }
        // The emergency address record is the record of the organisation that
        // held the number. A new holder starts with none: no state, nothing
        // sent, and not the last holder's own address.
        if (row.changed('organisationId')) {
          const have = row.constructor.getAttributes();
          for (const attribute of Object.keys(have)) {
            if (/^emergency(Record|Address)/.test(attribute)) row.set(attribute, null);
          }
        }
      },
    },
  }
);

PhoneNumber.belongsTo(Instance, { foreignKey: 'instanceId', onDelete: 'SET NULL' });
PhoneNumber.belongsTo(Call, { foreignKey: 'callId', onDelete: 'SET NULL' });
Instance.hasOne(PhoneNumber, { foreignKey: 'instanceId', onDelete: 'SET NULL', as: 'number' });




// Registration-based endpoints (non-DDI)
const PhoneRegistration = initPhoneRegistration(sequelize, DataTypes);
const B2buaNode = initB2buaNode(sequelize, DataTypes);
const NumberReservation = initNumberReservation(sequelize, DataTypes);
const CustomVoice = initCustomVoice(sequelize, DataTypes);

// The phone system directory. Tenancy is by `organisationId` on every table.
const DirectoryEntry = initDirectoryEntry(sequelize, DataTypes);
const Extension = initExtension(sequelize, DataTypes);
const ExtensionMember = initExtensionMember(sequelize, DataTypes);
const Device = initDevice(sequelize, DataTypes);
const DeviceFetchLog = initDeviceFetchLog(sequelize, DataTypes);
const Phone = initPhone(sequelize, DataTypes);
const PhonePerson = initPhonePerson(sequelize, DataTypes);
const PhoneRule = initPhoneRule(sequelize, DataTypes);
const Line = initLine(sequelize, DataTypes);
const PhoneChange = initPhoneChange(sequelize, DataTypes);
const CallEvent = initCallEvent(sequelize, DataTypes);
const Brand = initBrand(sequelize, DataTypes);
const OutboundEvent = initOutboundEvent(sequelize, DataTypes);

Extension.belongsTo(DirectoryEntry, { as: 'entry', foreignKey: 'entryId' });
DirectoryEntry.hasOne(Extension, { as: 'extension', foreignKey: 'entryId' });
ExtensionMember.belongsTo(Extension, { as: 'extension', foreignKey: 'extensionId' });
Extension.hasMany(ExtensionMember, { as: 'members', foreignKey: 'extensionId' });
ExtensionMember.belongsTo(DirectoryEntry, { as: 'entry', foreignKey: 'entryId' });
Phone.belongsTo(Device, { as: 'device', foreignKey: 'deviceId' });
PhonePerson.belongsTo(Phone, { as: 'phone', foreignKey: 'phoneId' });
Phone.hasMany(PhonePerson, { as: 'people', foreignKey: 'phoneId' });
PhonePerson.belongsTo(DirectoryEntry, { as: 'entry', foreignKey: 'entryId' });
PhoneRule.belongsTo(Phone, { as: 'phone', foreignKey: 'phoneId' });
Line.belongsTo(Phone, { as: 'phone', foreignKey: 'phoneId' });
Phone.hasMany(Line, { as: 'lines', foreignKey: 'phoneId' });
Line.belongsTo(Extension, { as: 'extension', foreignKey: 'extensionId' });
Line.belongsTo(PhoneRegistration, { as: 'endpoint', foreignKey: 'endpointId' });
PhoneChange.belongsTo(Phone, { as: 'phone', foreignKey: 'phoneId' });
PhoneNumber.belongsTo(Extension, { as: 'extension', foreignKey: 'extensionId' });
CallEvent.belongsTo(Call, { foreignKey: 'callId', onDelete: 'CASCADE' });


class User extends Model {
  static cachedUsers = new Map();

  static async import(user) {
    if (User.cachedUsers.has(user.id)) {
      return User.cachedUsers.get(user.id);
    }
    else {
      try {
        logger.info({ user }, 'importing');
        let { id, name, email, emailVerified, phone, phoneVerified, picture } = user;
        // better-auth matches email by exact value, and stores it lowercased.
        email = typeof email === 'string' ? email.toLowerCase() : email;
        // A Firebase decoded token names it email_verified.
        emailVerified = emailVerified ?? user.email_verified;
        const exists = await User.findByPk(id);
        const activate = (!exists || exists.status === 'provisional') ? { status: 'active' } : {};
        // Anti-clobber (parallel-auth phase, hardening item D): a Firebase login must
        // never overwrite a BETTER-AUTH-owned row's identity (name/email/emailVerified/
        // picture/role/signupMethod) — only heal its status. For a Firebase-owned /
        // legacy row we still refresh those from the token (which also populates
        // email_verified for the BA social-link bridge) and default role 'owner' on insert.
        const baOwned = exists && exists.signupMethod === 'better-auth';
        const fields = baOwned
          ? { id, ...activate }
          : { id, name, email, emailVerified, phone, phoneVerified, picture, signupMethod: 'firebase', ...(exists ? {} : { role: 'owner' }), ...activate };
        let [updatedUser,] = await User.upsert(fields);
        return updatedUser;
      } catch (e) {
        logger.error(e, `Can't upsert ${user.name}`);
      }
    }
  }

  /**
   * Atomically move this user to a different organisation (or to none with
   * `null`). Single-org affiliation is intentional — a user belongs to one
   * organisation at a time — but the change is wrapped in a transaction so
   * future multi-step checks (seat limits, membership validation) stay atomic.
   *
   * @param {string|null} organisationId
   * @return {Promise<User>} the saved user
   * @memberof User
   */
  async changeOrganisation(organisationId) {
    return sequelize.transaction(async (transaction) => {
      this.organisationId = organisationId;
      await this.save({ transaction });
      User.cachedUsers.delete(this.id);
      return this;
    });
  }

}

User.init({
  id: {
    type: DataTypes.STRING,
    primaryKey: true,
    required: true
  },
  name: {
    type: DataTypes.STRING,
    required: true
  },
  email: {
    type: DataTypes.STRING,
    required: true
  },
  emailVerified: {
    type: DataTypes.BOOLEAN,
    required: true
  },
  phone: {
    type: DataTypes.STRING,
    required: true
  },
  phoneVerified: {
    type: DataTypes.BOOLEAN,
    required: true
  },
  picture: {
    type: DataTypes.TEXT,
    required: true
  },
  // RBAC named role. Was legacy JSONB {admin,join} (enforced nowhere); migrated
  // in place to STRING on the 42->43 upgrade (see migrateUsersRoleToString).
  // Resolved to action statements + model-prefix defaults by lib/auth/permissions.js.
  role: {
    type: DataTypes.STRING,
    allowNull: false,
    defaultValue: 'owner',
  },
  // Additive per-user permission overrides ({resource:[actions]}), unioned on top
  // of the named role and the organisation baseline (R2).
  permissions: {
    type: DataTypes.JSONB,
    allowNull: true,
  },
  // Per-user model-access allow-list (prefix strings, e.g. ['text:']). Unioned
  // with the org baseline + role defaults by lib/auth/model-access.js;
  // null/[] = no extra restriction.
  allowedModels: {
    type: DataTypes.JSONB,
    allowNull: true,
  },
  // Per-user billing rate override (Phase 5): same shape as Organisation.rateHistory
  // ([{name, startDate}]). When present and covering the usage row's billedAt, the
  // costing resolver uses THIS instead of the org's rate — so a single user can be
  // priced differently. null = fall back to the organisation's rate.
  rateHistory: {
    type: DataTypes.JSONB,
    allowNull: true,
  },
  agentLimit: {
    type: DataTypes.INTEGER,
    allowNull: true,
    defaultValue: null,
  },
  // Which auth provider created this row: 'firebase' | 'better-auth'. Lets us
  // tell the two apart during the parallel-auth phase. Better-Auth inserts get
  // 'better-auth' via a Postgres column default (see setColumnDefault on boot).
  signupMethod: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  status: {
    type: DataTypes.ENUM('provisional', 'active', 'suspended', 'deactivated'),
    allowNull: false,
    defaultValue: 'provisional',
  },
  banned: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  banReason: { type: DataTypes.STRING, allowNull: true },
  banExpires: { type: DataTypes.DATE, allowNull: true },
},
  {
    sequelize,
    timestamps: true,
    underscored: true,
    charset: 'utf8',
    collate: 'utf8_general_ci',
  }
);


class Organisation extends Model {

}

Organisation.init({
  id: {
    type: DataTypes.STRING,
    primaryKey: true,
    required: true
  },
  name: {
    type: DataTypes.STRING,
    required: true
  },
  agentLimit: {
    type: DataTypes.INTEGER,
    allowNull: true,
    defaultValue: null,
  },
  // Max numbers this org may hold on trunks it does not own (chargeable carrier
  // trunks shared into the org — the trunk⇄org join means "usable by", so
  // trunk.chargeable is the not-owned case). Enforced at phone-endpoint
  // creation. null = unlimited (same semantics as agentLimit).
  chargeableNumberLimit: {
    type: DataTypes.INTEGER,
    allowNull: true,
    defaultValue: 3,
  },
  // Max custom voices (docs/custom-voices.md). A platform spend policy like
  // chargeableNumberLimit: OpenAI caps voices per OpenAI organisation, which every
  // customer shares. null = unlimited.
  customVoiceLimit: {
    type: DataTypes.INTEGER,
    allowNull: true,
    defaultValue: 3,
  },
  status: {
    type: DataTypes.ENUM('provisional', 'active', 'suspended', 'deactivated'),
    allowNull: false,
    defaultValue: 'active',
  },
  // RBAC baseline for every member of this org (R2). A user's effective perms
  // are the UNION of this baseline and their own role/permissions — org is the
  // floor; users can only ADD. Nullable: no baseline named role by default.
  role: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  permissions: {
    type: DataTypes.JSONB,
    allowNull: true,
  },
  // Baseline model-access allow-list shared by the whole org (prefix strings).
  allowedModels: {
    type: DataTypes.JSONB,
    allowNull: true,
  },
  // --- Billing (schema v44) ---
  // Ordered rate-name history: [{ name, startDate }] (ISO string / epoch ms).
  // Resolution = the entry with the greatest startDate <= the usage row's
  // billedAt. Structural validation + covering-card checks live in the
  // rate-assignment API (Phase 3); no model hook is added here.
  rateHistory: {
    type: DataTypes.JSONB,
    allowNull: true,
  },
  // Authoritative spendable-funds balance in MICRO-PENCE (1e-6 GBP). null =
  // balance NOT tracked (postpaid/unlimited). When numeric, decremented per
  // costed usage row via the delta primitive (lib/rates settle()). Hot-path
  // refusal is NOT enforced in v1 (see billingBlocked).
  balance: {
    type: DataTypes.BIGINT,
    allowNull: true,
    defaultValue: null,
  },
  // Frontend-configured billing automation (low/negative-balance callback URLs +
  // thresholds). DESIGN-ONLY in v1 (callbacks not yet fired).
  billingConfig: {
    type: DataTypes.JSONB,
    allowNull: true,
  },
  // Hard billing block: when true, Call.start() refuses new transactions — the
  // purpose-named lever the balanceNegative callback drives. DESIGN-ONLY in v1
  // (column present; enforcement deferred to phase 5).
  billingBlocked: {
    type: DataTypes.BOOLEAN,
    allowNull: false,
    defaultValue: false,
  },
  // --- Phone system (schema v73) ---
  // An array of capability names. Read it through hasCapability (lib/capabilities.js).
  capabilities: {
    type: DataTypes.JSONB,
    allowNull: false,
    defaultValue: [],
  },
  // The default emergency address for the organisation's numbers.
  address: {
    type: DataTypes.JSONB,
    allowNull: true,
  },
  // E.164 of one of the organisation's numbers, shown on calls from an extension with no number of its own.
  mainNumber: {
    type: DataTypes.STRING(16),
    allowNull: true,
  },
  busyStatusVisible: {
    type: DataTypes.BOOLEAN,
    allowNull: false,
    defaultValue: true,
  },
  outboundPolicy: {
    type: DataTypes.JSONB,
    allowNull: true,
  },
  // --- Brands (schema v74) ---
  // Set when the organisation is created, from the creating key's brand or by a
  // platform operator. No route changes it afterwards.
  brand: {
    type: DataTypes.STRING(32),
    allowNull: true,
  },
  // --- Extension charge (schema v79) ---
  // When a monthly extension charge was first drawn while the balance was below
  // zero. Cleared when the balance is back at zero or above. After 30 days the
  // organisation's phones stop taking calls (lib/extension-charge.js).
  chargeUnpaidSince: {
    type: DataTypes.DATE,
    allowNull: true,
  },
},
  {
    sequelize,
    timestamps: true,
    underscored: true,
    charset: 'utf8',
    collate: 'utf8_general_ci',
    indexes: [{ name: 'organisations_brand', fields: ['brand'] }],
  });

class CallConcurrency extends Model {}

CallConcurrency.init(
  {
    callId: {
      type: DataTypes.UUID,
      primaryKey: true,
      allowNull: false,
      references: { model: 'calls', key: 'id' },
      onDelete: 'CASCADE',
    },
    instanceId: {
      type: DataTypes.UUID,
      allowNull: false,
      references: { model: 'instances', key: 'id' },
      onDelete: 'CASCADE',
    },
    userId: {
      type: DataTypes.STRING,
      allowNull: false,
      references: { model: 'users', key: 'id' },
      onDelete: 'CASCADE',
    },
    organisationId: {
      type: DataTypes.STRING,
      allowNull: true,
      references: { model: 'organisations', key: 'id' },
      onDelete: 'CASCADE',
    },
  },
  {
    sequelize,
    modelName: 'CallConcurrency',
    tableName: 'call_concurrency',
    timestamps: true,
    underscored: true,
    charset: 'utf8',
    collate: 'utf8_general_ci',
  },
);


class AuthKey extends Model {
  static cacheTime = 60 * 1000;
  static negativeCacheTime = 10 * 1000;
  static cachedKeys = new Map();
  static async verify(key) {
    if (AuthKey.cachedKeys.has(key)) {
      let { user, expiry } = AuthKey.cachedKeys.get(key);
      if (expiry < Date.now()) {
        AuthKey.cachedKeys.delete(key);
      }
      else {
        return { user, expiry };
      }
    }
    let authKey = await AuthKey.findOne({ where: { key }, include: [User] });
    if (authKey && authKey.User) {
      // Do NOT clobber User.role with the legacy JSONB roleRestriction — role is
      // now an RBAC STRING. Stash it for a future per-key permission intersection
      // (migration plan §4.6); today an AuthKey inherits its owner's permissions.
      authKey.roleRestriction && (authKey.User._roleRestriction = authKey.roleRestriction);
      authKey.brand && (authKey.User._brand = authKey.brand);
      let expiry = new Date((new Date()).getTime() + AuthKey.cacheTime);
      AuthKey.cachedKeys.set(key, { user: authKey.User, expiry });
      return { user: authKey.User, expiry };
    }
    else {
      AuthKey.cachedKeys.set(key, { negative: true, expiry: new Date((new Date()).getTime() + AuthKey.negativeCacheTime) });
      return false;
    }
  }

}


AuthKey.init({
  key: {
    type: DataTypes.STRING,
    primaryKey: true,
    required: true
  },
  roleRestriction: {
    type: DataTypes.JSONB,
    required: true
  },
  expires: {
    type: DataTypes.DATE,
    required: true
  },
  // A service key of one brand reaches only that brand's organisations (lib/brands.js).
  brand: {
    type: DataTypes.STRING(32),
    allowNull: true,
  },
},
  {
    sequelize,
    timestamps: true,
    underscored: true,
    charset: 'utf8',
    collate: 'utf8_general_ci',
  });

User.belongsTo(Organisation, { onDelete: 'CASCADE', foreignKey: 'organisationId' });
Organisation.hasMany(User, { onDelete: 'CASCADE', foreignKey: 'organisationId' });

PhoneNumber.belongsTo(Organisation, { foreignKey: 'organisationId', onDelete: 'SET NULL' });
PhoneRegistration.belongsTo(Organisation, { foreignKey: 'organisationId', onDelete: 'SET NULL' });

PhoneRegistration.belongsTo(Instance, { foreignKey: 'instanceId', onDelete: 'SET NULL' });
Instance.hasOne(PhoneRegistration, { foreignKey: 'instanceId', onDelete: 'SET NULL', as: 'registration' });

Agent.belongsTo(Organisation, { onDelete: 'CASCADE', foreignKey: 'organisationId' });
Organisation.hasMany(Agent, { onDelete: 'CASCADE', foreignKey: 'organisationId' });

Agent.belongsTo(AgentSet, { onDelete: 'CASCADE', foreignKey: 'agentSetId' });
AgentSet.hasMany(Agent, { onDelete: 'CASCADE', foreignKey: 'agentSetId', as: 'agents' });

AgentSet.belongsTo(Organisation, { onDelete: 'CASCADE', foreignKey: 'organisationId' });
Organisation.hasMany(AgentSet, { onDelete: 'CASCADE', foreignKey: 'organisationId' });

AgentSet.belongsTo(User, { onDelete: 'CASCADE', foreignKey: 'userId' });
User.hasMany(AgentSet, { onDelete: 'CASCADE', foreignKey: 'userId' });

Instance.belongsTo(Organisation, { onDelete: 'CASCADE', foreignKey: 'organisationId' });
Organisation.hasMany(Instance, { onDelete: 'CASCADE', foreignKey: 'organisationId' });

Call.belongsTo(Organisation, { onDelete: 'CASCADE', foreignKey: 'organisationId' });
Organisation.hasMany(Call, { onDelete: 'CASCADE', foreignKey: 'organisationId' });

TransactionLog.belongsTo(Organisation, { onDelete: 'CASCADE', foreignKey: 'organisationId' });
Organisation.hasMany(TransactionLog, { onDelete: 'CASCADE', foreignKey: 'organisationId' });

InvocationLog.belongsTo(Call, { foreignKey: 'callId', onDelete: 'CASCADE' });
InvocationLog.belongsTo(Organisation, { foreignKey: 'organisationId', onDelete: 'SET NULL' });
InvocationLog.belongsTo(User, { foreignKey: 'userId', onDelete: 'SET NULL' });
Call.hasMany(InvocationLog, { foreignKey: 'callId', as: 'invocationLogs' });

UsageRecord.belongsTo(Call, { foreignKey: 'callId', onDelete: 'CASCADE' });
Call.hasMany(UsageRecord, { foreignKey: 'callId', as: 'usageRecords' });
UsageRecord.belongsTo(Organisation, { foreignKey: 'organisationId', onDelete: 'SET NULL' });
Organisation.hasMany(UsageRecord, { foreignKey: 'organisationId' });
UsageRecord.belongsTo(User, { foreignKey: 'userId', onDelete: 'SET NULL' });
User.hasMany(UsageRecord, { foreignKey: 'userId' });
UsageRecord.belongsTo(Agent, { foreignKey: 'agentId', onDelete: 'SET NULL' });
Agent.hasMany(UsageRecord, { foreignKey: 'agentId' });


AuthKey.belongsTo(User, { onDelete: 'CASCADE', foreignKey: 'userId' });
User.hasMany(AuthKey, { onDelete: 'CASCADE', foreignKey: 'userId' });

Agent.belongsTo(User, { onDelete: 'CASCADE', foreignKey: 'userId' });
User.hasMany(Agent, { onDelete: 'CASCADE', foreignKey: 'userId' });

Instance.belongsTo(Agent, { onDelete: 'CASCADE', foreignKey: 'agentId' });
Agent.hasMany(Instance, { onDelete: 'CASCADE', foreignKey: 'agentId' });

Instance.belongsTo(User, { onDelete: 'CASCADE', foreignKey: 'userId' });
User.hasMany(Instance, { onDelete: 'CASCADE', foreignKey: 'userId' });

Call.belongsTo(User, { onDelete: 'CASCADE', foreignKey: 'userId' });
User.hasMany(Call, { onDelete: 'CASCADE', foreignKey: 'userId' });

TransactionLog.belongsTo(User, { onDelete: 'CASCADE', foreignKey: 'userId' });
User.hasMany(TransactionLog, { onDelete: 'CASCADE', foreignKey: 'userId' });

// Trunks available for endpoints
class Trunk extends Model {}

Trunk.init({
  id: {
    type: DataTypes.STRING,
    primaryKey: true,
    allowNull: false
  },
  name: {
    type: DataTypes.STRING,
    allowNull: true
  },
  handler: {
    type: DataTypes.STRING,
    allowNull: true
  },
  outbound: {
    type: DataTypes.BOOLEAN,
    defaultValue: false
  },
  // Destination billing (Phase D3): true = one of our public/carrier trunks whose
  // outbound minutes WE pay for, so calls carried out on it are destination-charged
  // to the org. False (default) = not our cost — a customer's own PBX via a
  // registration B2BUA, a BYO carrier, or an inbound trunk. Positively configured by
  // an admin; only the one/two real public trunks are ever set true.
  chargeable: {
    type: DataTypes.BOOLEAN,
    allowNull: false,
    defaultValue: false
  },
  // Operator allow-pattern for outbound destinations carried on this trunk, applied
  // to the canonical `+E.164` form of the dialled number. On a `chargeable` trunk this
  // is AUTHORITATIVE: an agent's own `options.outboundCallFilter` can only narrow it,
  // never widen it, because the tenant does not get to choose which destinations we
  // pay a carrier for (see lib/outbound-authorisation.js). Null = the UK geographic /
  // mobile default. Ignored on non-chargeable trunks (customer PBX / BYO carrier),
  // where the agent's own filter remains authoritative as it always has been.
  outboundCallFilter: {
    type: DataTypes.STRING(512),
    allowNull: true,
    defaultValue: null,
    validate: {
      isUsableRegExp(value) {
        const error = validateOutboundCallFilter(value);
        if (error) throw new Error(error);
      }
    }
  },
  flags: {
    type: DataTypes.JSONB,
    allowNull: true,
    defaultValue: null
  }
}, {
  sequelize,
  timestamps: true,
  underscored: true,
  charset: 'utf8',
  collate: 'utf8_general_ci',
});

class TrunkOrganisation extends Model {}

TrunkOrganisation.init({
  trunkId: {
    type: DataTypes.STRING,
    primaryKey: true,
    references: {
      model: 'trunks',
      key: 'id'
    },
    onDelete: 'CASCADE',
    onUpdate: 'CASCADE'
  },
  organisationId: {
    type: DataTypes.STRING,
    primaryKey: true,
    references: {
      model: 'organisations',
      key: 'id'
    },

    onDelete: 'CASCADE',
    onUpdate: 'CASCADE'
  }
}, {
  sequelize,
  timestamps: true,
  underscored: true,
  charset: 'utf8',
  collate: 'utf8_general_ci',
});

Organisation.belongsToMany(Trunk, { through: TrunkOrganisation});
Trunk.belongsToMany(Organisation, { through: TrunkOrganisation});

// PhoneNumber to Trunk association (via aplisayId)
PhoneNumber.belongsTo(Trunk, { foreignKey: 'aplisayId', targetKey: 'id', as: 'Trunk', onDelete: 'SET NULL' });
Trunk.hasMany(PhoneNumber, { foreignKey: 'aplisayId', sourceKey: 'id', as: 'PhoneNumbers' });
// A registration trunk: the registration owns a trunks row that numbers attach
// to. Deleting the trunk row detaches the registration rather than deleting it.
PhoneRegistration.belongsTo(Trunk, { foreignKey: 'trunkId', targetKey: 'id', as: 'Trunk', onDelete: 'SET NULL' });
Trunk.hasOne(PhoneRegistration, { foreignKey: 'trunkId', sourceKey: 'id', as: 'Registration' });

agentConcurrencyLimits = createAgentConcurrencyLimits({
  sequelize,
  Transaction,
  Instance,
  User,
  Organisation,
  CallConcurrency,
  logger,
});

let doUpgrade = false;
let dbVersion = 0;

// Idempotent Postgres ENUM value additions.
//
// Sequelize's `sync({ alter: true })` does *not* reconcile changes to the
// `values:` list of an existing Postgres ENUM type — once the type is created,
// new values must be added explicitly via ALTER TYPE. We run these
// unconditionally on every boot so handlers added since the last full schema
// upgrade still work even in environments where `DB_FORCE_SYNC` is unset.
//
// `ADD VALUE IF NOT EXISTS` is a no-op when the value already exists, so this
// is safe to retry. The statements must run outside a transaction in some PG
// versions; sequelize.query() uses autocommit by default which is fine.
async function addEnumValueIfMissing(typeName, value) {
  try {
    await sequelize.query(`ALTER TYPE "${typeName}" ADD VALUE IF NOT EXISTS '${value}'`);
  } catch (err) {
    // Don't take the process down for an ALTER TYPE failure on first-run
    // (when the type doesn't yet exist — the upcoming sync() will create it
    // with the right values).
    logger.warn({ err: err?.message, typeName, value }, 'addEnumValueIfMissing: ignoring');
  }
}

// Set a Postgres-level column DEFAULT. Used so Better-Auth's direct inserts
// (which go through its own Kysely adapter, bypassing Sequelize defaults and
// User.import) still produce a `users` row shaped like a Firebase signup —
// e.g. the legacy `role` grant. Idempotent and best-effort; a failure (column
// not yet created on a non-upgraded DB) is logged, not fatal.
async function setColumnDefault(table, column, defaultSql) {
  try {
    await sequelize.query(`ALTER TABLE "${table}" ALTER COLUMN "${column}" SET DEFAULT ${defaultSql}`);
  } catch (err) {
    logger.warn({ err: err?.message, table, column }, 'setColumnDefault: ignoring');
  }
}

// better-auth 1.7.0-1.7.2 required account.issuer (NOT NULL, unique with accountId); 1.7.3
// dropped it and no longer writes the column, so on a database set up for 1.7.1 every new
// account row fails. Relax it as better-auth's 1.7 upgrade guide prescribes:
// https://www.better-auth.com/docs/guides/1-7-upgrade-guide. Idempotent, best-effort.
async function relaxAccountIssuer() {
  try {
    const [columns] = await sequelize.query(
      `SELECT is_nullable FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'account' AND column_name = 'issuer'`,
    );
    if (columns[0]?.is_nullable === 'NO') {
      await sequelize.query(`ALTER TABLE "account" ALTER COLUMN "issuer" DROP NOT NULL`);
      logger.info('account.issuer may now be null: better-auth no longer writes it');
    }
    const [indexes] = await sequelize.query(
      `SELECT 1 FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'account_issuer_accountId_uidx'`,
    );
    if (indexes.length) {
      await sequelize.query(`DROP INDEX "account_issuer_accountId_uidx"`);
      logger.info('dropped account_issuer_accountId_uidx: better-auth no longer writes account.issuer');
    }
  } catch (err) {
    logger.warn({ err: err?.message }, 'could not relax account.issuer; new better-auth accounts fail until it may be null');
  }
}

// Migrate users.role from the legacy JSONB ({admin,join}) to a STRING named role
// (RBAC). Postgres can't implicitly cast jsonb->varchar, so Sequelize
// sync({alter:true}) would error on the type change; run this idempotent cast
// BEFORE User.sync. Every existing row is backfilled to 'owner' (== today's
// full-perms-within-own-org behaviour), so enabling RBAC is a no-op for current
// users. Guarded on the live column type, so it is safe to run on every boot.
async function migrateUsersRoleToString() {
  try {
    const [rows] = await sequelize.query(
      `SELECT data_type FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'role'`,
    );
    if (rows?.[0]?.data_type === 'jsonb') {
      logger.info('Migrating users.role jsonb -> varchar (backfill role=owner)');
      await sequelize.query(`ALTER TABLE "users" ALTER COLUMN "role" DROP DEFAULT`);
      await sequelize.query(`ALTER TABLE "users" ALTER COLUMN "role" TYPE varchar(255) USING 'owner'`);
      await sequelize.query(`ALTER TABLE "users" ALTER COLUMN "role" SET DEFAULT 'owner'`);
    }
  } catch (err) {
    logger.warn({ err: err?.message }, 'migrateUsersRoleToString: ignoring');
  }
}

// Encrypt any Agent.keys secrets written before this column was covered by
// at-rest encryption. Follows the migrateUsersRoleToString pattern: idempotent
// (the enc: prefix marks a value as already encrypted, so a re-run only
// touches rows still carrying plaintext), best-effort (a failure is logged,
// not fatal) and safe to run on every boot. Rewrites go through the model
// setter so its enc: guard stays the single source of truth for the stored
// shape. Skipped when CREDENTIALS_KEY is unset — there is nothing to encrypt
// with, and rewriting plaintext as plaintext would churn every keyed row on
// every boot. Exported for tests.
async function encryptAgentKeysAtRest() {
  if (!credentialsEncryptionEnabled) return;
  try {
    const agents = await Agent.findAll({
      where: { keys: { [Op.ne]: null } },
      attributes: ['id', 'keys'],
    });
    let rewritten = 0;
    for (const agent of agents) {
      const raw = agent.getDataValue('keys');
      if (!agentKeysNeedEncryption(raw)) continue;
      agent.set('keys', raw);
      // validate: false — the model-level handlerLimitations validator needs
      // modelName, which this partial (id, keys) load doesn't carry.
      await agent.save({ fields: ['keys'], validate: false });
      rewritten += 1;
    }
    if (rewritten) logger.info({ rewritten }, 'Encrypted stored Agent.keys secrets at rest');
  } catch (err) {
    logger.warn({ err: err?.message }, 'encryptAgentKeysAtRest: ignoring');
  }
}

// Schema 72: fill or repair the HA1 of every registrar account from its sealed password. Runs on every boot once
// schema 72 is in place.
// Never writes the password; the where guard on the stored ciphertext skips a row rotated meanwhile. See PR #304.
async function backfillRegistrarHA1() {
  try {
    const rows = await PhoneRegistration.findAll({
      // A desk phone line has no password to make a hash from. A damaged hash there is fixed by a reset.
      where: { mode: 'registrar', ...notADeviceLine },
      attributes: ['id', 'registrar', 'username', 'password', 'ha1'],
    });
    let filled = 0;
    let repaired = 0;
    let skipped = 0;
    for (const row of rows) {
      const password = row.password;
      if (!password || !row.username || !row.registrar) {
        skipped += 1;
        continue;
      }
      const ha1 = registrarHA1(row.username, row.registrar, password);
      if (row.ha1 === ha1) continue;
      const [updated] = await PhoneRegistration.update({ ha1 }, {
        where: { id: row.id, password: row.getDataValue('password') },
        silent: true,
      });
      if (!updated) continue;
      if (row.ha1 === null) filled += 1;
      else repaired += 1;
    }
    if (filled || repaired || skipped) {
      logger.info({ filled, repaired, skipped }, 'Registrar account HA1 backfill');
    }
  } catch (err) {
    logger.warn({ err: err?.message }, 'backfillRegistrarHA1: ignoring');
  }
}

// Schema 83, under upgrade-db only: better-auth finds a user by exact email and stores it lowercased, so a
// mixed-case row would not be found at sign-in. A row whose lowercased address another row already has is left
// as it is and logged by id, for support to settle.
async function lowercaseUserEmails() {
  const [, result] = await sequelize.query(
    `UPDATE users u SET email = lower(u.email)
      WHERE u.email <> lower(u.email)
        AND NOT EXISTS (SELECT 1 FROM users o WHERE o.id <> u.id AND lower(o.email) = lower(u.email))`,
  );
  const lowered = result?.rowCount ?? 0;
  const [skipped] = await sequelize.query(`SELECT id FROM users WHERE email <> lower(email)`);
  if (lowered) logger.info({ lowered }, 'users.email lowercased');
  if (skipped.length) logger.warn({ userIds: skipped.map((r) => r.id) }, 'users.email left mixed case: another row has the same address');
}

// Schema 79, under upgrade-db only: the day the monthly extension charge starts, written by the
// first upgrade that brings the database to 79 or later and never changed (lib/extension-charge.js).
async function recordExtensionChargeStart() {
  const [row, created] = await Metadata.findOrCreate({
    where: { key: EXTENSION_CHARGE_STARTED_KEY },
    defaults: { key: EXTENSION_CHARGE_STARTED_KEY, value: new Date().toISOString() },
  });
  if (created) logger.info({ startedAt: row.value }, 'The monthly extension charge starts now');
}

// Schema 75, under upgrade-db only: empty the stored password of every desk phone line account. Where the
// password opens, its hash is made from it once more. Where it does not (no CREDENTIALS_KEY, or another key),
// the hash the row already has stands. Only a row with neither a password that opens nor a hash is kept.
async function clearLinePasswords() {
  const rows = await PhoneRegistration.findAll({
    where: { mode: 'registrar', kind: 'device', password: { [Op.ne]: '' } },
    attributes: ['id', 'registrar', 'username', 'password', 'ha1'],
  });
  let cleared = 0;
  let unopened = 0;
  let kept = 0;
  for (const row of rows) {
    const password = row.password;
    const opened = Boolean(password && row.username && row.registrar);
    if (!opened && !row.ha1) {
      kept += 1;
      continue;
    }
    const [updated] = await PhoneRegistration.update(
      { ...(opened ? { ha1: registrarHA1(row.username, row.registrar, password) } : {}), password: '' },
      { where: { id: row.id, password: row.getDataValue('password') }, silent: true, hooks: false },
    );
    if (!updated) continue;
    cleared += 1;
    if (!opened) unopened += 1;
  }
  if (kept) logger.warn({ kept }, 'Desk phone line accounts with a password that will not open and no hash were left as they are');
  if (cleared || kept) logger.info({ cleared, unopened, kept }, 'Desk phone line passwords cleared');
}

// Rate cards intentionally have NO period-overlap constraint (schema v59), for
// the same reason tariffs lost theirs at v53. resolveRateCard is deterministic —
// the card with the greatest start_date <= billedAt wins — so overlapping (or two
// open-ended) same-name cards are unambiguous: 'default' [1/1, null) and
// 'default' [1/3, null) mean "default from 1/1, superseded by default from 1/3".
// The unique (name, start_date) index is the only guard, and it is the one that
// matters: two cards sharing a start WOULD make the resolver's ORDER BY
// start_date DESC arbitrary.
//
// The EXCLUDE constraint also made the documented "supersede with a later card"
// workflow impossible for any card actually in use: placing the successor
// required end-dating the incumbent, and the beforeUpdate guard above refuses an
// endDate change once costed usage references that card. This DROP removes the
// earlier constraint on existing DBs.
/**
 * Schema 61: move phone_numbers from `number` as primary key to a surrogate
 * `id`, and add the uniqueness that replaces it. Idempotent: every step checks
 * before it acts, so re-running on a migrated database is a no-op, and a
 * fresh database (where sync created the table from the model) needs nothing.
 *
 * Runs in the gated upgrade chain BEFORE PhoneNumber.sync({ alter: true }) —
 * sync will add columns and indexes but never moves a primary key, and an
 * alter against a model whose PK differs from the table's would fail.
 */
export async function migratePhoneNumbersIdentity() {
  const [[table]] = await sequelize.query(
    `SELECT to_regclass('public.phone_numbers') AS name`,
  );
  if (!table?.name) return; // fresh database: sync creates it from the model

  await sequelize.query('ALTER TABLE "phone_numbers" ADD COLUMN IF NOT EXISTS "id" UUID');
  await sequelize.query('UPDATE "phone_numbers" SET "id" = gen_random_uuid() WHERE "id" IS NULL');
  await sequelize.query('ALTER TABLE "phone_numbers" ALTER COLUMN "id" SET NOT NULL');

  const [pk] = await sequelize.query(
    `SELECT a.attname
       FROM pg_index i
       JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
      WHERE i.indrelid = 'public.phone_numbers'::regclass AND i.indisprimary`,
  );
  const pkCols = pk.map((r) => r.attname);
  if (!(pkCols.length === 1 && pkCols[0] === 'id')) {
    await sequelize.query('ALTER TABLE "phone_numbers" DROP CONSTRAINT IF EXISTS "phone_numbers_pkey"');
    await sequelize.query('ALTER TABLE "phone_numbers" ADD CONSTRAINT "phone_numbers_pkey" PRIMARY KEY ("id")');
    logger.info({ from: pkCols }, 'phone_numbers: primary key moved to id');
  }

  await sequelize.query(
    'CREATE UNIQUE INDEX IF NOT EXISTS "phone_numbers_number_organisation" ON "phone_numbers" ("number", "organisation_id")',
  );
  await sequelize.query(
    'CREATE UNIQUE INDEX IF NOT EXISTS "phone_numbers_number_pool" ON "phone_numbers" ("number") WHERE "organisation_id" IS NULL',
  );
  await sequelize.query(
    'CREATE UNIQUE INDEX IF NOT EXISTS "phone_numbers_number_trunk" ON "phone_numbers" ("number", "aplisay_id")',
  );
}

/**
 * Schema 67 (and 68, same mechanism): index `call_id` on the two per-call log
 * tables. Both are large, so the index is built CONCURRENTLY: it takes no lock that blocks writes,
 * at the price of two table scans and a wait for in-flight transactions.
 *
 * CONCURRENTLY cannot run inside a transaction block. sequelize.query with no
 * `transaction` option runs on a pool connection in autocommit mode, which is
 * what it needs; never pass this function a transaction.
 *
 * A concurrent build that fails (or is interrupted mid-way, as a killed boot
 * would do) leaves the index behind marked INVALID, and IF NOT EXISTS would
 * then skip it forever. So an invalid index is dropped and rebuilt first.
 * Idempotent: a valid index is left alone.
 *
 * Runs in the gated upgrade chain AFTER TransactionLog.sync and
 * InvocationLog.sync so a fresh database has the tables.
 */
export const LOG_CALL_ID_INDEXES = [
  { table: 'transaction_logs', index: 'transaction_logs_call_id', columns: '"call_id"' },
  { table: 'invocation_logs', index: 'invocation_logs_call_id', columns: '"call_id"' },
];

/**
 * Schema 68: the other per-call and per-request reads that scanned a large
 * table. `columns` and `where` are SQL fragments, pasted into the CREATE.
 */
export const HOT_PATH_INDEXES = [
  // Call creation takes MAX(index) per organisation, and GET /calls lists by
  // the user-or-organisation scope with `index > lastIndex` ordered by index.
  { table: 'calls', index: 'calls_organisation_id_index', columns: '"organisation_id", "index"' },
  { table: 'calls', index: 'calls_user_id_index', columns: '"user_id", "index"' },
  // Platform webhooks (api/paths/hooks/*) find the call by its platform id.
  { table: 'calls', index: 'calls_platform_call_id', columns: '"platform_call_id"', where: '"platform_call_id" IS NOT NULL' },
  // Linked-call traversal (GET /calls/{id}/linked) walks parent_id.
  { table: 'calls', index: 'calls_parent_id', columns: '"parent_id"', where: '"parent_id" IS NOT NULL' },
  // lib/rates.js stale-meter sweep: unfinalised rows older than a cutoff.
  { table: 'usage_records', index: 'usage_records_unfinalised_updated_at', columns: '"updated_at"', where: 'NOT "finalised"' },
  // Sign-in and sign-up look users up by email.
  { table: 'users', index: 'users_email', columns: '"email"' },
  // lib/text-chat.js reaper and takeover: open sessions by owner.
  { table: 'chat_sessions', index: 'chat_sessions_open_owner', columns: '"owner"', where: '"ended_at" IS NULL' },
];

async function buildConcurrentIndexes(list) {
  for (const { table, index, columns, where } of list) {
    const [[existing]] = await sequelize.query(
      `SELECT i.indisvalid AS valid
         FROM pg_index i
        WHERE i.indexrelid = to_regclass('public.${index}')`,
    );
    if (existing && !existing.valid) {
      logger.warn({ table, index }, 'dropping invalid index left by an interrupted build');
      await sequelize.query(`DROP INDEX CONCURRENTLY IF EXISTS "${index}"`);
    }
    if (existing?.valid) continue;
    const started = Date.now();
    await sequelize.query(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${index}" ON "${table}" (${columns})${where ? ` WHERE ${where}` : ''}`,
    );
    logger.info({ table, index, ms: Date.now() - started }, 'built index');
  }
}

export async function migrateLogCallIdIndexes() {
  await buildConcurrentIndexes(LOG_CALL_ID_INDEXES);
}

// Runs after Call, UsageRecord, User and ChatSession have been synced.
export async function migrateHotPathIndexes() {
  await buildConcurrentIndexes(HOT_PATH_INDEXES);
}

async function dropRateCardOverlapConstraint() {
  try {
    await sequelize.query('ALTER TABLE "rate_cards" DROP CONSTRAINT IF EXISTS rate_cards_name_period_excl');
  } catch (err) {
    logger.warn({ err: err?.message }, 'dropRateCardOverlapConstraint: ignoring');
  }
}

// Tariffs intentionally have NO period-overlap constraint. resolveTariff is
// deterministic — the version with the greatest start_date <= billedAt wins — so
// overlapping (or two open-ended) same-name versions are unambiguous: e.g.
// 'x' [1/1, null) and 'x' [2/3, null) mean "x from 1/1, superseded by x from 2/3".
// The unique (name, start_date) index is the only guard (no two versions share a
// start). This DROP removes the earlier EXCLUDE-gist constraint on existing DBs.
async function dropTariffOverlapConstraint() {
  try {
    await sequelize.query('ALTER TABLE "tariffs" DROP CONSTRAINT IF EXISTS tariffs_name_period_excl');
  } catch (err) {
    logger.warn({ err: err?.message }, 'dropTariffOverlapConstraint: ignoring');
  }
}

// Held for the boot-time schema work below, so processes starting together
// run it one at a time (lib/boot-lock.js). Released before the listener
// connects; a process that dies mid-boot releases it by disconnecting.
let bootLock = null;

async function ensureLineNumberSequence() {
  await sequelize.query(`CREATE SEQUENCE IF NOT EXISTS "${LINE_NUMBER_SEQUENCE}" START WITH ${LINE_NUMBER_START}`);
}

/**
 * The steps in lib/schema-guards.js wait for `upgrade-db`, and this only
 * reads. Every read of a model selects all its columns, so on a database
 * without a step, reads of Organisation, AuthKey, PhoneNumber or
 * PhoneRegistration would all fail. The step's columns are left out of the
 * models instead, and its feature is off.
 */
async function guardSchemaSteps() {
  const [rows] = await sequelize.query(
    // The catalogue, not information_schema: that hides a table from a user with no right on it.
    `SELECT c.relname AS table_name, a.attname AS column_name
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
      WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p') AND c.relname IN (:tables)
        AND a.attnum > 0 AND NOT a.attisdropped`,
    { replacements: { tables: guardedTables() } },
  );
  for (const [step, { version, columns }] of Object.entries(GUARDED_STEPS)) {
    const missing = missingParts(step, rows);
    if (!missing.length) continue;
    for (const [table, names] of Object.entries(columns)) {
      const model = Object.values(sequelize.models).find((m) => m.tableName === table);
      for (const [attribute, definition] of Object.entries(model.getAttributes())) {
        if (names.includes(definition.field)) model.removeAttribute(attribute);
      }
    }
    stepOff(step);
    logger.warn({ step, version, missing }, `Schema ${version} is not applied, so its feature is off: run tools/agent-admin.js upgrade-db, then restart`);
  }
}

const withSchemaWork = (connected) => connected
  .then(async () => {
    bootLock = await acquireBootLock(LISTENER_CONNECTION, { log: logger });
  })
  .then(async () => {
    logger.debug({ POSTGRES_DB, forceSync, dbVersion, schemaVersion }, 'Database connected');
    await addEnumValueIfMissing('enum_instances_type', 'pipecat');
    await addEnumValueIfMissing('enum_invocation_logs_subsystem', 'pipecat-agent');
    return Metadata.sync({ alter: true })
    .then(() => Metadata.findOne({ where: { key: 'dbVersion' } }))
      .then((res) => {
        logger.debug({ res }, 'result');
        const dbVersion = new Number(res?.value);
        if (res && dbVersion) {
          if (schemaVersion > dbVersion) {
            doUpgrade = forceSync;
            logger.info({ dbVersion, schemaVersion }, doUpgrade ? 'Upgrading database' : 'version mismatch, wont upgrade');
          }
          if (schemaVersion < dbVersion) {
            logger.error({ dbVersion, schemaVersion }, 'Database version mismatch');
          }
        } else {
          logger.debug('Database version not found');
          doUpgrade = true;
          return true;
        }
      })
      .catch((err) => {
        logger.error({ err }, 'Database version not found (catch)');
        doUpgrade = forceSync; // Set doUpgrade when no metadata exists
        logger.debug({ doUpgrade, forceSync }, 'Setting doUpgrade in catch block');
        return true;
      });
  })
  // RBAC: cast users.role jsonb->varchar BEFORE any sync, and ALWAYS (idempotent +
  // type-guarded). Outside the doUpgrade gate so it also runs on a v42 DB booted
  // without DB_FORCE_SYNC — keeping the column type matched to the STRING model and
  // the setColumnDefault('users','role',`'owner'`) below valid (a SET DEFAULT 'owner'
  // on a still-jsonb column would error).
  .then(() => migrateUsersRoleToString())
  .then(() => (doUpgrade && Metadata.sync({ alter: true })
    .then(() => Organisation.sync({ alter: true }))
    .then(() => User.sync({ alter: true }))
    .then(() => AgentSet.sync({ alter: true }))
    .then(() => Agent.sync({ alter: true }))
    .then(() => Instance.sync({ alter: true }))
    .then(() => Call.sync({ alter: true }))
    .then(() => CallConcurrency.sync({ alter: true }))
    .then(() => CallRecordingDownload.sync({ alter: true }))
    .then(() => Call.initIndex())
    .then(() => TransactionLog.sync({ alter: true }))
    .then(() => InvocationLog.sync({ alter: true }))
    .then(() => migrateLogCallIdIndexes())
    .then(() => UsageRecord.sync({ alter: true }))
    .then(() => ChatSession.sync({ alter: true }))
    .then(() => migrateHotPathIndexes())
    // Alone in this chain, this one may not take the boot down. b2bua_nodes is
    // an optimisation over asking each node directly, and the facade falls back
    // to discovery without it, so a deployment whose database role lacks DDL
    // rights should lose the optimisation rather than the service — the same
    // trade the unconditional sync below is written around. It is here at all
    // because only an alter can add a column to a table that already exists.
    .then(() => B2buaNode.sync({ alter: true }).catch((err) => {
      logger.warn({ err: err?.message },
        'could not alter b2bua_nodes; a column added after first deploy may be missing');
    }))
    .then(() => RateCard.sync({ alter: true }))
    .then(() => dropRateCardOverlapConstraint())
    .then(() => BalanceCredit.sync({ alter: true }))
    .then(() => Tariff.sync({ alter: true }))
    .then(() => dropTariffOverlapConstraint())
    .then(() => TariffPrefix.sync({ alter: true }))
    .then(() => Trunk.sync({ alter: true }))
    .then(() => migratePhoneNumbersIdentity())
    // phone_numbers references extensions, and extensions reference
    // phone_registrations, so the order here is fixed.
    .then(() => PhoneRegistration.sync({ alter: true }))
    .then(() => DirectoryEntry.sync({ alter: true }))
    .then(() => Extension.sync({ alter: true }))
    .then(() => PhoneNumber.sync({ alter: true }))
    .then(() => NumberReservation.sync({ alter: true }))
    .then(() => CustomVoice.sync({ alter: true }))
    .then(() => TrunkOrganisation.sync({ alter: true }))
    .then(() => AuthKey.sync({ alter: true }))
    .then(() => ExtensionMember.sync({ alter: true }))
    .then(() => Device.sync({ alter: true }))
    .then(() => Phone.sync({ alter: true }))
    .then(() => PhonePerson.sync({ alter: true }))
    .then(() => PhoneRule.sync({ alter: true }))
    .then(() => ensureLineNumberSequence())
    .then(() => Line.sync({ alter: true }))
    .then(() => PhoneChange.sync({ alter: true }))
    .then(() => CallEvent.sync({ alter: true }))
    .then(() => Brand.sync({ alter: true }))
    .then(() => DeviceFetchLog.sync({ alter: true }))
    .then(() => clearLinePasswords())
    .then(() => OutboundEvent.sync({ alter: true }))
    .then(() => recordExtensionChargeStart())
    .then(() => lowercaseUserEmails())
    .then(() => {
      logger.info({ dbVersion, schemaVersion }, 'Database upgraded');
      return Metadata.upsert({ key: 'dbVersion', value: schemaVersion }, { returning: true });
    })) || Promise.resolve())
  .then(() => guardSchemaSteps())
  // Data migration, not DDL, so it runs UNCONDITIONALLY (outside the
  // DB_FORCE_SYNC gate) on every boot: rows written before Agent.keys was
  // covered by at-rest encryption are rewritten in place, and once none are
  // left it is a no-op.
  .then(() => encryptAgentKeysAtRest())
  .then(async () => {
    // Ensure chat_sessions outside DB_FORCE_SYNC so deployments without forced schema upgrades still persist history. See
    // PR #148.
    await ChatSession.sync();
    // Plain sync creates missing tables; the gated alter chain must still add columns to existing b2bua_nodes tables. See
    // PR #268. Registry failure is non-fatal because the facade can fall back to discovery.
    try {
      await B2buaNode.sync();
    }
    catch (err) {
      logger.warn(
        { err: err.message },
        'could not ensure b2bua_nodes; node heartbeats will not be recorded and trace routing will discover each node instead',
      );
    }
    // number_reservations likewise: a deployment nobody force-syncs must still
    // get the table, or every carrier-backed number claim fails closed at the
    // reservation gate. Loud rather than quiet, but still a table this boot
    // should create for itself.
    try {
      await NumberReservation.sync();
    }
    catch (err) {
      logger.warn(
        { err: err.message },
        'could not ensure number_reservations; claims onto chargeable trunks will be refused until it exists',
      );
    }
    // Custom voices on a deployment nobody force-syncs: the table, and the quota
    // column every Organisation read selects.
    await sequelize.query(
      `ALTER TABLE "organisations" ADD COLUMN IF NOT EXISTS "custom_voice_limit" INTEGER DEFAULT 3`,
    );
    try {
      // Columns first, so the sync below can add their index to an existing table.
      await sequelize.query(
        `ALTER TABLE IF EXISTS "custom_voices" ADD COLUMN IF NOT EXISTS "visibility" VARCHAR(255) NOT NULL DEFAULT 'organisation'`,
      );
      await sequelize.query(
        `ALTER TABLE IF EXISTS "custom_voices" ADD COLUMN IF NOT EXISTS "withdrawn_at" TIMESTAMP WITH TIME ZONE`,
      );
      await sequelize.query(
        `ALTER TABLE IF EXISTS "custom_voices" ADD COLUMN IF NOT EXISTS "description" TEXT`,
      );
      await CustomVoice.sync();
    }
    catch (err) {
      logger.warn({ err: err.message }, 'could not ensure custom_voices; custom voice requests will fail until it exists');
    }
    if (stepReady('registrarHA1')) await backfillRegistrarHA1();
    // Columns added after first deploy: the unconditional sync above is
    // create-if-missing only (no alter — the whole point of taking it out of
    // the gated upgrade chain), so bring an existing table up to date the
    // same way polite-ai's BFF tables do — idempotent adds.
    await sequelize.query(
      `ALTER TABLE "chat_sessions" ADD COLUMN IF NOT EXISTS "resumed_from" UUID`,
    );
    // Deliberately an idempotent add rather than a schemaVersion bump: a bump
    // only applies under DB_FORCE_SYNC, which no deployed environment sets, so
    // it would need a manual `tools/agent-admin.js upgrade-db` per environment
    // before liveness worked anywhere. This runs on every boot, everywhere.
    await sequelize.query(
      `ALTER TABLE "chat_sessions" ADD COLUMN IF NOT EXISTS "last_seen_at" TIMESTAMP WITH TIME ZONE`,
    );
    // Session ownership across processes (lib/text-chat.js): the same
    // idempotent adds, for the same reason.
    await sequelize.query(`ALTER TABLE "chat_sessions" ADD COLUMN IF NOT EXISTS "owner" VARCHAR(255)`);
    await sequelize.query(`ALTER TABLE "chat_sessions" ADD COLUMN IF NOT EXISTS "state" JSONB`);
    await sequelize.query(
      `ALTER TABLE "chat_sessions" ADD COLUMN IF NOT EXISTS "ephemeral" BOOLEAN NOT NULL DEFAULT false`,
    );

    await relaxAccountIssuer();
    // Domain-column defaults for Better-Auth's direct inserts (parallel-auth phase).
    await setColumnDefault('users', 'role', `'owner'`);
    await setColumnDefault('users', 'signup_method', `'better-auth'`);
    await setColumnDefault('users', 'status', `'provisional'`);
    const healResult = await sequelize.query(
      `UPDATE "users" SET "status" = 'active'
         WHERE "status" = 'provisional'
           AND ("signup_method" = 'firebase' OR "signup_method" IS NULL)`,
    );
    const healed = healResult?.[1]?.rowCount ?? healResult?.[1] ?? 0;
    if (healed) logger.info({ healed }, 'Activated legacy users.status (provisional -> active)');
  })
  .then(async () => {
    // Schema work done: let the next process in.
    const lock = bootLock;
    bootLock = null;
    await lock?.release();
  });

// With DB_SKIP_SCHEMA_WORK the process changes nothing at start. It only reads
// which schema steps are there. The API server or upgrade-db does the work.
const databaseStarted = (skipSchemaWork
  ? sequelize.authenticate().then(() => {
    logger.info('DB_SKIP_SCHEMA_WORK is set: no schema work at start');
    return guardSchemaSteps();
  })
  : withSchemaWork(sequelize.authenticate()))
  .then(() =>
    logger.debug({ POSTGRES_DB }, 'Connection has been established successfully.'))
  .then(() => listener.connect())
  .then((instance) => {
    logger.debug('Connected to listener');
    listener.events.on('error', (err) => {
      // If we've lost the listener connection, then we need to close the database connection
      //  and start everything again. Because of the risk of leaking resources it is safer to just
      //  exit the process and let the container restart cleanly.
      logger.error(err, 'Listener error');
      try {
        listener.close();
        sequelize.close();
      } catch (e) {
        logger.error(e, 'Unable to close listener or database');
      }
      process.exit(1);
    });
  })
  .catch(error => {
    logger.error(error, 'Unable to connect to the database:');
    process.exit(1);
  });

/**
 * Cross-process signalling over the dedicated LISTEN/NOTIFY connection, for
 * modules that coordinate between server processes (lib/text-chat.js session
 * ownership). Same connection and semantics as TransactionLog.on: a payload
 * is JSON, capped by Postgres at 8000 bytes, and delivered to every process
 * listening on the channel, this one included.
 */
export const pgNotify = (channel, payload) => listener.notify(channel, payload);

export async function pgListen(channel, handler) {
  listener.notifications.on(channel, handler);
  await listener.listenTo(channel);
}

export async function pgUnlisten(channel) {
  listener.notifications.removeAllListeners(channel);
  await listener.unlisten(channel);
}

const stopDatabase = async () => {
  // We could actually still be starting, so wait for that promise chain to complete
  //  before we really start a race condition by shutting down
  await databaseStarted;
  await listener.close();
  await sequelize.close();
};

/**
 * Structural validation of a `bridgedTransferToAgent` map (DTMF sequence →
 * agent reference). Shared between Agent.validate (agent options) and the
 * listener activation path (per-listener override, same shape). Values must
 * already be UUID references — `label:` shortforms are resolved before this
 * runs (agent-sets document save, or listener activation).
 *
 * @param {object} map the candidate map
 * @param {object} flags { hasTransfer, hasAgentTransfer, modelName, context }
 * @throws {Error} (status 400) on any shape violation
 */
function validateBridgedTransferToAgentShape(map, { hasTransfer, hasAgentTransfer, modelName, context = 'options.bridgedTransferToAgent' } = {}) {
  const fail = (message) => {
    const err = new Error(message);
    err.status = 400;
    throw err;
  };
  if (typeof map !== 'object' || Array.isArray(map)) {
    fail(`${context} must be an object mapping DTMF sequences to agent references`);
  }
  if (!hasTransfer || !hasAgentTransfer) {
    fail(`Model ${modelName} does not support bridged transfers to agents, but ${context} is set`);
  }
  const entries = Object.entries(map);
  if (!entries.length) {
    fail(`${context} must contain at least one DTMF key`);
  }
  for (const [key, value] of entries) {
    if (!/^[0-9*#]{1,8}$/.test(key)) {
      fail(`${context} key "${key}" must be a DTMF sequence of 1-8 characters from 0-9, * and #`);
    }
    const entry = typeof value === 'string' ? { agent: value } : value;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      fail(`${context}["${key}"] must be an agent UUID string or an object with an "agent" property`);
    }
    const allowedFields = ['agent', 'includeHistory', 'fromLabel', 'summaryAgent', 'summaryFromLabel'];
    const unknown = Object.keys(entry).filter((field) => !allowedFields.includes(field));
    if (unknown.length) {
      fail(`${context}["${key}"] has unknown field(s) ${unknown.join(', ')} (allowed: ${allowedFields.join(', ')})`);
    }
    if (!`${entry.agent ?? ''}`.match(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)) {
      fail(`${context}["${key}"].agent must be an agent UUID (labels are only valid within an agent-set document)`);
    }
    if (entry.includeHistory !== undefined && typeof entry.includeHistory !== 'boolean') {
      fail(`${context}["${key}"].includeHistory must be a boolean`);
    }
    if (entry.fromLabel !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(`${entry.fromLabel}`)) {
      fail(`${context}["${key}"].fromLabel must be a valid agent-set label`);
    }
    if (entry.summaryAgent !== undefined
      && !`${entry.summaryAgent}`.match(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)) {
      fail(`${context}["${key}"].summaryAgent must be a text-agent UUID (labels are only valid within an agent-set document or listener activation)`);
    }
    if (entry.summaryFromLabel !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(`${entry.summaryFromLabel}`)) {
      fail(`${context}["${key}"].summaryFromLabel must be a valid agent-set label`);
    }
  }
}

/**
 * Structural validation of a `bridgedTransferTranscribe` value (boolean or
 * { enabled?, provider?, language? }). Shared between Agent.validate and the
 * listener activation path.
 *
 * @param {boolean|object} transcribe the candidate value
 * @param {object} flags { hasTransfer, modelName, context }
 * @throws {Error} (status 400) on any shape violation
 */
function validateBridgedTransferTranscribeShape(transcribe, { hasTransfer, modelName, context = 'options.bridgedTransferTranscribe' } = {}) {
  const fail = (message) => {
    const err = new Error(message);
    err.status = 400;
    throw err;
  };
  if (transcribe !== true && transcribe !== false
    && (typeof transcribe !== 'object' || Array.isArray(transcribe))) {
    fail(`${context} must be a boolean or an object`);
  }
  if (!hasTransfer) {
    fail(`Model ${modelName} does not support transfers, but ${context} is set`);
  }
  if (typeof transcribe === 'object') {
    const allowedFields = ['enabled', 'provider', 'language'];
    const unknown = Object.keys(transcribe).filter((field) => !allowedFields.includes(field));
    if (unknown.length) {
      fail(`${context} has unknown field(s) ${unknown.join(', ')} (allowed: ${allowedFields.join(', ')})`);
    }
    if (transcribe.enabled !== undefined && typeof transcribe.enabled !== 'boolean') {
      fail(`${context}.enabled must be a boolean`);
    }
    const providers = ['elevenlabs', 'deepgram', 'azure'];
    if (transcribe.provider !== undefined && !providers.includes(transcribe.provider)) {
      fail(`${context}.provider must be one of ${providers.map(p => `'${p}'`).join(', ')}`);
    }
    if (transcribe.language !== undefined
      && !/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(`${transcribe.language}`)) {
      fail(`${context}.language must be a BCP-47 language tag (e.g. "en", "en-US")`);
    }
  }
}

/**
 * UI / legacy `language` values that mean "no fixed language" rather than a tag.
 * Accepted wherever a BCP-47 tag is, since both voice workers already treat them
 * as "unspecified" (see NON_SPECIFIC_STT_LANGUAGES in the LiveKit worker).
 */
const NON_SPECIFIC_LANGUAGE_VALUES = ['any', 'multi', '*', 'auto', 'all', 'global'];

/**
 * Structural validation shared by the two "side STT" options — the auxiliary
 * ("second opinion") STT on the caller (`options.stt.aux`) and the output audit
 * STT on the agent (`options.tts.output`). Each is an object of the same shape
 * as `options.stt` ({ vendor?, language?, formatted?, Deepgram options }) plus
 * `enabled?`; nothing else, and never nested.
 *
 * @param {object} block the candidate value
 * @param {object} flags { supported, feature, modelName, context }
 * @throws {Error} (status 400) on any shape violation
 */
function validateSideSttShape(block, { supported, feature, modelName, context }) {
  const fail = (message) => {
    const err = new Error(message);
    err.status = 400;
    throw err;
  };
  if (block === null || typeof block !== 'object' || Array.isArray(block)) {
    fail(`${context} must be an object of the same shape as options.stt ({ vendor, language })`);
  }
  if (!supported) {
    fail(`Model ${modelName} does not support ${feature}, but ${context} is set`);
  }
  const aux = block;
  const allowedFields = ['enabled', 'vendor', 'language', ...STT_FORMATTING_FIELDS];
  const unknown = Object.keys(aux).filter((field) => !allowedFields.includes(field));
  if (unknown.length) {
    fail(`${context} has unknown field(s) ${unknown.join(', ')} (allowed: ${allowedFields.join(', ')})`);
  }
  if (aux.enabled !== undefined && typeof aux.enabled !== 'boolean') {
    fail(`${context}.enabled must be a boolean`);
  }
  if (aux.vendor !== undefined
    && (typeof aux.vendor !== 'string' || !/^[a-z0-9][a-z0-9_.-]*(\/[^\s:]+)?(:[^\s]+)?$/i.test(aux.vendor))) {
    fail(`${context}.vendor must be an STT vendor name, optionally scoped as vendor/model[:lang] (e.g. "deepgram", "deepgram/nova-3:en")`);
  }
  if (aux.language !== undefined
    && !NON_SPECIFIC_LANGUAGE_VALUES.includes(`${aux.language}`.toLowerCase())
    && !/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(`${aux.language}`)) {
    fail(`${context}.language must be a BCP-47 language tag (e.g. "en", "en-US")`);
  }
  validateSttFormatting(aux, context);
}

/**
 * `options.stt.aux` — the auxiliary ("second opinion") STT on the caller. Shared
 * between Agent.validate and any future listener-level override path.
 * @param {object} aux the candidate value
 * @param {object} flags { hasAuxStt, modelName, context }
 */
function validateAuxSttShape(aux, { hasAuxStt, modelName, context = 'options.stt.aux' } = {}) {
  validateSideSttShape(aux, { supported: hasAuxStt, feature: 'auxiliary STT', modelName, context });
}

/**
 * `options.tts.output` — the output audit STT on the agent's own audio.
 * @param {object} output the candidate value
 * @param {object} flags { hasOutputStt, modelName, context }
 */
function validateOutputSttShape(output, { hasOutputStt, modelName, context = 'options.tts.output' } = {}) {
  validateSideSttShape(output, { supported: hasOutputStt, feature: 'output audit STT', modelName, context });
}


export {
  Metadata,
  Agent,
  AgentSet,
  Instance,
  validateBridgedTransferToAgentShape,
  validateBridgedTransferTranscribeShape,
  validateAuxSttShape,
  validateOutputSttShape,
  PhoneNumber,
  PhoneRegistration,
  B2buaNode,
  NumberReservation,
  CustomVoice,
  DirectoryEntry,
  Extension,
  ExtensionMember,
  Device,
  Phone,
  PhonePerson,
  PhoneRule,
  Line,
  PhoneChange,
  CallEvent,
  Brand,
  DeviceFetchLog,
  OutboundEvent,
  Call,
  TransactionLog,
  InvocationLog,
  CallRecordingDownload,
  UsageRecord,
  ChatSession,
  RateCard,
  BalanceCredit,
  Tariff,
  TariffPrefix,
  User,
  Organisation,
  AuthKey,
  Trunk,
  CallConcurrency,
  Op,
  Sequelize,
  databaseStarted,
  stopDatabase,
  encryptAgentKeysAtRest,
  backfillRegistrarHA1,
  clearLinePasswords,
  lowercaseUserEmails,
};
export { AgentConcurrencyLimitExceededError } from './concurrency/agent-concurrency-limits.js';