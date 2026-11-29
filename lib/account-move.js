/**
 * Admin helpers for moving legacy (Firebase) sign-ins to better-auth. Called
 * by tools/agent-admin.js. Each takes a Sequelize instance and reads no
 * settings, so tests can run them on their own database.
 *
 * None of them prints an API key or an email address.
 */
import { createHash } from 'node:crypto';

const LEGACY = `coalesce(signup_method, 'firebase') = 'firebase'`;

async function tableExists(sequelize, table) {
  const [[row]] = await sequelize.query('SELECT to_regclass(:table) IS NOT NULL AS present', { replacements: { table } });
  return row.present;
}

/** Counts that say how many legacy users there are and how far the move has gone. */
export async function authCensus(sequelize) {
  const one = async (sql) => (await sequelize.query(sql))[0];
  const byStatus = await one(
    `SELECT coalesce(signup_method, '(none)') AS method, status::text AS status, count(*)::int AS users
       FROM users GROUP BY 1, 2 ORDER BY 1, 2`,
  );
  const [legacy] = await one(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE status = 'active')::int AS active,
            count(*) FILTER (WHERE email_verified IS TRUE)::int AS verified,
            count(*) FILTER (WHERE email_verified IS FALSE)::int AS unverified,
            count(*) FILTER (WHERE email_verified IS NULL)::int AS verified_unknown,
            count(*) FILTER (WHERE email <> lower(email))::int AS mixed_case,
            count(*) FILTER (WHERE email IS NULL OR email = '')::int AS no_email
       FROM users WHERE ${LEGACY}`,
  );
  const [keys] = await one(
    `SELECT count(DISTINCT u.id)::int AS users_with_live_keys, count(k.key)::int AS live_keys
       FROM users u JOIN auth_keys k ON k.user_id = u.id
      WHERE ${LEGACY} AND (k.expires IS NULL OR k.expires > now())`,
  );
  const [clashes] = await one(
    `SELECT count(*)::int AS addresses FROM (
       SELECT lower(email) FROM users WHERE email IS NOT NULL AND email <> '' GROUP BY 1 HAVING count(*) > 1
     ) c`,
  );
  let moved = null;
  if (await tableExists(sequelize, 'account')) {
    moved = await one(
      `SELECT a."providerId" AS provider, count(DISTINCT a."userId")::int AS users
         FROM account a JOIN users u ON u.id = a."userId"
        WHERE ${LEGACY.replaceAll('signup_method', 'u.signup_method')}
        GROUP BY 1 ORDER BY 1`,
    );
    const [[notMoved]] = await sequelize.query(
      `SELECT count(*)::int AS users FROM users u
        WHERE ${LEGACY.replaceAll('signup_method', 'u.signup_method')}
          AND NOT EXISTS (SELECT 1 FROM account a WHERE a."userId" = u.id)`,
    );
    moved = { byProvider: moved, notMoved: notMoved.users };
  }
  return { byStatus, legacy, keys, emailClashes: clashes.addresses, moved };
}

/**
 * One tab-separated line per user with the fields the move must not change,
 * and a hash of the user's keys (never the keys). Two snapshots taken before
 * and after must be the same.
 */
export async function identitySnapshot(sequelize) {
  const [rows] = await sequelize.query(
    `SELECT u.id, u.organisation_id, u.role, u.permissions, u.allowed_models, u.agent_limit, u.status::text AS status,
            u.rate_history,
            coalesce(json_agg(json_build_array(k.key, k.role_restriction, k.expires, k.brand) ORDER BY k.key)
                     FILTER (WHERE k.key IS NOT NULL), '[]') AS keys
       FROM users u LEFT JOIN auth_keys k ON k.user_id = u.id
      GROUP BY u.id ORDER BY u.id`,
  );
  const json = (v) => (v == null ? '' : JSON.stringify(v));
  return rows.map((r) => [
    r.id, r.organisation_id ?? '', r.role ?? '', json(r.permissions), json(r.allowed_models), r.agent_limit ?? '',
    r.status, json(r.rate_history), r.keys.length,
    createHash('sha256').update(JSON.stringify(r.keys)).digest('hex'),
  ].join('\t'));
}

/**
 * Changes a user's email, for support, after they have checked who the person
 * is. Marks it verified, so the person can then reset the password at the new
 * address. Refuses an address another row has.
 */
export async function setUserEmail(sequelize, userId, email) {
  const address = String(email || '').trim().toLowerCase();
  if (!userId || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) throw new Error('Needs a user id and a valid email');
  return sequelize.transaction(async (transaction) => {
    const [[clash]] = await sequelize.query(
      'SELECT id FROM users WHERE lower(email) = :address AND id <> :userId LIMIT 1',
      { replacements: { address, userId }, transaction },
    );
    if (clash) throw new Error('Another user has that email');
    const [, result] = await sequelize.query(
      'UPDATE users SET email = :address, email_verified = true, updated_at = now() WHERE id = :userId',
      { replacements: { address, userId }, transaction },
    );
    if (!result.rowCount) throw new Error('No such user');
    return { userId };
  });
}

/**
 * Sets email_verified from the legacy provider's own user export
 * (`firebase auth:export <file> --format=json`), where it says verified and
 * the address matches the row. Legacy sign-ins wrote null here, which blocks
 * linking. Reports only, unless `execute` is set.
 */
export async function importFirebaseVerified(sequelize, exported, { execute = false } = {}) {
  const users = Array.isArray(exported?.users) ? exported.users : null;
  if (!users) throw new Error('Not a user export: no users array');
  const report = { inExport: users.length, verifiedInExport: 0, noRow: 0, emailDiffers: 0, alreadyVerified: 0, toSet: 0, set: 0, providers: {} };
  for (const entry of users) {
    for (const p of entry.providerUserInfo || []) report.providers[p.providerId] = (report.providers[p.providerId] || 0) + 1;
    if (!(entry.localId && entry.email && entry.emailVerified === true)) continue;
    report.verifiedInExport += 1;
    const [[row]] = await sequelize.query('SELECT email, email_verified FROM users WHERE id = :id', { replacements: { id: entry.localId } });
    if (!row) { report.noRow += 1; continue; }
    if (String(row.email || '').toLowerCase() !== String(entry.email).toLowerCase()) { report.emailDiffers += 1; continue; }
    if (row.email_verified === true) { report.alreadyVerified += 1; continue; }
    report.toSet += 1;
    if (execute) {
      const [, result] = await sequelize.query(
        `UPDATE users SET email_verified = true, updated_at = now()
          WHERE id = :id AND lower(email) = lower(:email) AND email_verified IS NOT TRUE`,
        { replacements: { id: entry.localId, email: entry.email } },
      );
      report.set += result.rowCount;
    }
  }
  return report;
}

/**
 * Marks every Firebase-made row verified where the flag is still empty. The
 * Firebase sign-in only let verified addresses in, but the legacy import
 * stored the flag as null. Leaves an explicit false alone and counts it.
 * Rows with no signup_method (made before the column existed) are included
 * only with `includeNoMethod`. Reports only, unless `execute` is set.
 */
export async function markFirebaseVerified(sequelize, { execute = false, includeNoMethod = false } = {}) {
  const method = includeNoMethod ? `coalesce(signup_method, 'firebase') = 'firebase'` : `signup_method = 'firebase'`;
  const target = `${method} AND email_verified IS NULL AND coalesce(email, '') <> ''`;
  const [[counts]] = await sequelize.query(
    `SELECT count(*) FILTER (WHERE ${target})::int AS to_set,
            count(*) FILTER (WHERE ${method} AND email_verified IS FALSE)::int AS firebase_false,
            count(*) FILTER (WHERE signup_method IS NULL AND email_verified IS NOT TRUE)::int AS no_method_unverified
       FROM users`,
  );
  const report = {
    toSet: counts.to_set,
    set: 0,
    leftFirebaseFalse: counts.firebase_false,
    ...(includeNoMethod ? {} : { leftNoMethodUnverified: counts.no_method_unverified }),
  };
  if (execute) {
    const [, result] = await sequelize.query(
      `UPDATE users SET email_verified = true, updated_at = now() WHERE ${target}`,
    );
    report.set = result.rowCount;
  }
  return report;
}
