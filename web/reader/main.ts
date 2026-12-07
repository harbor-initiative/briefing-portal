/**
 * Briefing reader process entry point.
 *
 * A deployment-owned read-only service that runs beside qm and is reached
 * through qm's edge under one path prefix. It reads no secret and opens no
 * database: the qm session arrives in the browser's host-only cookie, and the
 * artifact bytes are fetched from qm Files on every read.
 *
 * The deployment repository (`harbor-initiative/helm-platform-deploy`,
 * `services/briefing-reader/`) holds the unit, the environment file, the edge
 * block and the release pin. This file is product code; it does not know a host
 * name, a credential or a client.
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createReaderServer, type ReaderConfig } from "../lib/reader/server.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

function env(name: string, fallback: string): string {
  const value = process.env[name];
  return value !== undefined && value.trim() !== "" ? value.trim() : fallback;
}

function port(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error(`${name} must be a TCP port`);
  return value;
}

const config: ReaderConfig = {
  basePath: env("READER_BASE_PATH", "/reader"),
  qmOrigin: env("READER_QM_ORIGIN", "http://127.0.0.1:8182"),
  publicOrigin: env("READER_PUBLIC_ORIGIN", "https://helm-test.porb.dev"),
  loginPath: env("READER_LOGIN_PATH", "/auth/login"),
  tenantId: env("READER_TENANT_ID", ""),
  expectedOrgId: env("READER_EXPECTED_ORG", "") || null,
  assetsDir: join(HERE, "assets"),
  sessionTimeoutMs: Number(env("READER_QM_TIMEOUT_MS", "8000")),
  logger: (line) => console.log(line),
};

if (config.tenantId.trim() === "") {
  console.error("reader: READER_TENANT_ID is required; the reader serves one tenant per deployment");
  process.exit(1);
}

const host = env("READER_HOST", "127.0.0.1");
const listenPort = port("READER_PORT", 8189);
const { server } = createReaderServer(config);

server.listen(listenPort, host, () => {
  console.log(
    `reader: listening on http://${host}:${listenPort} (qm ${config.qmOrigin}, base ${config.basePath}, tenant ${config.tenantId})`,
  );
});

function shutdown(signal: string): void {
  console.log(`reader: ${signal}, closing`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5_000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
