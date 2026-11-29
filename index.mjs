import dotenv from 'dotenv';
import fs from 'fs';
import yaml from 'js-yaml';
import express from 'express';
import openapi from 'express-openapi';
import Voices from './lib/voices/index.js';
import cors from "cors";
import { corsOrigins } from './lib/cors-origins.js';
import logger, { serializers as loggerSerializers } from './lib/logger.js';
import PinoHttp from 'pino-http';
import { createServer } from 'http';
import createWsServer from './lib/ws-handler.js';
import { cleanHandlers } from './lib/handlers/index.js';
import { buildInfo, describeBuild } from './lib/build-info.js';
import { listenPort } from './lib/listen-port.js';
import { clearPlaceholders } from './lib/env-placeholders.js';
import { writeGoogleCredential } from './lib/google-credential.js';
import { componentsForValidation } from './lib/openapi-validation-doc.js';

logger.info('starting up');
// Which code is this? (baked BUILD_COMMIT/BRANCH/TAG in images, git in dev) —
// makes stale deploys visible in the boot log.
logger.info(buildInfo(), `build version: ${describeBuild()}`);
dotenv.config();
{
  const placeholders = clearPlaceholders();
  if (placeholders.length) {
    logger.warn({ names: placeholders }, `treating placeholder values (<...>) as unset: ${placeholders.join(', ')}`);
  }
  // A missing POSTGRES_PORT already stops lib/database.js at load with a bare
  // "Invalid URL". The others fall back to pg defaults, so they only warn.
  const missingDb = ['POSTGRES_HOST', 'POSTGRES_PORT', 'POSTGRES_DB', 'POSTGRES_USER'].filter((name) => !process.env[name]);
  if (missingDb.includes('POSTGRES_PORT')) {
    logger.fatal(`cannot start: set ${missingDb.join(', ')} (see environment-example)`);
    process.exit(1);
  } else if (missingDb.length) {
    logger.warn(`${missingDb.join(', ')} unset: using the Postgres client defaults`);
  }
  const credential = writeGoogleCredential();
  if (credential.status === 'written') {
    logger.info({ path: credential.path, bytes: credential.bytes }, 'wrote Google credential');
  } else if (credential.status === 'failed') {
    logger.warn(credential, 'could not write the Google credential file');
  }
}


const server = express();
const httpServer = createServer(server);
const wsServer = createWsServer({ server: httpServer, logger });

let apiDoc;

try {
  apiDoc = yaml.load(fs.readFileSync('./api/api-doc.yaml', 'utf8'));
}
catch (e) {
  logger.error(e, 'Couldn\'t load API spec');
  process.exit(1);
}

const port = listenPort();

if (process.env.NODE_ENV === 'development') {
  apiDoc.servers.unshift({ url: `http://localhost:${port}/api` });
}
else if (process.env.NODE_ENV === 'feature') {
  apiDoc.servers.unshift({ url: `https://llm-agent-feature.aplisay.com/api` });
}
else if (process.env.NODE_ENV === 'staging') {
  apiDoc.servers.unshift({ url: `https://llm-agent-staging.aplisay.com/api` });
}

// CORS first — it must apply to the Better-Auth routes (mounted next) as well as
// the API. `set-auth-token` is exposed so the SPA can capture the bearer token
// from the cross-origin sign-in response.
server.use(cors({
  origin: corsOrigins(),
  allowedHeaders: ['Cookie', 'Link', 'Content-Type', 'Authorization'],
  exposedHeaders: ['Link', 'set-auth-token'],
  credentials: true,
  preflightContinue: true,

}));

// Better-Auth (parallel to Firebase) must mount BEFORE express.json — its node
// handler reads the raw request body. Inert unless BETTER_AUTH_ENABLED=true.
// The client-ip gate runs first: it strips `x-client-ip` unless the request
// carries the AUTH_PROXY_SECRET the polite-ai BFF uses to forward the real
// end-user IP — that header is what better-auth keys its per-client rate
// limits on (advanced.ipAddress in lib/auth/index.js), so it must never be
// spoofable by a direct caller.
const { auth: betterAuth } = await import('./lib/auth/index.js');
if (betterAuth) {
  const { toNodeHandler } = await import('better-auth/node');
  const { createAuthProxyGate } = await import('./lib/auth/auth-proxy-gate.js');
  const { mountBetterAuth } = await import('./lib/auth/mount.js');
  mountBetterAuth(server, {
    gate: createAuthProxyGate({ secret: process.env.AUTH_PROXY_SECRET, logger }),
    handler: toNodeHandler(betterAuth),
  });
  logger.info('mounted better-auth at /api/auth/*');
}

// Tariff decks are whole carrier rate sheets (100k+ prefix rows → tens of MB of
// JSON), so parse those with a much larger limit. Mounted BEFORE the global 5mb
// parser: body-parser marks the body parsed and the global parser then skips it,
// so every OTHER route keeps the tight 5mb cap.
server.use('/api/tariffs', express.json({ limit: '48mb' }));
server.use(express.json({ limit: '5mb' }));
const pino = PinoHttp({
  logger,
  // Never write credentials into Cloud Logging: /api/oauth-handoff (behind this
  // logger) is cookie-authenticated with the better-auth session cookie, and
  // every API request carries a bearer Authorization — the default req
  // serializer would log both verbatim.
  redact: { paths: ['req.headers.cookie', 'req.headers.authorization'], censor: '[redacted]' },
  serializers: loggerSerializers,
});

server.use(pino);

// Rate limiters for abuse-prone / unauthenticated paths. Mounted BEFORE the auth
// middleware and express-openapi so they shed load ahead of any DB work or the
// route handler. (The /api/auth/* limiter is configured inside better-auth in
// lib/auth/index.js, mounted further up.)
const { signupLimiter, webhookLimiter, roomJoinLimiter, oauthHandoffLimiter, callLogLimiter } = await import('./middleware/rate-limit.js');
server.use('/api/users/signup', signupLimiter);              // global cap
server.use('/api/hooks', webhookLimiter);                    // per-IP
server.use('/api/rooms/:listenerId/join', roomJoinLimiter);  // per-IP, before auth

// OAuth → polite-ai BFF session hand-off (Google sign-in). Registered BEFORE the
// auth middleware: the browser arriving here is mid-OAuth and authenticates via
// its better-auth session cookie, not a bearer token. No-op when better-auth is
// disabled or no polite-ai origin is configured.
if (betterAuth) {
  const { default: mountOauthHandoff } = await import('./lib/auth/oauth-handoff.js');
  mountOauthHandoff(server, logger, { limiter: oauthHandoffLimiter });
}

if (process.env.AUTHENTICATE_USERS === "NO") {
  logger.warn('AUTHENTICATE_USERS=NO is no longer supported and is ignored: every request needs an API key. Run `yarn bootstrap` to create the first one (docs/running.md).');
}
{
  const { default: initAuth } = await import('./middleware/auth.js');
  initAuth(server, logger);
}

// Per-principal cap on the bulk call-log reads. Mounted AFTER the auth
// middleware (it keys on res.locals.user) and BEFORE express-openapi so an
// over-limit request never reaches the DB. See middleware/rate-limit.js.
server.use(['/api/calls/:callId/logs', '/api/calls/:callId/invocation-log'], callLogLimiter);

// Bounded concurrency on the same two reads: at most a few in flight per
// process, below the Sequelize pool size, so they can never hold every
// connection while the workers' agent-db calls queue. Mounted AFTER the
// limiter (a client over its rate limit never takes a slot) and BEFORE
// express-openapi so an over-cap request never reaches the DB.
{
  const { callLogGateConfig, createCallLogGate } = await import('./middleware/concurrency-gate.js');
  const gateConfig = callLogGateConfig();
  if (gateConfig.clamped) {
    logger.warn(gateConfig, 'CALL_LOG_MAX_CONCURRENT clamped below the Sequelize pool size');
  }
  logger.info(gateConfig, 'call-log concurrency gate');
  server.use(
    ['/api/calls/:callId/logs', '/api/calls/:callId/invocation-log'],
    createCallLogGate(gateConfig, logger),
  );
}

// The validators hold a copy of every component schema per operation, so they get
// the schemas without prose; /api-docs serves the full ones. See lib/openapi-validation-doc.js.
const publishedComponents = apiDoc.components;
apiDoc.components = componentsForValidation(apiDoc.components);
// Nothing calls res.validateResponse, so don't build a response validator per operation:
// they cost about 50 MB of heap and part of every start.
const NO_RESPONSE_VALIDATION = 'x-express-openapi-disable-response-validation-middleware';
apiDoc[NO_RESPONSE_VALIDATION] = true;

// Check for private API exposure flag (support multiple naming conventions)
const shouldExposePrivateApis = process.env.EXPOSE_PRIVATE_APIS === 'true' || process.env.EXPOSE_PRIVATE_APIS === '1';
// Create a path filter to exclude private endpoints when not exposed
const securityFilter = (req, res) => {
  req.apiDoc.components = publishedComponents;
  delete req.apiDoc[NO_RESPONSE_VALIDATION];
  // Hide all /agent-db* paths from Swagger output unless explicitly enabled
  if (!shouldExposePrivateApis && req?.apiDoc?.paths) {
    for (const path of Object.keys(req.apiDoc.paths)) {
      if (path.startsWith('/agent-db')) delete req.apiDoc.paths[path];
    }
  }
  logger.debug({ paths: req.apiDoc.paths, shouldExposePrivateApis }, 'after pathFilter');
  res.status(200).json(req.apiDoc);
};

const openapiReady = openapi.initialize({
  app: server,
  apiDoc,
  exposeApiDocs: true,
  docsPath: "/api-docs",
  dependencies: { wsServer, logger, voices: new Voices(logger) },
  paths: './api/paths',
  promiseMode: true,
  errorMiddleware: (await import('./middleware/errors.js')).default,
  securityFilter
});

// First API key for a new self-hosted instance. Does nothing once any user exists.
// Started before listen(): the auth middleware holds requests until it settles.
{
  const { bootstrapFromEnv } = await import('./lib/bootstrap.js');
  bootstrapFromEnv({ log: logger })
    .catch((err) => logger.error({ err: err.message }, 'bootstrap failed: no API key was created'));
}

// Listen only once the routes and boot-time schema work are done: initialize() builds the
// routes after it returns, so an earlier listen passes a TCP probe while nothing can answer.
{
  const { databaseStarted } = await import('./lib/database.js');
  await Promise.all([openapiReady, databaseStarted]);
}

httpServer.listen(port, () => {
  logger.info(`Server listening at http://localhost:${port}`);
});

{
  const { configStatus, formatStatus } = await import('./lib/config-status.js');
  configStatus()
    .then((status) => logger.info(status, `configuration (also GET /api/health, yarn doctor):\n${formatStatus(status)}`))
    .catch((err) => logger.warn({ err: err.message }, 'could not work out the configuration status'));
}

// Start the reaper only in the server: importing database code from a CLI must not alter chat liveness. See PR #291.
const { startChatSessionReaper, startChatOwnershipListener, releaseAllChatSessions } = await import('./lib/text-chat.js');
startChatSessionReaper({ log: logger });
// Settles custom voice creates whose background work was lost (docs/implementation/custom-voices.md).
const { startCustomVoiceSweeper } = await import('./lib/custom-voices/index.js');
startCustomVoiceSweeper({ log: logger });
// Removed directory entries and extensions are purged after 30 days.
const { startDirectoryPurge } = await import('./lib/pbx/purge.js');
startDirectoryPurge({ log: logger });
// The monthly charge for each extension, checked once an hour.
const { startExtensionCharges } = await import('./lib/extension-charge.js');
const { databaseStarted: chargesReady, Trunk: trunkModel } = await import('./lib/database.js');
startExtensionCharges({ log: logger, databaseStarted: chargesReady });
// A phone system leg on a trunk not flagged chargeable is not charged and skips the outbound policy.
{
  const { unflaggedPhoneSystemTrunks } = await import('./lib/outbound-trunk-check.js');
  const { sequelize } = trunkModel;
  chargesReady
    .then(() => unflaggedPhoneSystemTrunks((sql, replacements) => sequelize.query(sql, { replacements, type: sequelize.QueryTypes.SELECT })))
    .then((trunks) => {
      if (trunks.length) logger.warn({ trunks }, 'phone system legs use trunks not flagged chargeable: flag each platform trunk (yarn doctor lists them)');
    })
    .catch((err) => logger.debug({ err: err?.message }, 'could not check the trunks of phone system numbers'));
}
// Phones removed while the vendor's redirect service was down are released there later.
const { startRedirectSweep } = await import('./lib/provisioning/phones.js');
const { databaseStarted: redirectSweepReady } = await import('./lib/database.js');
startRedirectSweep({ log: logger, databaseStarted: redirectSweepReady });
// Answer other processes asking for a chat session this one holds (a client
// reconnected through the load balancer to a different pod). Server only,
// for the same reason as the reaper.
startChatOwnershipListener({ log: logger });

process.on('SIGINT', cleanupAndExit);
process.once('SIGTERM', cleanupAndExit);
process.on('SIGUSR2', cleanupAndExit);

async function cleanup() {
  logger.debug({}, `beforeExit: applications running`);
  // Hand every chat session this process holds back to the database first, so
  // the clients whose sockets die with this process re-attach on another one
  // and carry on, instead of starting over.
  await releaseAllChatSessions({ log: logger });
  await cleanHandlers();
  logger.debug({}, `cleanup: applications cleaned`);
}

async function cleanupAndExit() {
  await cleanup();
  process.exit(-1);
}

