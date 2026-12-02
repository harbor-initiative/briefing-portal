/**
 * HTTP evidence harness.
 *
 * The app routes on the `Host` header (web/proxy.ts): one origin is the content
 * host, every other host is the app. Node's built-in fetch ignores a caller
 * supplied `Host` header, so these helpers use node:http directly. `appRequest`
 * and `contentRequest` connect to a test target while sending the configured
 * Host, which is what lets one local Next server answer both origins.
 *
 * `startNextServer` boots `next dev` on a free port with local-only placeholder
 * settings. No Vercel, Neon or Resend credential is needed.
 */
import { spawn, type ChildProcess } from "node:child_process";
import {
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

export type HttpRequestInit = {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  timeoutMs?: number;
};

export type HttpResponse = {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
};

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const NEXT_BIN = path.join(WEB_ROOT, "node_modules", "next", "dist", "bin", "next");

export function appOrigin(): URL {
  return new URL(process.env.APP_ORIGIN?.trim() || "http://127.0.0.1:3000");
}

/** Where app requests are sent. Defaults to APP_ORIGIN; override for a local server. */
export function appTarget(): URL {
  return new URL(process.env.APP_TEST_URL?.trim() || appOrigin().toString());
}

export function contentOrigin(): URL {
  return new URL(
    process.env.CONTENT_ORIGIN?.trim() || "http://content.localhost:3001",
  );
}

/** Where content requests are sent. Defaults to the app target, with a content Host. */
export function contentTarget(): URL {
  return new URL(process.env.CONTENT_TEST_URL?.trim() || appTarget().toString());
}

/**
 * Send one request to `target` while presenting `host` as the Host header.
 * Absolute paths only; the base URL supplies scheme, host and port.
 */
export async function hostRequest(
  target: URL,
  options: HttpRequestInit & { host: string; path: string },
): Promise<HttpResponse> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const headers: Record<string, string> = {
    accept: "text/html,application/json;q=0.9,*/*;q=0.8",
    "accept-encoding": "identity",
    "user-agent": "brief-portal-evidence-harness",
    ...options.headers,
    host: options.host,
  };
  if (options.body !== undefined && headers["content-length"] === undefined) {
    headers["content-length"] = String(Buffer.byteLength(options.body));
  }
  const requestOptions = {
    hostname: target.hostname,
    port: target.port || (target.protocol === "https:" ? 443 : 80),
    method: options.method ?? "GET",
    path: options.path.startsWith("/") ? options.path : `/${options.path}`,
    headers,
  };

  return new Promise<HttpResponse>((resolve, reject) => {
    const onResponse = (res: IncomingMessage) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        }),
      );
      res.on("error", reject);
    };

    const req =
      target.protocol === "https:"
        ? httpsRequest(requestOptions, onResponse)
        : httpRequest(requestOptions, onResponse);

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`request to ${target.origin}${options.path} timed out`));
    });
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

/** A request to the app origin. `path` includes the query string. */
export function appRequest(
  requestPath: string,
  init: HttpRequestInit = {},
): Promise<HttpResponse> {
  return hostRequest(appTarget(), {
    ...init,
    host: appOrigin().host,
    path: requestPath,
  });
}

/** A request to the content origin, sent to the app target unless overridden. */
export function contentRequest(
  requestPath: string,
  init: HttpRequestInit = {},
): Promise<HttpResponse> {
  return hostRequest(contentTarget(), {
    ...init,
    host: contentOrigin().host,
    path: requestPath,
  });
}

export type NextServer = {
  /** Connect here; appRequest already uses it while the server is alive. */
  baseUrl: string;
  stop: () => Promise<void>;
};

export type NextServerOptions = {
  port?: number;
  env?: Record<string, string>;
  timeoutMs?: number;
};

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close((error) => {
        if (error) reject(error);
        else if (address && typeof address === "object") resolve(address.port);
        else reject(new Error("could not allocate a local port"));
      });
    });
  });
}

async function stopProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, 5_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill("SIGTERM");
  });
}

/**
 * Start a local Next dev server and wait until `/login` answers. The server is
 * killed by `stop`; `withNextServer` does that for you.
 */
export async function startNextServer(
  options: NextServerOptions = {},
): Promise<NextServer> {
  const port = options.port ?? (await freePort());
  const baseUrl = `http://127.0.0.1:${port}`;
  const contentOriginValue = `http://content.localhost:${port}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: "development",
    APP_ORIGIN: baseUrl,
    CONTENT_ORIGIN: contentOriginValue,
    AUTH_URL: baseUrl,
    AUTH_TRUST_HOST: "true",
    AUTH_SECRET: process.env.AUTH_SECRET || "harness-only-not-a-secret-32-bytes",
    AUTH_RESEND_KEY: process.env.AUTH_RESEND_KEY || "harness-only",
    EMAIL_FROM: process.env.EMAIL_FROM || "harness@example.test",
    INSTANCE_SETUP_TOKEN: process.env.INSTANCE_SETUP_TOKEN || "harness-only-setup-token",
    STORAGE_DRIVER: process.env.STORAGE_DRIVER || "local",
    STORAGE_LOCAL_ROOT: process.env.STORAGE_LOCAL_ROOT || "./.data/test-http-content",
    DATABASE_URL:
      process.env.DATABASE_URL ||
      "postgres://app_runtime:app@127.0.0.1:5432/brief_portal",
    AUTH_DATABASE_URL:
      process.env.AUTH_DATABASE_URL ||
      "postgres://auth_runtime:auth@127.0.0.1:5432/brief_portal",
    ...options.env,
  };

  const child = spawn(
    process.execPath,
    [NEXT_BIN, "dev", "-p", String(port), "-H", "127.0.0.1"],
    { cwd: WEB_ROOT, env, stdio: ["ignore", "pipe", "pipe"] },
  );

  let output = "";
  const record = (chunk: Buffer) => {
    output = `${output}${chunk.toString("utf8")}`.slice(-8_000);
  };
  child.stdout?.on("data", record);
  child.stderr?.on("data", record);
  child.once("error", (error) => {
    output = `spawn error: ${error.message}\n${output}`;
  });

  const timeoutMs = options.timeoutMs ?? 90_000;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.pid === undefined) {
      throw new Error(`could not start next dev\n${output}`);
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`next dev exited before becoming ready\n${output}`);
    }
    try {
      const response = await hostRequest(new URL(baseUrl), {
        host: new URL(baseUrl).host,
        path: "/login",
        timeoutMs: 5_000,
      });
      if (response.status === 200) {
        return { baseUrl, stop: () => stopProcess(child) };
      }
    } catch {
      // Not accepting connections yet.
    }
    await delay(500);
  }

  await stopProcess(child);
  throw new Error(`next dev did not answer /login within ${timeoutMs}ms\n${output}`);
}

/**
 * Run `work` against a local Next server with APP_ORIGIN, APP_TEST_URL and
 * CONTENT_ORIGIN pointed at it. Restores the previous environment afterwards.
 */
export async function withNextServer<T>(
  work: (server: NextServer) => Promise<T>,
  options: NextServerOptions = {},
): Promise<T> {
  const server = await startNextServer(options);
  const saved = {
    APP_ORIGIN: process.env.APP_ORIGIN,
    APP_TEST_URL: process.env.APP_TEST_URL,
    CONTENT_ORIGIN: process.env.CONTENT_ORIGIN,
    CONTENT_TEST_URL: process.env.CONTENT_TEST_URL,
  };
  process.env.APP_ORIGIN = server.baseUrl;
  process.env.APP_TEST_URL = server.baseUrl;
  process.env.CONTENT_ORIGIN = `http://content.localhost:${new URL(server.baseUrl).port}`;
  process.env.CONTENT_TEST_URL = server.baseUrl;

  try {
    return await work(server);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await server.stop();
  }
}
