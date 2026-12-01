#!/usr/bin/env node
import dotenv from 'dotenv';
import dir from 'path';
import axios from 'axios';
import commandLineArgs from 'command-line-args';
import logger from '../lib/logger.js';
import { v4 as uuidv4 } from 'uuid';
const optionDefinitions = [
  { name: 'path', alias: 'p', type: String },
  { name: 'command', defaultOption: true },
  { name: 'start', type: String },
  { name: 'end', type: String },
  { name: 'email', alias: 'e', type: String },
  { name: 'detail', alias: 'd', type: Boolean },
  { name: 'orgName', alias: 'o', type: String },
  { name: 'orgId', alias: 'i', type: String },
  { name: 'userName', alias: 'u', type: String },
  { name: 'userId', alias: 'w', type: String },
  { name: 'key', alias: 'k', type: String },
  { name: 'joinOnly', alias: 'j', type: Boolean },
  { name: 'days', type: Number },
  { name: 'execute', type: Boolean },
  { name: 'limit', type: Number },
  { name: 'file', alias: 'f', type: String },
  { name: 'includeNoMethod', type: Boolean }
];
const options = commandLineArgs(optionDefinitions);
const configArgs = options.path && { path: dir.resolve(process.cwd(), options.path) };
logger.debug(configArgs, 'Using configArgs');
dotenv.config(configArgs);

let command = options.command && options.command.toLowerCase();
let started;

if (!command) {
  console.log(`Usage: ${process.argv[1]} --command <command> [options]`);
  console.log(`Commands: add-org, usage, add-user, add-authkey, list-authkeys, delete-authkey, upgrade-db, normalise-orgs, purge-invocation-logs, purge-ultravox-calls, auth-census, identity-snapshot, set-user-email, import-firebase-verified, mark-firebase-verified`);
  console.log(`Options: --path <path> -p <path> - specify the path to the.env file`);
  console.log(`Options: --email <email> -e <email> - specify the email address`);
  console.log(`Options: --orgName <orgName> -o <orgName> - specify the organisation name`);
  console.log(`Options: --orgId <orgId> -i <orgId> - specify the organisation id`);
  console.log(`Options: --userName <userName> -u <userName> - specify the user name`);
  console.log(`Options: --userId <userId> -w <userId> - specify the user id`);
  console.log(`Options: --key <key> -k <key> - specify the auth key`);
  console.log(`Options: --joinOnly -j - specify the auth key`);
  console.log(`Options: --days <n> - purge-*: delete items created more than n days ago (default 30)`);
  console.log(`Options: --execute - purge-*: really delete; without it the command only reports what it would delete`);
  console.log(`Options: --limit <n> - purge-*: delete at most n items, oldest first`);
  console.log(`Options: --file <path> -f <path> - import-firebase-verified: the JSON user export to read`);
  console.log(`Options: --execute - import-firebase-verified, mark-firebase-verified: really write; without it the command only reports`);
  console.log(`Options: --includeNoMethod - mark-firebase-verified: also rows with no signup_method (made before the column existed)`);

  exit(1);
}
else if (command === 'upgrade-db') {
  process.env.DB_FORCE_SYNC = 'true';
}


function printPurgeResult(label, result) {
  console.log(`${label}: ${result.dryRun ? 'DRY RUN, nothing deleted (add --execute to delete)' : 'EXECUTED'}`);
  console.log(JSON.stringify(result, null, 2));
}

async function purgeUltravoxCalls() {
  const { ULTRAVOX_BASE_URL, cutoffFromDays, purgeUltravoxCalls: purge } = await import('../lib/retention.js');
  if (!process.env.ULTRAVOX_API_KEY) {
    throw new Error('ULTRAVOX_API_KEY is not set in the environment or env file');
  }
  const http = axios.create({
    baseURL: ULTRAVOX_BASE_URL,
    headers: { 'X-API-Key': process.env.ULTRAVOX_API_KEY },
    timeout: 30000,
  });
  const result = await purge({
    http,
    cutoff: cutoffFromDays(options.days ?? 30),
    execute: !!options.execute,
    limit: options.limit,
    log: (data, msg) => logger.info(data, msg),
  });
  printPurgeResult('purge-ultravox-calls', result);
  if (result.failed) process.exitCode = 1;
}

async function main() {

  // Needs no database, so it runs before lib/database.js is imported.
  if (command === 'purge-ultravox-calls') {
    try {
      await purgeUltravoxCalls();
    } catch (e) {
      logger.error(e, 'error');
      process.exitCode = 1;
    }
    return;
  }

  const { Agent, User, Organisation, AuthKey, stopDatabase, databaseStarted, Op, Call, Sequelize, UsageRecord, InvocationLog } = (await import('../lib/database.js'));
  // ILIKE with its wildcards escaped: the whole address, ignoring case.
  const emailIs = (email) => ({ [Op.iLike]: String(email).replace(/[\\%_]/g, '\\$&') });
  await databaseStarted;
  started = stopDatabase;
  try {

    let user, organisation;

    switch (command) {
      case 'add-org':
        if (!options.orgName) {
          throw new Error('Please specify an organisation name');
          exit(1);
        }
        organisation = await Organisation.findOrCreate({
          where: { name: options.orgName },
          defaults: {
            name: options.orgName,
            id: uuidv4()
          }
        });
        logger.info({ organisation }, 'created Organisation');
        break;
      case 'add-user':
        if (!options.email) {
          throw new Error('Please specify an email address');
          exit(1);
        }
        user = await User.findOrCreate({
          where: { email: options.email },
          defaults: {
            email: options.email,
            name: options.email,
            // RBAC (schema v43): users.role is a STRING named role, not the legacy
            // JSONB {admin} bag. 'owner' == full control of the user's own org.
            role: 'owner',
          }
        });
        logger.info({ user }, 'created User');
        break;
      case 'add-authkey':
        let token = (await import('crypto')).randomBytes(48).toString('base64');
        if (!options.userId && !options.email) {
          throw new Error(`${command} Must have either an email or userId`);
        }
        let where = {};
        options.userId && (where.id = options.userId);
        options.email && (where.email = emailIs(options.email));

        if (!(user = await User.findOne({ where }))) {
          throw new Error(`Can't find user: ${options.userId || options.email}`);
        }
        else {
          let authKey = await AuthKey.create({
            key: options.key || token,
            userId: user.id,
            // RBAC: a join-only key may only invoke (join) agents. Emit the new-vocab
            // statement map — keyRestrictionStatements() now reads the legacy
            // {join:true} bag as "no restriction" (i.e. full owner perms). null/omitted
            // = unrestricted key (capped at its owner's perms anyway).
            roleRestriction: options.joinOnly ? { agent: ['invoke'] } : null,
            expiry: Date.now() + 1000 * 60 * 60 * 24 * 365 * 10,
          });
          logger.info({ key: options.key || token, userId: user.id, joinOnly: options.joinOnly }, 'created AuthKey');
        }
        break;

      case 'list-users':
        let users = await User.findAll();
        users.forEach(user => logger.info({ user }, `${user.name}`));
        break;

      case 'list-authkeys':
        let spec = {
          include: {
            model: User
          }
        };
        options.userId && (spec.include.where = { ...(spec.include.where || {}), id: options.userId });
        options.email && (spec.include.where = { ...(spec.include.where || {}), email: { [Op.iLike]: options.email } });
        let authKeys = await AuthKey.findAll(spec);
        authKeys.forEach(({ key, User: user }) => console.log(`${user && user.name} ${user.email}, key: "${key}"`));
        break;

      case 'delete-user':
        where = {
          userId: options.userId,
          email: options.email && { [Op.like]: options.email }
        };
        if (Object.keys(where).length !== 1) {
          throw new Error(`${command} Must have either an email or userId`);
          exit(1);
        }
        if (!(user = await User.findOne({ where: { email: { [Op.like]: options.email } } }))) {
          throw new Error(`Can't find user: ${options.userId || options.email}`);
        }
        await user.destroy();
        logger.info({ user }, 'deleted User');
        break;

      case 'delete-org':
        if (!options.orgName) {
          throw new Error('Please specify an organisation name');
          exit(1);
        }
        organisation = await Organisation.findOne({ where: { name: options.orgName } });
        if (!organisation) {
          throw new Error('Organisation not found');
          exit(1);
        }
        await organisation.destroy();
        logger.info({ organisation }, 'deleted Organisation');
        break;

      case 'delete-authkey':
        if (!options.key) {
          throw new Error('Please specify a key');
          exit(1);
        }
        let authKey = await AuthKey.findOne({ where: { key: options.key } });
        if (!authKey) {
          throw new Error('AuthKey not found');
          exit(1);
        }
        await authKey.destroy();
        logger.info({  }, 'deleted AuthKey');
        break;
      // Moving legacy sign-ins to better-auth. None of these prints a key or an address.
      case 'auth-census': {
        const { authCensus } = await import('../lib/account-move.js');
        console.log(JSON.stringify(await authCensus(User.sequelize), null, 2));
        break;
      }
      case 'identity-snapshot': {
        const { identitySnapshot } = await import('../lib/account-move.js');
        for (const line of await identitySnapshot(User.sequelize)) console.log(line);
        break;
      }
      case 'set-user-email': {
        const { setUserEmail } = await import('../lib/account-move.js');
        await setUserEmail(User.sequelize, options.userId, options.email);
        User.cachedUsers.delete(options.userId);
        logger.info({ userId: options.userId }, 'user email changed and marked verified');
        break;
      }
      case 'import-firebase-verified': {
        if (!options.file) throw new Error('Please give the export file with --file');
        const { readFile } = await import('node:fs/promises');
        const { importFirebaseVerified } = await import('../lib/account-move.js');
        const exported = JSON.parse(await readFile(options.file, 'utf8'));
        const report = await importFirebaseVerified(User.sequelize, exported, { execute: !!options.execute });
        console.log(`import-firebase-verified: ${options.execute ? 'EXECUTED' : 'DRY RUN, nothing written (add --execute to write)'}`);
        console.log(JSON.stringify(report, null, 2));
        break;
      }

      case 'mark-firebase-verified': {
        const { markFirebaseVerified } = await import('../lib/account-move.js');
        const report = await markFirebaseVerified(User.sequelize, { execute: !!options.execute, includeNoMethod: !!options.includeNoMethod });
        console.log(`mark-firebase-verified: ${options.execute ? 'EXECUTED' : 'DRY RUN, nothing written (add --execute to write)'}`);
        console.log(JSON.stringify(report, null, 2));
        break;
      }

      case 'upgrade-db': {
        // The Sequelize schema sync already ran above (DB_FORCE_SYNC=true set for
        // this command). Now bring better-auth's OWN tables (account/session/
        // verification) up to date in the same deliberate maintenance step — they
        // are not Sequelize-managed, and without them credential sign-up 500s
        // before the verification-email hook. Fenced off the shared users table.
        const { runAuthMigrate } = await import('../scripts/auth-migrate.mjs');
        await runAuthMigrate(logger);
        break;
      }

      case 'normalise-orgs':
        console.log('Starting organisation normalisation...');
        try {
          // Find all calls with null organisationId and include the associated user
          const callsToUpdate = await Call.findAll({
            where: {
              organisationId: null
            },
            include: {
              model: User
            }
          });

          console.log(`Found ${callsToUpdate.length} calls with null organisationId`);

          let updatedCount = 0;
          let skippedCount = 0;

          for (const call of callsToUpdate) {
            if (call.User && call.User.organisationId) {
              // Update the call with the organisationId from the user
              await call.update({
                organisationId: call.User.organisationId
              });
              updatedCount++;
              console.log(`Updated call ${call.id} with organisationId ${call.User.organisationId} from user ${call.User.email}`);
            } else {
              skippedCount++;
              console.log(`Skipped call ${call.id} - user has no organisationId`);
            }
          }

          console.log(`Normalisation complete: ${updatedCount} calls updated, ${skippedCount} calls skipped`);
        } catch (err) {
          logger.error(err, 'Error during organisation normalisation');
          exit(1);
        }
        break;

      case 'usage':
        // Set default dates to last month if not provided
        if (!options.start || !options.end) {
          const now = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()));
          let lastMonth, lastMonthEnd;

          if (now.getMonth() === 0) {
            // January - last month is December of previous year
            lastMonth = new Date(Date.UTC(now.getUTCFullYear() - 1, 11, 1, 0, 0, 0));
            lastMonthEnd = new Date(Date.UTC(now.getUTCFullYear() - 1, 11, 31, 23, 59, 59));
          } else {
            // All other months
            lastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1, 0, 0, 0));
            lastMonthEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0, 23, 59, 59));
          }

          options.start = options.start || lastMonth.toISOString();
          options.end = options.end || lastMonthEnd.toISOString();
        }

        // Validate that only one of orgId, userId, or email is provided
        const providedFilters = [options.orgId, options.orgName, options.userId, options.email].filter(Boolean);
        if (providedFilters.length > 1) {
          throw new Error('Only one of --orgId, --orgName, --userId, or --email can be specified');
        }
        if (providedFilters.length === 0) {
          throw new Error('Must specify one of --orgId, --orgName, --userId, or --email');
        }

        const userInclude = {
          model: User,
          required: true,
        };
        let usageSpec = {

          where: {
            startedAt: {
              [Op.gte]: new Date(options.start),
              [Op.lte]: new Date(options.end)
            }
          },
          order: [['startedAt', 'ASC']],
          include: [
            userInclude,
            {
              model: Organisation,
              required: true
            },
            {
              model: Agent,
              required: false
            }
          ]
        };

        // Add the appropriate filter based on which option was provided
        if (options.orgId) {
          usageSpec.where = { ...(usageSpec.where || {}), organisationId: options.orgId };
        }
        else if (options.orgName) {
          usageSpec.where = {
            ...(usageSpec.where || {}),
            "$Organisation.name$": { [Op.iLike]: `%${options.orgName}%` }
          };
        }
        else if (options.userId) {
          userInclude.where = { id: options.userId };
        } else if (options.email) {
          userInclude.where = { email: emailIs(options.email) };
        }
        else {
          throw new Error('Must specify one of --orgId, --userId, or --email');
          exit(1);
        }
        logger.debug({ usageSpec }, 'starting query');
        try {

          let data = await Call.findAll(usageSpec);
          console.log({ length: data.length }, 'query done');
          let corrected = 0;
          let cdrs = data
            .map(c => {
              if (!c.duration) {
                c.duration || c.endedAt - c.startedAt;
              }
              return c;
            })
            .filter(record => !!record.duration)
            .map(c => {
              c.duration_s = Math.round(c.duration / 1000);
              c.billingDuration = Math.max(1, Math.ceil(c.duration / 1000 / 10) / 6);
              c.maxDuration = c.Agent?.options?.maxDuration || '305s';
              c.maxDuration = Math.max(1, Math.ceil(parseInt(c.maxDuration.replace(/s$/, '')) / 10) / 6);

              // We've fixed the bug that caused the issue, but this correction now allows manipulation when maxDuration is wound down on an agent
              //   some time after the call has ended. So we'll only correct if the maxDuration is at least 10 minutes.
              if ((Math.max(10, c.maxDuration) + 0.5 < c.billingDuration && c.modelName !== 'telephony:bridged-call')) {
                console.log('correcting call', c.id, 'where billingDuration', c.billingDuration, '> maxDuration', c.maxDuration);
                c.billingDuration = c.maxDuration;
                corrected++;
              }
              c.type = c.modelName?.replace(/.*\/([a-zA-Z0-9-_\.]+).*/, '$1').toLowerCase() || 'ultravox-70b';
              c.telephony = c.callerId.match(/^\+*[1-9]\d{1,14}$/) || c.calledId.match(/^\+*[1-9]\d{1,14}$/);
              return c;
            });
          
          const recordEntry = ({ acc, type, month, userEmail, duration }) => {
            acc[type] = acc[type] || {
              duration: 0,
              count: 0,
              month: {}
            };
            acc[type].month[month] = acc[type].month[month] || {
              duration: 0,
              count: 0,
              users: {}
            };
            acc[type].month[month].duration += duration;
            acc[type].month[month].count++;
            acc[type].duration += duration;
            acc[type].count++;
            acc[type].month[month].users[userEmail] = acc[type].month[month].users[userEmail] || {
              duration: 0,
              count: 0
            };
            acc[type].month[month].users[userEmail].duration += duration;
            acc[type].month[month].users[userEmail].count++;
          }
          const summary = cdrs.reduce((acc, c) => {
            let userEmail = c?.User?.email || 'unknown';
            let month = c.startedAt.toLocaleString('default', { month: 'long' });
            recordEntry({ acc, type: c.type, month, userEmail, duration: c.billingDuration });
            c.telephony && recordEntry({ acc, type: 'telephony', month, userEmail, duration: c.billingDuration });
            acc.totalCount++;
            acc.totalDuration += c.billingDuration;

            return acc;
          }, { telephony: { duration: 0, count: 0, month: {} }, totalDuration: 0, totalCount: 0 });

          Object.entries(summary).forEach(([type, typeData]) => {
            if (typeof typeData === 'object') {
              typeData.duration && (typeData.duration = Math.round(typeData.duration));
              Object.entries(typeData.month).forEach(([month, monthData]) => {
                if (typeof monthData === 'object') {
                  monthData.duration && (monthData.duration = Math.round(monthData.duration));
                  Object.entries(monthData.users).forEach(([userEmail, userData]) => {
                    if (typeof userData === 'object') {
                      userData.duration && (userData.duration = Math.round(userData.duration));
                    }
                  });
                };
              });
            }
          })
          summary.totalDuration = Math.round(summary.totalDuration);

          console.log({ summary, keys: Object.entries(summary) }, 'SUMMARY summary');



          const detail = cdrs.map(c => ([
            c.id,
            c.callerId,
            c.calledId,
            c?.User?.email,
            c?.Organisation?.name,
            c.startedAt.toISOString(),
            c.endedAt.toISOString(),
            c.duration_s,
            c.billingDuration,
            c.type
          ]));
          detail.unshift(['id', 'callerId', 'calledId', 'userEmail', 'userOrg', 'startedAt', 'endedAt', 'duration s', 'billing duration m']);
          const summaryOutput =
            Object.entries(summary).map(([type, typeData]) => {
              return typeof typeData === 'object' ? `  ${type}\n${typeData.month && Object.entries(typeData.month).map(([month, monthData]) => {
                return `    ${month}\n${monthData.users && Object.entries(monthData.users).map(([userEmail, userData]) => {
                  return `      ${userEmail}, ${userData.duration} mins, ${userData.count} calls`;
                }).join('\n') || ''}\n    Duration: ${monthData.duration} mins, Count: ${monthData.count} calls`;
              }).join('\n') || ''}\n  Duration(whole date range): ${typeData.duration} mins, Count: ${typeData.count} calls`: ''
            }).join('\n') + `\n  Total Duration: ${summary.totalDuration} mins, Total Count: ${summary.totalCount} calls`;
          console.log(`All calls for ${options.email || options.userId || options.orgId || options.orgName} from ${options.start} to ${options.end}`);
          if (options.detail) {
            console.log('--------------------------------');
            detail.forEach(c => console.log(c.join(', ')));
            console.log('--------------------------------');
          }
          console.log('Summary:');
          console.log(summaryOutput);
          console.log('--------------------------------');
          console.log(`dropped ${data.length - cdrs.length} calls with no duration`);
          console.log(`corrected ${corrected} calls where billingDuration > requested maxDuration`);

          // ---- Usage ledger (tokens / characters / minutes / invocations) ----
          // Summarise the broad usage ledger for the same period and principal.
          //  Unlike the minute summary above (derived from Call rows), this reads
          //  the usage_records table populated by all runtimes.
          try {
            const usageWhere = {
              createdAt: { [Op.gte]: new Date(options.start), [Op.lte]: new Date(options.end) }
            };
            if (options.orgId) usageWhere.organisationId = options.orgId;
            if (options.userId) usageWhere.userId = options.userId;
            if (options.email) {
              const users = await User.findAll({ where: { email: emailIs(options.email) }, attributes: ['id'] });
              usageWhere.userId = { [Op.in]: users.map(u => u.id) };
            }
            if (options.orgName) {
              const orgs = await Organisation.findAll({ where: { name: { [Op.iLike]: `%${options.orgName}%` } }, attributes: ['id'] });
              usageWhere.organisationId = { [Op.in]: orgs.map(o => o.id) };
            }
            const ledger = await UsageRecord.findAll({
              attributes: [
                'technology', 'provider', 'detail', 'unit',
                [Sequelize.fn('SUM', Sequelize.col('quantity')), 'quantity'],
                [Sequelize.fn('COUNT', Sequelize.col('id')), 'meters'],
              ],
              where: usageWhere,
              group: ['technology', 'provider', 'detail', 'unit'],
              order: [['technology', 'ASC'], ['provider', 'ASC'], ['detail', 'ASC'], ['unit', 'ASC']],
              raw: true,
            });
            console.log('--------------------------------');
            console.log('Usage ledger (tokens / characters / minutes):');
            if (!ledger.length) {
              console.log('  (no usage rows for this period)');
            } else {
              ledger.forEach(r => {
                console.log(`  ${r.technology} | ${r.provider || '-'} | ${r.detail || '-'} | ${r.unit}: ${Number(r.quantity)} (${Number(r.meters)} meters)`);
              });
            }
          } catch (ledgerErr) {
            logger.error(ledgerErr, 'usage ledger query error');
          }

          // ---- Costs ----
          // By billing time, as invoices are: the ledger above uses created_at,
          //  so a call that started before --start shows there but not here.
          try {
            const principal = [];
            const orgFilter = async (orgIds) => {
              // Rows with no organisation belong to the org of their user. The
              //  sweep attributes them; until then they would be left out.
              const members = await User.findAll({ where: { organisationId: { [Op.in]: orgIds } }, attributes: ['id'] });
              principal.push({
                [Op.or]: [
                  { organisationId: { [Op.in]: orgIds } },
                  { organisationId: null, userId: { [Op.in]: members.map(u => u.id) } },
                ]
              });
            };
            if (options.orgId) await orgFilter([options.orgId]);
            if (options.orgName) {
              const orgs = await Organisation.findAll({ where: { name: { [Op.iLike]: `%${options.orgName}%` } }, attributes: ['id'] });
              await orgFilter(orgs.map(o => o.id));
            }
            if (options.userId) principal.push({ userId: options.userId });
            if (options.email) {
              const users = await User.findAll({ where: { email: emailIs(options.email) }, attributes: ['id'] });
              principal.push({ userId: { [Op.in]: users.map(u => u.id) } });
            }
            const billedAt = Sequelize.literal('COALESCE("UsageRecord"."billed_at", "UsageRecord"."created_at")');
            const costs = await UsageRecord.findAll({
              attributes: [
                'technology', 'provider', 'detail', 'unit', 'finalised', 'costStatus', 'currency',
                [Sequelize.fn('SUM', Sequelize.col('quantity')), 'quantity'],
                [Sequelize.fn('COUNT', Sequelize.col('id')), 'meters'],
                [Sequelize.fn('SUM', Sequelize.col('cost_micros')), 'costMicros'],
              ],
              where: {
                [Op.and]: [
                  ...principal,
                  Sequelize.where(billedAt, { [Op.gte]: new Date(options.start), [Op.lte]: new Date(options.end) }),
                ]
              },
              group: ['technology', 'provider', 'detail', 'unit', 'finalised', 'costStatus', 'currency'],
              order: [['technology', 'ASC'], ['provider', 'ASC'], ['detail', 'ASC'], ['unit', 'ASC'], ['costStatus', 'ASC']],
              raw: true,
            });
            // cost_micros is 1e-6 of the currency (lib/rates.js MICROS_PER_PENNY).
            const money = (micros, currency) => `${(micros / 1e6).toFixed(4)} ${(currency || 'gbp').toUpperCase()}`;
            const status = r => (r.finalised ? (r.costStatus || 'not costed') : 'not finalised');
            const byStatus = {};
            const totals = {};
            console.log('--------------------------------');
            console.log('Costs by billing time (billed_at, or created_at for a row never costed):');
            if (!costs.length) {
              console.log('  (no usage rows for this period)');
            }
            costs.forEach(r => {
              const s = status(r);
              const meters = Number(r.meters);
              const cost = r.costMicros == null ? null : Number(r.costMicros);
              byStatus[s] = byStatus[s] || { meters: 0, costMicros: 0 };
              byStatus[s].meters += meters;
              if (cost != null) {
                byStatus[s].costMicros += cost;
                totals[r.currency || 'gbp'] = (totals[r.currency || 'gbp'] || 0) + cost;
              }
              console.log(`  ${r.technology} | ${r.provider || '-'} | ${r.detail || '-'} | ${r.unit} | ${s}: ${Number(r.quantity)} (${meters} meters)${cost != null ? `, ${money(cost, r.currency)}` : ''}`);
            });
            if (costs.length) {
              console.log('  Meters by status:');
              Object.entries(byStatus).forEach(([s, v]) => console.log(`    ${s}: ${v.meters}`));
              const currencies = Object.keys(totals);
              if (!currencies.length) console.log('  Total cost: none of these rows has a cost');
              currencies.forEach(c => console.log(`  Total cost: ${money(totals[c], c)}`));
            }
          } catch (costErr) {
            logger.error(costErr, 'usage cost query error');
          }

          exit(0);
        } catch (err) {
          logger.error(err, 'query error');
          exit(1);
        }
        break;

      case 'purge-invocation-logs': {
        const { cutoffFromDays, purgeInvocationLogs } = await import('../lib/retention.js');
        const result = await purgeInvocationLogs({
          sequelize: InvocationLog.sequelize,
          cutoff: cutoffFromDays(options.days ?? 30),
          execute: !!options.execute,
          limit: options.limit,
          log: (data, msg) => logger.info(data, msg),
        });
        printPurgeResult('purge-invocation-logs', result);
        break;
      }

      default:
        throw new Error(`unrecognised command: ${command}`);
    }

  }
  catch (e) {
    logger.error(e, 'error');
    exit(1);
  }
  finally {
    // Keep a failure's exit code: cron jobs read it.
    exit(process.exitCode ?? 0);
  }
}



main().catch(e => {
  logger.error(e, 'error');
  exit(1);
});

function exit(code) {
  process.exitCode = code;
  started && started()
    .then(() => {
      logger.debug('database stopped');
    });
}


