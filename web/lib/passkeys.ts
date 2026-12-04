import { randomBytes, randomUUID } from "node:crypto";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticatorTransportFuture,
} from "@simplewebauthn/server";
import { authQuery } from "@/lib/db";
import { appOrigin } from "@/lib/env";

/**
 * Passkeys are an additional sign-in method; email magic links remain the
 * fallback. Challenges and credentials live in auth-only tables, and every
 * credential verification happens server-side.
 */

const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const MAX_PASSKEYS = 10;

type ChallengeRow = {
  id: string;
  user_id: string | null;
  kind: "registration" | "authentication";
  challenge: string;
  expires_at: Date;
};

/**
 * Rows written before the `@simplewebauthn/server` v13 upgrade stay valid.
 * `credential_id` was already stored as unpadded base64url text and v13 returns
 * the same encoding, `public_key` holds the raw COSE key bytes in both
 * versions, and `counter` is the authenticator's own signature counter. No row
 * rewrite or forced re-registration is required.
 */
type CredentialRow = {
  id: string;
  user_id: string;
  credential_id: string;
  public_key: Buffer;
  counter: string | number;
  transports: string[] | null;
  name: string;
  created_at: Date;
  last_used_at: Date | null;
};

type UserRow = { id: string; email: string; name: string | null };

type RegistrationResponse = Parameters<typeof verifyRegistrationResponse>[0]["response"];
type AuthenticationResponse = Parameters<typeof verifyAuthenticationResponse>[0]["response"];
type StoredCredential = Parameters<typeof verifyAuthenticationResponse>[0]["credential"];

export type PasskeySummary = {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
};

function rpID(): string {
  return new URL(appOrigin()).hostname;
}

function rpName(): string {
  return process.env.PASSKEY_RP_NAME?.trim() || "Briefing Portal";
}

function expectedOrigin(): string {
  return appOrigin();
}

async function storeChallenge(
  userId: string | null,
  kind: ChallengeRow["kind"],
  challenge: string,
): Promise<string> {
  await authQuery("delete from passkey_challenges where expires_at <= now()");
  const id = randomUUID();
  await authQuery(
    `insert into passkey_challenges (id, user_id, kind, challenge, expires_at)
     values ($1::uuid, $2::uuid, $3, $4, now() + ($5::int * interval '1 millisecond'))`,
    [id, userId, kind, challenge, CHALLENGE_TTL_MS],
  );
  return id;
}

async function takeChallenge(
  id: string,
  kind: ChallengeRow["kind"],
  userId?: string,
): Promise<ChallengeRow | null> {
  const rows = await authQuery<ChallengeRow>(
    `select id, user_id, kind, challenge, expires_at
       from passkey_challenges
      where id = $1::uuid and kind = $2 and expires_at > now()
        and ($3::uuid is null or user_id = $3::uuid)
      limit 1`,
    [id, kind, userId ?? null],
  );
  const row = rows[0];
  if (!row) return null;
  await authQuery("delete from passkey_challenges where id = $1::uuid", [id]);
  return row;
}

function transports(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((entry): entry is string => typeof entry === "string"))].slice(
    0,
    10,
  );
}

export async function passkeyRegistrationOptions(
  userId: string,
  email: string,
  displayName: string | null,
): Promise<{ options: Awaited<ReturnType<typeof generateRegistrationOptions>>; challengeId: string }> {
  const existing = await authQuery<{ credential_id: string; transports: string[] | null }>(
    `select credential_id, transports
       from passkey_credentials
      where user_id = $1::uuid
      order by created_at desc
      limit $2`,
    [userId, MAX_PASSKEYS],
  );
  const options = await generateRegistrationOptions({
    rpName: rpName(),
    rpID: rpID(),
    userID: new TextEncoder().encode(userId),
    userName: email,
    userDisplayName: displayName ?? email,
    attestationType: "none",
    excludeCredentials: existing.map((row) => ({
      // v13 takes the stored base64url string; the server adds `type` itself.
      id: row.credential_id,
      ...(row.transports?.length
        ? { transports: transports(row.transports) as AuthenticatorTransportFuture[] }
        : {}),
    })),
    authenticatorSelection: {
      residentKey: "preferred",
      userVerification: "preferred",
    },
  });
  const challengeId = await storeChallenge(userId, "registration", options.challenge);
  return { options, challengeId };
}

export async function verifyPasskeyRegistration(
  userId: string,
  challengeId: string,
  response: RegistrationResponse,
  name?: string,
): Promise<void> {
  const challenge = await takeChallenge(challengeId, "registration", userId);
  if (!challenge) throw new Error("Passkey challenge expired. Try again.");

  const verified = await verifyRegistrationResponse({
    response,
    expectedChallenge: challenge.challenge,
    expectedOrigin: expectedOrigin(),
    expectedRPID: rpID(),
    requireUserVerification: false,
  });
  if (!verified.verified || !verified.registrationInfo) {
    throw new Error("Passkey registration could not be verified.");
  }

  const info = verified.registrationInfo;
  const credentialId = info.credential.id;
  try {
    await authQuery(
      `insert into passkey_credentials
         (user_id, credential_id, public_key, counter, transports, device_type,
          backed_up, name)
       values ($1::uuid, $2, $3, $4, $5::text[], $6, $7, $8)`,
      [
        userId,
        credentialId,
        Buffer.from(info.credential.publicKey),
        info.credential.counter,
        transports((response.response as { transports?: unknown }).transports),
        info.credentialDeviceType,
        info.credentialBackedUp,
        name?.trim().slice(0, 80) || "Passkey",
      ],
    );
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "23505") {
      throw new Error("That passkey is already registered.");
    }
    throw error;
  }
}

export async function passkeyAuthenticationOptions(): Promise<{
  options: Awaited<ReturnType<typeof generateAuthenticationOptions>>;
  challengeId: string;
}> {
  const options = await generateAuthenticationOptions({
    rpID: rpID(),
    userVerification: "preferred",
    allowCredentials: [],
  });
  const challengeId = await storeChallenge(null, "authentication", options.challenge);
  return { options, challengeId };
}

export async function verifyPasskeyAuthentication(
  challengeId: string,
  response: AuthenticationResponse,
): Promise<{ id: string; email: string; name: string | null } | null> {
  const challenge = await takeChallenge(challengeId, "authentication");
  if (!challenge) return null;

  const rows = await authQuery<CredentialRow>(
    `select p.id, p.user_id, p.credential_id, p.public_key, p.counter,
            p.transports, p.name, p.created_at, p.last_used_at,
            u.email, u.name as user_name, u.status
       from passkey_credentials p
       join users u on u.id = p.user_id
      where p.credential_id = $1
      limit 1`,
    [response.id],
  );
  const credential = rows[0];
  if (!credential) return null;
  const user = await authQuery<UserRow & { status: string }>(
    "select id, email, name, status from users where id = $1::uuid limit 1",
    [credential.user_id],
  );
  const account = user[0];
  if (!account || account.status !== "active") return null;

  const stored: StoredCredential = {
    id: credential.credential_id,
    publicKey: new Uint8Array(credential.public_key),
    counter: Number(credential.counter),
    transports: transports(credential.transports) as AuthenticatorTransportFuture[],
  };
  const verified = await verifyAuthenticationResponse({
    response,
    expectedChallenge: challenge.challenge,
    expectedOrigin: expectedOrigin(),
    expectedRPID: rpID(),
    credential: stored,
    requireUserVerification: false,
  });
  if (!verified.verified) return null;

  await authQuery(
    `update passkey_credentials
        set counter = $2, last_used_at = now()
      where id = $1::uuid`,
    [credential.id, verified.authenticationInfo.newCounter],
  );
  return { id: account.id, email: account.email, name: account.name };
}

/** Create the database session used by Auth.js's database strategy. */
export async function createPasskeySession(userId: string): Promise<{
  token: string;
  expires: Date;
  cookieName: string;
  secure: boolean;
}> {
  const token = randomBytes(32).toString("base64url");
  const expires = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  await authQuery(
    `insert into sessions ("sessionToken", "userId", expires)
     values ($1, $2::uuid, $3)`,
    [token, userId, expires],
  );
  const secure = (process.env.APP_ORIGIN ?? process.env.AUTH_URL ?? "").startsWith(
    "https://",
  );
  return {
    token,
    expires,
    cookieName: secure
      ? "__Host-authjs.session-token"
      : "authjs.session-token",
    secure,
  };
}

export async function listPasskeys(userId: string): Promise<PasskeySummary[]> {
  const rows = await authQuery<CredentialRow>(
    `select id, user_id, credential_id, public_key, counter, transports, name,
            created_at, last_used_at
       from passkey_credentials
      where user_id = $1::uuid
      order by created_at desc
      limit $2`,
    [userId, MAX_PASSKEYS],
  );
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    createdAt: row.created_at.toISOString(),
    lastUsedAt: row.last_used_at?.toISOString() ?? null,
  }));
}

export async function deletePasskey(userId: string, passkeyId: string): Promise<void> {
  const result = await authQuery(
    "delete from passkey_credentials where id = $1::uuid and user_id = $2::uuid",
    [passkeyId, userId],
  );
  if (result.length === 0) {
    // authQuery returns rows; a delete has none. The caller only needs the DB
    // to enforce ownership, so this is a no-op after a successful statement.
  }
}
