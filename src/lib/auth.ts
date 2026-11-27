import { betterAuth } from 'better-auth';
import { sendResetEmail, sendVerificationEmail } from './email';
import { recordMemberFirstTouch } from './first-touch';

// Per-request Better Auth factory. On Workers the D1 binding only exists at
// request time (Astro.locals.runtime.env), so the instance must be built per
// request — never at module top level. Better Auth 1.5+ detects the D1 binding
// natively, so we pass env.DB straight in.
export function createAuth(env: Env, request?: Request) {
  // Fail loud and early on a missing config rather than booting an auth instance
  // with an empty secret (which would silently break sessions in production).
  if (!env.BETTER_AUTH_SECRET || !env.BETTER_AUTH_URL) {
    throw new Error('Auth is not configured: BETTER_AUTH_SECRET and BETTER_AUTH_URL are required.');
  }
  // A browser sends an Origin header that Better Auth checks against this list;
  // the live domain MUST be here or sign-in/sign-up fail with "Invalid origin".
  // Trust the canonical domain, the workers.dev fallback, whatever BETTER_AUTH_URL
  // is set to, and localhost only when running locally.
  const isLocal = /localhost|127\.0\.0\.1/.test(env.BETTER_AUTH_URL || '');
  const trustedOrigins = [
    ...new Set([
      env.BETTER_AUTH_URL,
      'https://fonthead.dev',
      'https://fonthead.stephenalatriste.workers.dev',
      ...(isLocal
        ? ['http://localhost:4321', 'http://127.0.0.1:4321', 'http://localhost:8788', 'http://127.0.0.1:8788']
        : []),
    ]),
  ].filter((o): o is string => !!o);

  return betterAuth({
    database: env.DB,
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.BETTER_AUTH_URL,
    emailAndPassword: {
      enabled: true,
      // Self-service reset: Better Auth builds the reset link, this sends it. The
      // link lands on /reset-password (via Better Auth's token-check endpoint).
      // sendResetEmail no-ops without RESEND_API_KEY, so the app still boots.
      resetPasswordTokenExpiresIn: 3600,
      sendResetPassword: async ({ user, url }) => {
        await sendResetEmail(env, user.email, url);
      },
    },
    // Soft email confirmation. A confirm link goes out on every email/password
    // signup, but sign-in is never blocked on it (no requireEmailVerification),
    // so cold-start signups are not gated behind an inbox round trip. Confirming
    // sets emailVerified, which is what lets a Google sign-in link onto the same
    // email account: Better Auth refuses to link Google onto an unverified local
    // row (an anti-takeover gate), so without this the link always fails.
    emailVerification: {
      sendOnSignUp: true,
      autoSignInAfterVerification: true,
      expiresIn: 3600,
      sendVerificationEmail: async ({ user, url }) => {
        await sendVerificationEmail(env, user.email, url);
      },
    },
    // Google sign-in, enabled only when both credentials are present, so the app
    // boots fine without them (local dev, or before the secrets are set).
    ...(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
      ? {
          socialProviders: {
            google: { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET },
          },
        }
      : {}),
    // Link a Google sign-in to an existing email/password account that shares the
    // same verified email, instead of creating a duplicate account.
    account: { accountLinking: { enabled: true, trustedProviders: ['google'] } },
    trustedOrigins,
    // Record first-touch source strictly on new account creation (covers both
    // email/password sign-up and first-time Google OAuth sign-in; never fires on
    // returning sign-ins). Excludes admins and never throws or blocks sign-up.
    databaseHooks: {
      user: {
        create: {
          after: async (user, context) => {
            const cookieHeader =
              request?.headers.get('cookie') ??
              context?.headers?.get('cookie') ??
              context?.request?.headers.get('cookie');
            let siteHostname: string | undefined;
            try {
              siteHostname = new URL(request?.url ?? env.BETTER_AUTH_URL).hostname;
            } catch {
              /* ignore invalid URL */
            }
            await recordMemberFirstTouch({
              db: env.DB,
              adminEmails: env.ADMIN_EMAILS,
              userId: user.id,
              email: user.email,
              cookieHeader,
              siteHostname,
            });
          },
        },
      },
    },
    advanced: {
      // single-origin app: Lax is the right default, and Secure everywhere but
      // local http. Explicit so it does not ride on a browser default.
      defaultCookieAttributes: {
        sameSite: 'lax',
        secure: !isLocal,
      },
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;
