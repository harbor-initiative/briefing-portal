import { createHash, randomBytes } from "node:crypto";
import { Client } from "pg";

type UserRow = { id: string };

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

async function main(): Promise<void> {
  const email = process.argv[2]?.normalize("NFKC").trim().toLowerCase();
  if (!email) {
    throw new Error("usage: pnpm mint-link <email>");
  }

  // auth_runtime owns the users policy and verification-token grant. MIGRATE
  // and DATABASE are accepted fallbacks for deployments that grant them the
  // same access.
  const authDatabaseUrl = process.env.AUTH_DATABASE_URL?.trim();
  const databaseUrl =
    authDatabaseUrl ||
    process.env.MIGRATE_DATABASE_URL?.trim() ||
    process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error("AUTH_DATABASE_URL, MIGRATE_DATABASE_URL or DATABASE_URL is not set");
  }

  const origin = requiredEnv("APP_ORIGIN");
  let base: URL;
  try {
    base = new URL(origin);
  } catch {
    throw new Error(`APP_ORIGIN is not a valid URL: ${origin}`);
  }

  // Auth.js stores sha256(token + AUTH_SECRET) and the callback URL carries the
  // raw token. Mint the same shape so the printed link is usable.
  const secret = requiredEnv("AUTH_SECRET");
  const rawToken = randomBytes(32).toString("hex");
  const storedToken = createHash("sha256").update(`${rawToken}${secret}`).digest("hex");
  const expires = new Date(Date.now() + 15 * 60 * 1000);

  const client = new Client({ connectionString: databaseUrl });
  try {
    await client.connect();

    const users = await client.query<UserRow>(
      "select id from users where lower(email) = $1 and status = 'active' limit 1",
      [email],
    );
    if (users.rows.length === 0) {
      throw new Error(
        authDatabaseUrl
          ? `no active user found for ${email}`
          : `no active user found for ${email}; set AUTH_DATABASE_URL so mint-link can read users`,
      );
    }

    await client.query('delete from "verificationToken" where identifier = $1', [email]);
    await client.query(
      'insert into "verificationToken" (identifier, token, expires) values ($1, $2, $3)',
      [email, storedToken, expires],
    );

    const callback = new URL("/api/auth/callback/resend", base);
    callback.searchParams.set("callbackUrl", "/");
    callback.searchParams.set("token", rawToken);
    callback.searchParams.set("email", email);

    console.log(callback.toString());
  } finally {
    await client.end().catch(() => {
      // Do not mask the original error.
    });
  }
}

main().catch((error: unknown) => {
  console.error(`mint-link failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
