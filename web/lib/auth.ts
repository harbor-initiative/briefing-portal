import { createHash } from "node:crypto";
import NextAuth, { type DefaultSession } from "next-auth";
import type { Adapter } from "next-auth/adapters";
import PostgresAdapter from "@auth/pg-adapter";
import Resend from "next-auth/providers/resend";
import { authQuery, getAuthPool } from "@/lib/db";
import { emailDomain, normalizeEmail } from "@/lib/email";
import { demoMode, optional, publicDemoMode } from "@/lib/env";
import {
  getAllowedEmailDomain,
  getAllowedEmails,
  isConsumerMailDomain,
} from "@/lib/settings";

declare module "next-auth" {
  interface Session {
    user: NonNullable<DefaultSession["user"]> & { id: string };
  }
}

const secureCookies = (process.env.APP_ORIGIN ?? process.env.AUTH_URL ?? "").startsWith(
  "https://",
);
const SESSION_MAX_AGE = 30 * 24 * 60 * 60;
const SESSION_UPDATE_AGE = 60 * 60;

type UserStatusRow = { status: string };

const LOGIN_ADDRESS_BUCKET = "login_address";
const LOGIN_ADDRESS_LIMIT = 5;
const LOGIN_ADDRESS_WINDOW = "1 hour";

/**
 * The per-address login budget lives in the Auth.js callback so both the
 * portal action and a direct POST to `/api/auth/signin/resend` are covered.
 * A missing limiter fails closed; Auth.js has not created a user or sent mail
 * yet when this runs.
 */
async function consumeLoginAddress(email: string): Promise<boolean> {
  try {
    const rows = await authQuery<{ allowed: boolean }>(
      "select allowed from public.app_rate_limit_consume($1, $2, $3, $4::interval)",
      [
        LOGIN_ADDRESS_BUCKET,
        createHash("sha256").update(email, "utf8").digest("hex"),
        LOGIN_ADDRESS_LIMIT,
        LOGIN_ADDRESS_WINDOW,
      ],
    );
    return rows[0]?.allowed === true;
  } catch (error) {
    console.error("login address rate limit unavailable", error);
    return false;
  }
}

let baseAdapter: Adapter | null = null;

/** The adapter must not open a pool at module import: `next build` collects
 * route config without runtime secrets or a database. */
function adapterBase(): Adapter {
  baseAdapter ??= PostgresAdapter(getAuthPool());
  return baseAdapter;
}

/**
 * A suspended user must not receive a session, and their rows are removed on
 * the first request that presents one. The cut belongs in the adapter: the
 * server-side `auth()` wrapper substitutes the raw session when the session
 * callback returns null, so a callback-only check cannot produce "no session".
 */
function delegate<K extends keyof Adapter>(name: K): NonNullable<Adapter[K]> {
  return ((...args: unknown[]) => {
    const base = adapterBase();
    const method = base[name] as unknown as ((...values: unknown[]) => unknown) | undefined;
    if (typeof method !== "function") {
      throw new Error(`Auth adapter method ${String(name)} is unavailable`);
    }
    return method.apply(base, args);
  }) as NonNullable<Adapter[K]>;
}

/**
 * Auth.js validates the complete adapter shape at config time, so a Proxy
 * without own keys is not enough. Every method delegates lazily; the pool is
 * still not opened until the first auth request.
 */
const authAdapter: Adapter = {
  createUser: delegate("createUser"),
  getUser: delegate("getUser"),
  getUserByEmail: delegate("getUserByEmail"),
  getUserByAccount: delegate("getUserByAccount"),
  updateUser: delegate("updateUser"),
  deleteUser: delegate("deleteUser"),
  linkAccount: delegate("linkAccount"),
  unlinkAccount: delegate("unlinkAccount"),
  async createSession(session) {
    // The hosted public demo is read-only. No code path may mint a database
    // session there, even if a provider callback were reached directly.
    if (publicDemoMode()) {
      throw new Error("Session creation is disabled in public demo mode.");
    }
    const base = adapterBase();
    const create = base.createSession;
    if (!create) throw new Error("Auth adapter method createSession is unavailable");
    return create.call(base, session);
  },
  updateSession: delegate("updateSession"),
  deleteSession: delegate("deleteSession"),
  createVerificationToken: delegate("createVerificationToken"),
  useVerificationToken: delegate("useVerificationToken"),
  async getSessionAndUser(sessionToken) {
    // Public demo has no authenticated sessions at all. Even a copied or
    // pre-existing session cookie resolves to no user, so write actions that
    // use getSessionUser()/requireUser() fail closed behind the proxy.
    if (publicDemoMode()) return null;

    const result = await adapterBase().getSessionAndUser?.(sessionToken);
    if (!result) return null;

    const rows = await authQuery<UserStatusRow>(
      "select status from users where id = $1 limit 1",
      [result.user.id],
    );
    if (rows[0]?.status === "active") return result;

    await authQuery('delete from sessions where "userId" = $1', [result.user.id]);
    return null;
  },
};

/**
 * Auth.js calls this before sending a magic link and again when the link is
 * used. Existing active users are allowed. For a new address, consumer mailbox
 * domains are refused outside demo mode, then an exact `allowed_emails` match
 * is admitted, and otherwise the address must be on the stored allowed domain.
 */
async function isSignInAllowed(email: string): Promise<boolean> {
  const rows = await authQuery<UserStatusRow>(
    "select status from users where lower(email) = $1 limit 1",
    [email],
  );

  const existing = rows[0];
  if (existing) return existing.status === "active";

  const domain = emailDomain(email);
  if (!domain) return false;
  if (!demoMode() && isConsumerMailDomain(domain)) return false;

  const allowedEmails = await getAllowedEmails();
  if (allowedEmails.includes(email)) return true;

  const allowed = await getAllowedEmailDomain();
  if (!allowed) return false;

  const allowedDomain = allowed
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/^@/, "")
    .replace(/\.$/, "");

  return allowedDomain.length > 0 && domain === allowedDomain;
}

export const { handlers, auth, signIn, signOut } = NextAuth({
  adapter: authAdapter,
  providers: [
    Resend({
      from: optional("EMAIL_FROM", "no-reply@localhost"),
      maxAge: 15 * 60,
      normalizeIdentifier(identifier) {
        // Auth.js expects a throw for a refused identifier; the login action
        // and signIn callback turn that into the same neutral response.
        const email = normalizeEmail(identifier);
        if (!email) throw new Error("Invalid email address format.");
        return email;
      },
    }),
  ],
  session: {
    strategy: "database",
    maxAge: SESSION_MAX_AGE,
    updateAge: SESSION_UPDATE_AGE,
  },
  pages: {
    signIn: "/login",
    verifyRequest: "/login?check=email",
    error: "/login",
  },
  cookies: {
    sessionToken: {
      // __Host- requires Secure, Path=/, and no Domain. The browser enforces
      // host-only scoping, which keeps the session off CONTENT_ORIGIN.
      name: secureCookies ? "__Host-authjs.session-token" : "authjs.session-token",
      options: {
        httpOnly: true,
        sameSite: "lax",
        path: "/",
        secure: secureCookies,
      },
    },
  },
  callbacks: {
    async signIn({ user, email }) {
      // Defense in depth: the proxy already 404s `/api/auth` and `/login`, and
      // no session can be created, but a sign-in attempt must never be
      // evaluated in the hosted public demo.
      if (publicDemoMode()) return false;

      const address = normalizeEmail(user.email);
      if (!address) return false;
      // Only the verification-request phase is rate limited. Clicking a mailed
      // link has verificationRequest false and must not spend the budget.
      if (email?.verificationRequest && !(await consumeLoginAddress(address))) {
        return false;
      }
      return isSignInAllowed(address);
    },
    session({ session, user }) {
      session.user.id = user.id;
      return session;
    },
  },
});
