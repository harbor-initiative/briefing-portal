/**
 * Register-then-authenticate regression for the `@simplewebauthn/server` v13
 * migration.
 *
 * v13 replaced the v9 result shape: `registrationInfo.credentialID`,
 * `.credentialPublicKey` and `.counter` became one `registrationInfo.credential`
 * object, and `verifyAuthenticationResponse` takes `credential` with a base64url
 * `id` instead of `authenticator`. This file drives the real `lib/passkeys.ts`
 * path against the test database with a synthetic ES256 authenticator, so a v9
 * call shape fails to store the credential or fails to verify the signature.
 *
 * The second case writes the row the way the v9 code wrote it (base64url
 * credential id, raw COSE key bytes, non-zero counter) and proves the v13
 * verifier still accepts that row. That is the compatibility claim documented
 * on `CredentialRow` in `lib/passkeys.ts`.
 */
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import type {
  AuthenticationResponseJSON,
  AuthenticatorTransportFuture,
  RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  passkeyAuthenticationOptions,
  passkeyRegistrationOptions,
  verifyPasskeyAuthentication,
  verifyPasskeyRegistration,
} from "@/lib/passkeys";
import { createPool } from "../harness/db";
import { createUserFixture, HARNESS_APP_ORIGIN, type UserFixture } from "../harness/fixtures";

const RP_ID = new URL(HARNESS_APP_ORIGIN).hostname;
const authPool = createPool("auth");

let user: UserFixture;

type SoftwareAuthenticator = {
  privateKey: KeyObject;
  publicKey: KeyObject;
  credentialId: Buffer;
};

function b64url(value: Buffer | Uint8Array): string {
  return Buffer.from(value).toString("base64url");
}

function sha256(value: Buffer | Uint8Array): Buffer {
  return createHash("sha256").update(value).digest();
}

function uint32(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value);
  return out;
}

/** Minimal CBOR heads and items: enough for a COSE key and an attestation object. */
function cborHead(major: number, length: number): Buffer {
  if (length < 24) return Buffer.from([(major << 5) | length]);
  if (length < 0x100) return Buffer.from([(major << 5) | 24, length]);
  if (length < 0x10000) {
    const out = Buffer.alloc(3);
    out[0] = (major << 5) | 25;
    out.writeUInt16BE(length, 1);
    return out;
  }
  const out = Buffer.alloc(5);
  out[0] = (major << 5) | 26;
  out.writeUInt32BE(length, 1);
  return out;
}

function cborInt(value: number): Buffer {
  return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
}

function cborBytes(value: Buffer): Buffer {
  return Buffer.concat([cborHead(2, value.length), value]);
}

function cborText(value: string): Buffer {
  const bytes = Buffer.from(value, "utf8");
  return Buffer.concat([cborHead(3, bytes.length), bytes]);
}

function cborMap(entries: Array<[Buffer, Buffer]>): Buffer {
  return Buffer.concat([
    cborHead(5, entries.length),
    ...entries.map(([key, value]) => Buffer.concat([key, value])),
  ]);
}

/** The COSE_Key an ES256 authenticator reports in its attested credential data. */
function cosePublicKey(publicKey: KeyObject): Buffer {
  const jwk = publicKey.export({ format: "jwk" });
  if (!jwk.x || !jwk.y) throw new Error("EC P-256 key export is missing a coordinate");
  return cborMap([
    [cborInt(1), cborInt(2)], // kty: EC2
    [cborInt(3), cborInt(-7)], // alg: ES256
    [cborInt(-1), cborInt(1)], // crv: P-256
    [cborInt(-2), cborBytes(Buffer.from(jwk.x, "base64url"))],
    [cborInt(-3), cborBytes(Buffer.from(jwk.y, "base64url"))],
  ]);
}

function newAuthenticator(): SoftwareAuthenticator {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return { privateKey, publicKey, credentialId: randomBytes(32) };
}

function authenticatorData(flags: number, counter: number, attested?: SoftwareAuthenticator): Buffer {
  const parts = [sha256(Buffer.from(RP_ID, "utf8")), Buffer.from([flags]), uint32(counter)];
  if (attested) {
    const key = cosePublicKey(attested.publicKey);
    const length = Buffer.alloc(2);
    length.writeUInt16BE(attested.credentialId.length);
    parts.push(Buffer.alloc(16), length, attested.credentialId, key);
  }
  return Buffer.concat(parts);
}

function registrationResponse(challenge: string, authenticator: SoftwareAuthenticator): RegistrationResponseJSON {
  const clientDataJSON = Buffer.from(
    JSON.stringify({
      type: "webauthn.create",
      challenge,
      origin: HARNESS_APP_ORIGIN,
      crossOrigin: false,
    }),
  );
  const attestationObject = cborMap([
    [cborText("fmt"), cborText("none")],
    [cborText("attStmt"), cborMap([])],
    // UP | UV | AT: user present, user verified, attested credential data included.
    [cborText("authData"), cborBytes(authenticatorData(0x45, 0, authenticator))],
  ]);
  return {
    id: b64url(authenticator.credentialId),
    rawId: b64url(authenticator.credentialId),
    type: "public-key",
    clientExtensionResults: {},
    authenticatorAttachment: "platform",
    response: {
      clientDataJSON: b64url(clientDataJSON),
      attestationObject: b64url(attestationObject),
      transports: ["internal"] as AuthenticatorTransportFuture[],
    },
  };
}

function authenticationResponse(
  challenge: string,
  authenticator: SoftwareAuthenticator,
  counter: number,
): AuthenticationResponseJSON {
  const clientDataJSON = Buffer.from(
    JSON.stringify({
      type: "webauthn.get",
      challenge,
      origin: HARNESS_APP_ORIGIN,
      crossOrigin: false,
    }),
  );
  // UP | UV: the assertion is signed over authData || SHA-256(clientDataJSON).
  const data = authenticatorData(0x05, counter);
  const signature = sign("sha256", Buffer.concat([data, sha256(clientDataJSON)]), authenticator.privateKey);
  return {
    id: b64url(authenticator.credentialId),
    rawId: b64url(authenticator.credentialId),
    type: "public-key",
    clientExtensionResults: {},
    response: {
      clientDataJSON: b64url(clientDataJSON),
      authenticatorData: b64url(data),
      signature: b64url(signature),
    },
  };
}

async function storedCredentialRows() {
  return authPool.query<{ credential_id: string; public_key: Buffer; counter: string }>(
    `select credential_id, public_key, counter
       from public.passkey_credentials
      where user_id = $1::uuid
      order by created_at`,
    [user.id],
  );
}

beforeAll(async () => {
  process.env.APP_ORIGIN = HARNESS_APP_ORIGIN;
  user = await createUserFixture(authPool, { name: "Passkey Lifecycle" });
});

afterAll(async () => {
  await user?.cleanup();
  await authPool.end();
});

describe("passkey register-then-authenticate", () => {
  it("stores the v13 registration result and accepts the matching assertion", async () => {
    const authenticator = newAuthenticator();

    const registration = await passkeyRegistrationOptions(user.id, user.email, "Passkey Lifecycle");
    await verifyPasskeyRegistration(
      user.id,
      registration.challengeId,
      registrationResponse(registration.options.challenge, authenticator),
      "Laptop",
    );

    const rows = await storedCredentialRows();
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0].credential_id).toBe(b64url(authenticator.credentialId));
    expect(rows.rows[0].public_key.length).toBeGreaterThan(0);
    expect(Number(rows.rows[0].counter)).toBe(0);

    const authentication = await passkeyAuthenticationOptions();
    const account = await verifyPasskeyAuthentication(
      authentication.challengeId,
      authenticationResponse(authentication.options.challenge, authenticator, 1),
    );
    expect(account).toEqual({ id: user.id, email: user.email, name: "Passkey Lifecycle" });

    const after = await storedCredentialRows();
    expect(Number(after.rows[0].counter)).toBe(1);
  });

  it("rejects an assertion that is not signed by the stored key", async () => {
    const registered = newAuthenticator();
    const registration = await passkeyRegistrationOptions(user.id, user.email, "Passkey Lifecycle");
    await verifyPasskeyRegistration(
      user.id,
      registration.challengeId,
      registrationResponse(registration.options.challenge, registered),
    );

    const authentication = await passkeyAuthenticationOptions();
    const impostor = newAuthenticator();
    impostor.credentialId = registered.credentialId;
    const account = await verifyPasskeyAuthentication(
      authentication.challengeId,
      authenticationResponse(authentication.options.challenge, impostor, 2),
    );
    expect(account).toBeNull();
  });

  it("authenticates a credential row written by the v9 storage path", async () => {
    const authenticator = newAuthenticator();
    // Exactly what the v9 code inserted: base64url credential id text, the raw
    // COSE key bytes, and the authenticator's own signature counter.
    await authPool.query(
      `insert into public.passkey_credentials
         (user_id, credential_id, public_key, counter, transports, name)
       values ($1::uuid, $2, $3, $4, $5::text[], 'Legacy passkey')`,
      [user.id, b64url(authenticator.credentialId), cosePublicKey(authenticator.publicKey), 5, ["internal"]],
    );

    const authentication = await passkeyAuthenticationOptions();
    const account = await verifyPasskeyAuthentication(
      authentication.challengeId,
      authenticationResponse(authentication.options.challenge, authenticator, 6),
    );
    expect(account).toEqual({ id: user.id, email: user.email, name: "Passkey Lifecycle" });

    const rows = await storedCredentialRows();
    const legacy = rows.rows.find((row) => row.credential_id === b64url(authenticator.credentialId));
    expect(legacy && Number(legacy.counter)).toBe(6);
  });
});
