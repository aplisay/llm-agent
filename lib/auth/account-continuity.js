/**
 * Rules that keep a user on the same `users` row when they first sign in
 * through better-auth: a row made by the legacy sign-in has no better-auth
 * `account` yet, and better-auth links to it by email.
 *
 * Each factory takes the auth pool, so tests can pass a stand-in.
 */

/** Error code a refused sign-up carries to the client. */
export const ACCOUNT_EXISTS_UNLINKED = 'account_exists_unlinked';

/**
 * A user `create.before` hook. better-auth finds an existing user by exact
 * email, so a row stored as `Ann@Example.com` does not match `ann@example.com`
 * and better-auth would make a second, empty user. Refuse instead.
 */
export function createEmailClashGuard({ pool, APIError }) {
  return async function refuseEmailClash(user) {
    const email = typeof user?.email === 'string' ? user.email : '';
    if (!email) return;
    const { rows } = await pool.query(
      'SELECT 1 FROM users WHERE lower(email) = lower($1) LIMIT 1',
      [email],
    );
    if (rows.length) {
      throw new APIError('FORBIDDEN', {
        code: ACCOUNT_EXISTS_UNLINKED,
        message: 'An account exists for this email address. Reset its password to sign in.',
      });
    }
  };
}

/**
 * Wraps `sendResetPassword`. A legacy row whose email was never verified moves
 * through support, not by a reset email. The response to the client is the
 * same either way.
 */
export function createLegacyResetGuard({ pool, logger, send }) {
  return async function guardedSendResetPassword(data, request) {
    const userId = data?.user?.id;
    try {
      const { rows } = await pool.query(
        `SELECT u.signup_method, u.email_verified,
                EXISTS (SELECT 1 FROM account a WHERE a."userId" = u.id) AS has_account
           FROM users u WHERE u.id = $1`,
        [userId],
      );
      const row = rows[0];
      const legacy = row && (row.signup_method === 'firebase' || row.signup_method == null);
      if (legacy && !row.email_verified && !row.has_account) {
        logger.warn({ userId }, 'password reset not sent: legacy account with an unverified email');
        return;
      }
    } catch (err) {
      // Fail closed: no email is better than an email to an unchecked address.
      logger.error({ userId, err: err?.message }, 'password reset not sent: account check failed');
      return;
    }
    return send(data, request);
  };
}

/** `onPasswordReset`: the user has just proved they read this mailbox. */
export function createMarkVerifiedOnReset({ pool, logger }) {
  return async function markVerifiedOnReset({ user }) {
    try {
      await pool.query('UPDATE users SET email_verified = true WHERE id = $1', [user.id]);
    } catch (err) {
      logger.error({ userId: user?.id, err: err?.message }, 'could not mark email verified after reset');
    }
  };
}
