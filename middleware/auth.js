import { Instance, User, AuthKey, Organisation } from '../lib/database.js';
import { scopeWhereForUser } from '../lib/scope.js';
import { auth as betterAuth } from '../lib/auth/index.js';
import { fromNodeHeaders } from 'better-auth/node';
import { effectivePermissions, statementsFor, intersectStatements, keyRestrictionStatements, can, ORGANISATION_RBAC_ATTRIBUTES } from '../lib/auth/permissions.js';
import { effectiveAllowedModels } from '../lib/auth/model-access.js';
import { presentAttributes } from '../lib/schema-guards.js';
import { isBootstrapSuperAdmin } from '../lib/admin-gate.js';
import { bootstrapSettled } from '../lib/bootstrap.js';
import { timingSafeEqual } from 'node:crypto';

const UNKNOWN_TOKEN = 'Authentication error: unknown API key or token';
const FIREBASE_RETIRED = {
  message: 'firebase_sign_in_retired',
  detail: 'This sign-in method has been replaced. Reload the page and sign in again.',
};

// Read without checking the signature: the answer can only be a refusal.
function isFirebaseIdToken(token) {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    return typeof payload?.iss === 'string' && payload.iss.startsWith('https://securetoken.google.com/');
  }
  catch {
    return false;
  }
}

/**
 * Constant-time token comparison, for a secret presented by an untrusted
 * caller. Length is compared first because timingSafeEqual throws on a length
 * mismatch rather than returning false.
 */
function tokensMatch(presented, expected) {
  const a = Buffer.from(String(presented), 'utf8');
  const b = Buffer.from(String(expected), 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

const BA_SESSION_TTL_MS = 60_000;
const BA_SESSION_MAX = 5000;
const baSessionCache = new Map(); // token -> { user, exp }

function getCachedBaUser(token) {
  const hit = baSessionCache.get(token);
  if (hit && hit.exp > Date.now()) return hit.user;
  if (hit) baSessionCache.delete(token);
  return null;
}
function setCachedBaUser(token, user) {
  if (baSessionCache.size >= BA_SESSION_MAX) {
    const now = Date.now();
    for (const [k, v] of baSessionCache) if (v.exp <= now) baSessionCache.delete(k);
    if (baSessionCache.size >= BA_SESSION_MAX) baSessionCache.delete(baSessionCache.keys().next().value);
  }
  baSessionCache.set(token, { user, exp: Date.now() + BA_SESSION_TTL_MS });
}

// Provisional gate: a loaded HUMAN principal (better-auth or Firebase) must be
// status==='active' to perform API operations. provisional/suspended/deactivated
// — or a status-less row we couldn't load — is blocked fail-CLOSED with a 403
// `account_pending`. System (x-shared-token), instance join tokens, and AuthKey
// principals never reach this gate: their branches call next() earlier.
function isActive(user) {
  const status = (user && typeof user.get === 'function') ? user.get('status') : user?.status;
  return status === 'active';
}
// A user WITH an organisationId must have a loaded, ACTIVE org. Fail-closed: a
// missing org row (load failed / dangling FK) blocks. Org-less users are unbound.
function orgStatusActive(user) {
  if (!user || user.organisationId == null) return true;
  const org = user.Organisation;
  if (!org) return false;
  const status = (typeof org.get === 'function') ? org.get('status') : org.status;
  return status === 'active';
}

// Account gate: a loaded HUMAN/AuthKey principal must be status==='active' AND
// (unless cross-tenant) belong to an active organisation. Blocks fail-CLOSED.
function gateAccount(res) {
  const u = res.locals.user;
  if (!isActive(u)) {
    res.status(403).json({ message: 'account_pending', detail: 'Your account is awaiting activation.' });
    return false;
  }
  // Cross-tenant principals (super/support/bootstrap) are not bound to an org's status.
  if (!can(u, 'organisation', 'readAll') && !orgStatusActive(u)) {
    res.status(403).json({ message: 'organisation_inactive', detail: 'Your organisation is not active.' });
    return false;
  }
  return true;
}

async function loadOrganisation(user) {
  if (!user.organisationId || user.Organisation) return;
  user.Organisation = await Organisation.findByPk(user.organisationId, {
    attributes: presentAttributes(Organisation, ORGANISATION_RBAC_ATTRIBUTES),
  });
}

// Resolve and memoise a principal's RBAC state once per request (R1/R2):
//   user._effectivePermissions = org baseline ∪ user grants  (lib/auth/permissions.js)
//   user._allowedModels        = unioned model-prefix allow-list, null = unrestricted
// The organisation row is eager-loaded when not already attached. Bootstrap
// super-admins (ADMIN_USER_IDS / x-shared-token) get full perms regardless of
// stored role, so the first super admin exists before any role is assigned.
// A key's roleRestriction still narrows a bootstrap super-admin's key.
// Mutates and returns `user`. Resolved values ride the BA/AuthKey caches, so an
// org/role change lags up to the cache TTL (~60s) — the accepted trade.
async function attachRbac(user) {
  if (!user || user.isSystem) return user;
  const keyRestriction = keyRestrictionStatements(user._roleRestriction);
  const bootstrap = isBootstrapSuperAdmin(user);
  if (bootstrap && !keyRestriction) {
    user._effectivePermissions = statementsFor('superAdmin');
    user._allowedModels = null;
    // GET /api/me reports the organisation from this row. These permissions
    // do not depend on it, so a failed read must not stop the request.
    await loadOrganisation(user).catch(() => {});
    return user;
  }
  // Also for a restricted bootstrap key: without organisation:readAll, gateAccount
  // checks the owner's organisation, and fails closed when it is not loaded.
  if (user.organisationId && !user.Organisation) {
    try {
      await loadOrganisation(user);
    } catch (e) {
      // FAIL CLOSED: never proceed with user-only perms (which would silently drop
      // org-level allowedModels / permission restrictions). Reject the request.
      throw new Error('Failed to load organisation for RBAC');
    }
  }
  user._effectivePermissions = bootstrap ? statementsFor('superAdmin') : effectivePermissions(user, user.Organisation);
  user._allowedModels = bootstrap ? null : effectiveAllowedModels(user, user.Organisation);
  // AuthKey principals: a key can never exceed its owner — intersect its effective
  // perms with the key's roleRestriction (§4.6). null/legacy => no change; {} => none.
  if (keyRestriction) user._effectivePermissions = intersectStatements(user._effectivePermissions, keyRestriction);
  return user;
}

// firebase-admin is an optional dependency, and only a token that is neither an
// API key nor a better-auth session reaches it. So it is loaded on first use:
// an instance that uses API keys alone never needs the package or Google credentials.
let firebaseLoading;
function loadFirebase(logger) {
  firebaseLoading ??= (async () => {
    try {
      const { initializeApp, applicationDefault } = await import('firebase-admin/app');
      const firebase = await import('firebase-admin/auth');
      initializeApp({
        credential: applicationDefault(),
        databaseURL: `https://${process.env.GOOGLE_PROJECT_ID}`
      });
      return firebase;
    }
    catch (e) {
      logger.error({ e }, 'firebase auth error');
      return null;
    }
  })();
  return firebaseLoading;
}

// Firebase users seen by this process, so each is logged once. The log shows
// when nobody signs in through Firebase any more.
const firebaseUsersSeen = new Set();

function init(app, logger) {

  // Install a route that looks for an access token and tries to work out what sort of token it is

  app.use(async (req, res, next) => {
    if (
      req.method === 'OPTIONS'
      || req.path === '/api/health'
      || req.originalUrl.startsWith('/api/api-docs') 
      || req.originalUrl.startsWith('/api/hooks')
      || req.originalUrl.startsWith('/api/auth')
      || req.originalUrl.startsWith('/api/users/signup')
     ) {
      next();
      return;
    }

    // agent-db routes are internal-only: they must be called with x-shared-token.
    // Tenant auth (Firebase / AuthKey) must never be able to access these routes.
    // Match the way the router does: on the parsed path, ignoring case.
    const isAgentDbPath = /^\/api\/agent-db(\/|$)/i.test(req.path);
    
    // A b2bua node announcing itself needs exactly one route, and it runs on
    // the most exposed machines in the estate — internet-facing SIP, reachable
    // from any address the firewall admits. Handing it SHARED_API_TOKEN, which
    // the check below accepts on *every* route and turns into a full system
    // principal, would mean that compromising one SIP node yields complete
    // internal-API control including stored credentials and super-admin
    // permissions. So the heartbeat gets its own token, scoped to its own route
    // and nothing else — not even reading the fleet list back.
    //
    // SHARED_API_TOKEN still works here, so nodes can be moved onto the scoped
    // token without a coordinated deploy; drop it from the node bundles once
    // they all carry B2BUA_HEARTBEAT_TOKEN.
    const heartbeatToken = process.env.B2BUA_HEARTBEAT_TOKEN;
    const presentedToken = req.headers['x-shared-token'];
    if (heartbeatToken && presentedToken && tokensMatch(presentedToken, heartbeatToken)) {
      if (!req.originalUrl.startsWith('/api/agent-db/b2bua-nodes')) {
        res.status(403).json({ message: 'Forbidden: this token is scoped to the b2bua node heartbeat' });
        return;
      }
      res.locals.user = {
        id: 'b2bua-node',
        user_id: 'b2bua-node',
        name: 'b2bua node (heartbeat)',
        isB2buaNode: true
      };
      res.locals.user.sql = { where: { userId: 'system' } };
      next();
      return;
    }

    // Call control gets its own token and its own paths. It decides routing
    // for every organisation, so a worker's shared token must not open these
    // paths, and this token opens nothing else. With no token set the paths
    // are closed.
    const isPbxPath = /^\/api\/agent-db\/pbx(\/|$)/i.test(req.path);
    const callctlToken = process.env.CALLCTL_SHARED_TOKEN;
    const presentedCallctl = req.headers['x-callctl-token'];
    const isCallctl = Boolean(callctlToken && presentedCallctl && tokensMatch(presentedCallctl, callctlToken));
    if (isPbxPath || presentedCallctl) {
      if (!isPbxPath || !isCallctl) {
        res.status(403).json({ message: 'Forbidden: these routes take the call control token only' });
        return;
      }
      res.locals.user = {
        id: 'callctl',
        user_id: 'callctl',
        name: 'Call control (internal)',
        isCallControl: true
      };
      res.locals.user.sql = { where: { userId: 'system' } };
      next();
      return;
    }

    // Check for shared token for internal API calls
    const sharedToken = process.env.SHARED_API_TOKEN;
    if (sharedToken && req.headers['x-shared-token'] === sharedToken) {
      // Create a system user for internal API calls
      res.locals.user = {
        id: 'system',
        user_id: 'system',
        name: 'System User (Internal API)',
        isSystem: true
      };
      res.locals.user.sql = { where: { userId: 'system' } };
      next();
      return;
    }

    if (isAgentDbPath) {
      res.status(403).json({ message: 'Forbidden: agent-db is internal only' });
      return;
    }
    try {
      const [bearer, token] = (req.headers?.authorization && req.headers?.authorization?.split(" ")) || [];
      if (bearer === 'Bearer' && token) {
        let type, instance;
        try {
          ([type, instance] = atob(token).split(':'));
        }
        catch (e) {
        }
        req.log.debug({ type, instance, path: req.path }, 'token type');
        // Single use join token
        if (type === 'instance') {
          if (req.path === `/api/rooms/${instance}/join`) {
            let dbInstance = await Instance.findByPk(instance);
            if (dbInstance && dbInstance.key === token) {
              res.locals.instance = dbInstance;
              next();
            }
            else {
              throw new Error('Instance token auth error');
            }
          }
          else {
            throw new Error('Path instance token error, check path');
          }
        }
        // Some other bearer token
        else if (type !== 'instance') {
          // A key from BOOTSTRAP_API_KEY may still be on its way into a new database.
          await bootstrapSettled();
          // Check for a static auth key.
          let { user, expiry } = await AuthKey.verify(token) || {};
          if (user) {
            await attachRbac(user);
            res.locals.user = user;
            res.locals.userAuth = true;
            res.locals.userAuthExpiry = expiry;
            res.locals.user.sql = { where: scopeWhereForUser(user) };
            res.locals.userAuth = true;
            if (!gateAccount(res)) return;   // owner must be active + org active (key never outlives owner)
            next();
          }
          else {
            // Better-Auth session (parallel to Firebase). The session token is
            // carried as a Bearer token via the bearer plugin. Resolved sessions
            // are cached in-process (keyed on the token) so getSession's Postgres
            // lookup runs at most once per token per TTL; getSession returns null
            // for a non-Better-Auth token (e.g. a Firebase JWT) without a DB read,
            // so we fall through to Firebase verification below.
            let baUser = getCachedBaUser(token);
            if (!baUser && betterAuth) {
              try {
                const session = await betterAuth.api.getSession({ headers: fromNodeHeaders(req.headers) });
                if (session?.user) {
                  baUser = await User.findByPk(session.user.id);
                  if (baUser) setCachedBaUser(token, baUser);
                }
              }
              catch (e) {
                req.log.debug({ e: e.message }, 'not a better-auth session');
              }
            }
            if (baUser) {
              // Unified table: the Better-Auth user row IS our app `users` row.
              await attachRbac(baUser);
              res.locals.user = baUser;
              res.locals.userAuth = true;
              res.locals.user.sql = { where: scopeWhereForUser(res.locals.user) };
              if (!gateAccount(res)) return;   // provisional/suspended user or inactive org => 403
              next();
            }
            else if (process.env.FIREBASE_SIGN_IN === 'refuse') {
              if (isFirebaseIdToken(token)) {
                res.status(401).json(FIREBASE_RETIRED);
                return;
              }
              throw new Error(UNKNOWN_TOKEN);
            }
            else {
              const firebase = await loadFirebase(logger);
              if (!firebase) {
                throw new Error(UNKNOWN_TOKEN);
              }
              let user;
              try {
                user = await firebase
                  .getAuth()
                  .verifyIdToken(token);
              }
              catch (e) {
                // No Firebase project on this instance: say the key is unknown,
                // not that Firebase needs a project id.
                if (e?.code === 'auth/invalid-credential') {
                  throw new Error(UNKNOWN_TOKEN, { cause: e });
                }
                throw e;
              }
              req.log.debug({ user, token }, 'firebase auth');
              if (user) {
                res.locals.user = await User.import({ ...user, id: user.user_id });
                if (!firebaseUsersSeen.has(user.user_id)) {
                  firebaseUsersSeen.add(user.user_id);
                  logger.info({ userId: user.user_id }, 'firebase sign-in used');
                }
                await attachRbac(res.locals.user);
                res.locals.user.sql = { where: scopeWhereForUser(res.locals.user) };
                if (!gateAccount(res)) return;   // suspended user or inactive org => 403
                next();
              }
              else {
                throw new Error('firebase auth error');
              }
            }
          }
        }
      }
      else {
          throw new Error(`Authentication error: no Auth header!`);
      }
    }
    catch (e) {
      req.log.error({ message: e.message, error: e.stack, cause: e.cause?.message }, 'Auth error');
      res.status(401)
        .json({ message: e.message || `Authentication error` });
    }
  });
}

export default init;
