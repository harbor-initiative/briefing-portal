import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import type { RequestOptions } from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";

const { dnsLookupMock, putMock, httpRequestMock, httpsRequestMock } = vi.hoisted(() => ({
  dnsLookupMock: vi.fn(),
  putMock: vi.fn(),
  httpRequestMock: vi.fn(),
  httpsRequestMock: vi.fn(),
}));

vi.mock("node:dns/promises", () => ({ lookup: dnsLookupMock }));
vi.mock("../lib/storage", () => ({ storagePut: putMock }));
vi.mock("node:http", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, request: httpRequestMock };
});
vi.mock("node:https", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, request: httpsRequestMock };
});

import { assertPublicUrl, snapshotHtmlAssets } from "../lib/snapshot";

const PUBLIC_IP = "93.184.216.34";
const PUBLIC_IPV6 = "2606:4700:4700::1111";
const BLOCKED_HOSTS: Record<string, string> = {
  localhost: "127.0.0.1",
  "metadata.google.internal": "169.254.169.254",
  "internal.example": "10.0.0.1",
};

type Reply = {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
};

type TransportCall = {
  url: URL;
  options: RequestOptions;
};

let reply: (call: TransportCall) => Reply = () => ({ status: 404 });
let transportCalls: TransportCall[] = [];
/** The address the request's pinned lookup actually returned. */
let dialedAddresses: string[] = [];
let warnMock: Mock;

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

class FakeResponse extends Readable {
  readonly statusCode: number;
  readonly headers: Record<string, string>;
  #body: Buffer;
  #sent = false;

  constructor(status: number, headers: Record<string, string>, body: Buffer) {
    super();
    this.statusCode = status;
    this.headers = headers;
    this.#body = body;
  }

  override _read(): void {
    if (this.#sent) return;
    this.#sent = true;
    if (this.#body.byteLength > 0) this.push(this.#body);
    this.push(null);
  }
}

type FakeRequest = EventEmitter & { end: () => void };

type LookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string | Array<{ address: string; family: number }>,
  family?: number,
) => void;

type PinnedLookup = (
  hostname: string,
  options: { all?: boolean; family?: number },
  callback: LookupCallback,
) => void;

/**
 * Emulates the node:http(s) client without a socket: it calls the pinned
 * `lookup` exactly as Node would, records the address that lookup produced,
 * then answers with the per-test reply. A request therefore cannot reach any
 * address the pinned lookup did not return.
 */
function fakeRequest(options: RequestOptions): FakeRequest {
  const request = new EventEmitter() as FakeRequest;

  request.end = () => {
    process.nextTick(() => {
      void (async () => {
        try {
          const requestHeaders = options.headers;
          const hostHeader =
            requestHeaders && !Array.isArray(requestHeaders)
              ? (requestHeaders as Record<string, string | string[] | undefined>).host
              : undefined;
          const host = Array.isArray(hostHeader)
            ? hostHeader[0]
            : String(hostHeader ?? options.hostname ?? "unknown");
          const url = new URL(`${options.protocol ?? "http:"}//${host}${options.path ?? "/"}`);
          const call: TransportCall = { url, options };
          transportCalls.push(call);
          const lookup = options.lookup as unknown as PinnedLookup | undefined;
          if (lookup) {
            const address = await new Promise<string>((resolve, reject) => {
              lookup(url.hostname.replace(/^\[/, "").replace(/\]$/, ""), { all: true }, (error, value) => {
                if (error) {
                  reject(error);
                  return;
                }
                resolve(
                  Array.isArray(value) ? value.map((entry) => entry.address).join(",") : String(value),
                );
              });
            });
            dialedAddresses.push(address);
          }

          const spec = reply(call);
          const headers = { ...(spec.headers ?? {}) };
          const body = Buffer.from(spec.body ?? "", "utf8");
          const response = new FakeResponse(spec.status ?? 200, headers, body);
          request.emit("response", response as unknown as IncomingMessage);
        } catch (error) {
          // Never leave requestPinned's `once(response)` pending: surface the
          // failure and then an equivalent 5xx response so the test fails on
          // assertions instead of timing out.
          request.emit("error", error);
          request.emit("response", new FakeResponse(500, {}, Buffer.alloc(0)));
        }
      })();
    });
  };

  return request;
}

function warnOutput(): string {
  return warnMock.mock.calls
    .map((call) =>
      call
        .map((value) => (typeof value === "string" ? value : JSON.stringify(value)))
        .join(" "),
    )
    .join("\n");
}

beforeEach(() => {
  dnsLookupMock.mockReset();
  putMock.mockReset();
  httpRequestMock.mockReset();
  httpsRequestMock.mockReset();
  warnMock = vi.fn();
  vi.spyOn(console, "warn").mockImplementation(warnMock);

  putMock.mockResolvedValue(undefined);
  transportCalls = [];
  dialedAddresses = [];
  reply = () => ({ status: 404 });
  httpRequestMock.mockImplementation(fakeRequest);
  httpsRequestMock.mockImplementation(fakeRequest);

  dnsLookupMock.mockImplementation(async (hostname: string) => {
    const host = hostname.toLowerCase();
    const blocked = BLOCKED_HOSTS[host];
    if (blocked) return [{ address: blocked, family: blocked.includes(":") ? 6 : 4 }];
    const family = isIP(host);
    if (family) return [{ address: host, family }];
    return [{ address: PUBLIC_IP, family: 4 }];
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("assertPublicUrl", () => {
  it.each([
    "http://localhost/a.png",
    "http://10.1.2.3/a.png",
    "http://172.16.5.4/a.png",
    "http://192.168.1.1/a.png",
    "http://169.254.169.254/latest/meta-data/",
    "http://0.0.0.0/a.png",
    "http://100.64.0.1/a.png",
    "http://224.0.0.1/a.png",
    "http://[::1]/a.png",
    "http://[fd00:ec2::254]/a.png",
    "http://[fe80::1]/a.png",
    "http://[ff02::1]/a.png",
    "http://[::ffff:127.0.0.1]/a.png",
    "http://[64:ff9b::a9fe:a9fe]/a.png",
    "http://[2002:a9fe:a9fe::1]/a.png",
    "http://2130706433/a.png",
    "http://0x7f.1/a.png",
    "http://017700000001/a.png",
    "https://user:pass@example.com/a.png",
    "file:///etc/passwd",
  ])("rejects %s", async (url) => {
    await expect(assertPublicUrl(url)).rejects.toThrow();
  });

  it("accepts a public host after resolving all addresses", async () => {
    const url = await assertPublicUrl("https://cdn.example.com/a.png");

    expect(url.href).toBe("https://cdn.example.com/a.png");
    expect(dnsLookupMock).toHaveBeenCalledWith("cdn.example.com", { all: true });
  });

  it("accepts a public IPv6 literal", async () => {
    const url = await assertPublicUrl(`http://[${PUBLIC_IPV6}]/a.png`);

    expect(url.hostname).toBe(`[${PUBLIC_IPV6}]`);
    expect(dnsLookupMock).not.toHaveBeenCalled();
  });

  it("rejects a hostname whose DNS answer includes a private address", async () => {
    dnsLookupMock.mockResolvedValueOnce([
      { address: PUBLIC_IP, family: 4 },
      { address: "10.0.0.5", family: 4 },
    ]);

    await expect(assertPublicUrl("https://mixed.example/a.png")).rejects.toThrow(/10\.0\.0\.5/);
  });
});

describe("snapshotHtmlAssets", () => {
  it("stores and rewrites a fetched image once for duplicate references", async () => {
    reply = () => ({ status: 200, headers: { "content-type": "image/png" }, body: "PNGDATA" });
    const html = '<img src="a.png"><img src="a.png">';

    const result = await snapshotHtmlAssets({
      html,
      baseUrl: "https://cdn.example.com/brief/index.html",
    });

    const hash = sha256("PNGDATA");
    const expected = `<img src="assets/${hash}.png"><img src="assets/${hash}.png">`;
    expect(result.html).toBe(expected);
    expect(result.warnings).toEqual([]);
    expect(result.fetched).toBe(1);
    expect(result.skipped).toBe(0);

    expect(transportCalls).toHaveLength(1);
    expect(transportCalls[0]?.url.href).toBe("https://cdn.example.com/brief/a.png");
    // The only address Node could dial is the one the pinned lookup returned.
    expect(dialedAddresses).toEqual([PUBLIC_IP]);

    expect(putMock).toHaveBeenCalledTimes(1);
    const [key, bytes, contentType] = putMock.mock.calls[0] ?? [];
    expect(key).toBe(`snapshots/${hash}.png`);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(new TextDecoder().decode(bytes)).toBe("PNGDATA");
    expect(contentType).toBe("image/png");
  });

  it("rewrites CSS url() references and warns about remote @import", async () => {
    const css =
      '@import url("https://fonts.example.com/font.css");\nbody{background:url("/bg.png")}';
    reply = ({ url }) => {
      if (url.href === "https://cdn.example.com/site.css") {
        return { status: 200, headers: { "content-type": "text/css; charset=utf-8" }, body: css };
      }
      if (url.href === "https://cdn.example.com/bg.png") {
        return { status: 200, headers: { "content-type": "image/png" }, body: "BGDATA" };
      }
      return { status: 404 };
    };

    const result = await snapshotHtmlAssets({
      html: '<link rel="stylesheet" href="https://cdn.example.com/site.css">',
    });

    const bgHash = sha256("BGDATA");
    const expectedCss = `@import url("https://fonts.example.com/font.css");\nbody{background:url("assets/${bgHash}.png")}`;
    const cssHash = sha256(expectedCss);

    expect(result.html).toBe(`<link rel="stylesheet" href="assets/${cssHash}.css">`);
    expect(result.fetched).toBe(2);
    expect(result.skipped).toBe(1);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("CSS @import not archived");

    const cssCall = putMock.mock.calls.find(([key]) => String(key).endsWith(".css"));
    expect(cssCall).toBeDefined();
    expect(new TextDecoder().decode(cssCall?.[1])).toBe(expectedCss);
  });

  it("rewrites url() inside inline style blocks", async () => {
    reply = () => ({ status: 200, headers: { "content-type": "image/png" }, body: "BGDATA" });

    const result = await snapshotHtmlAssets({
      html: "<style>body{background:url(https://cdn.example.com/bg.png)}</style>",
    });

    const hash = sha256("BGDATA");
    expect(result.html).toBe(`<style>body{background:url("assets/${hash}.png")}</style>`);
    expect(result.fetched).toBe(1);
  });

  it("stops after five redirects and keeps the original reference", async () => {
    reply = () => ({ status: 302, headers: { location: "https://cdn.example.com/next" } });
    const html = '<img src="https://cdn.example.com/a.png">';

    const result = await snapshotHtmlAssets({ html });

    expect(transportCalls).toHaveLength(6);
    expect(dnsLookupMock).toHaveBeenCalledTimes(6);
    expect(result.html).toBe(html);
    expect(result.fetched).toBe(0);
    expect(result.skipped).toBe(1);
    expect(result.warnings[0]).toContain("unreachable");
    expect(warnOutput()).toMatch(/too many redirects/i);
  });

  it("re-checks the resolved address on redirect and blocks metadata", async () => {
    reply = () => ({
      status: 302,
      headers: { location: "http://169.254.169.254/latest/meta-data" },
    });
    const html = '<img src="https://cdn.example.com/a.png">';

    const result = await snapshotHtmlAssets({ html });

    expect(transportCalls).toHaveLength(1);
    expect(dialedAddresses).toEqual([PUBLIC_IP]);
    expect(result.html).toBe(html);
    // The warning is generic; the blocked address survives only in server logs.
    expect(result.warnings[0]).toContain("unreachable");
    expect(result.warnings[0]).not.toContain("169.254.169.254");
    expect(warnOutput()).toContain("169.254.169.254");
  });

  it("enforces the size cap without storing partial content", async () => {
    reply = () => ({ status: 200, headers: { "content-type": "image/png" }, body: "12345" });
    const html = '<img src="https://cdn.example.com/a.png">';

    const result = await snapshotHtmlAssets({ html, maxBytes: 4 });

    expect(result.html).toBe(html);
    expect(result.fetched).toBe(0);
    expect(result.skipped).toBe(1);
    expect(result.warnings[0]).toMatch(/limit/i);
    expect(putMock).not.toHaveBeenCalled();
  });

  it("enforces the total size cap across multiple assets", async () => {
    reply = () => ({ status: 200, headers: { "content-type": "image/png" }, body: "123456" });
    const html =
      '<img src="https://cdn.example.com/a.png"><img src="https://cdn.example.com/b.png">';

    const result = await snapshotHtmlAssets({ html, maxBytes: 10 });

    const firstHash = sha256("123456");
    expect(result.html).toContain(`assets/${firstHash}.png`);
    expect(result.html).toContain("https://cdn.example.com/b.png");
    expect(result.fetched).toBe(1);
    expect(result.skipped).toBe(1);
    expect(result.warnings[0]).toMatch(/limit/i);
    expect(putMock).toHaveBeenCalledTimes(1);
  });

  it("rejects unsupported content types and keeps the original reference", async () => {
    reply = () => ({
      status: 200,
      headers: { "content-type": "application/octet-stream" },
      body: "hello",
    });
    const html = '<img src="https://cdn.example.com/a.png">';

    const result = await snapshotHtmlAssets({ html });

    expect(result.html).toBe(html);
    expect(result.warnings[0]).toContain("unsupported content type application/octet-stream");
    expect(result.fetched).toBe(0);
    expect(result.skipped).toBe(1);
    expect(putMock).not.toHaveBeenCalled();
  });

  it("retains the original URL and warns when DNS fails", async () => {
    dnsLookupMock.mockRejectedValue(new Error("getaddrinfo ENOTFOUND dns.example"));
    const html = '<img src="https://cdn.example.com/a.png">';

    const result = await snapshotHtmlAssets({ html });

    expect(result.html).toBe(html);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("unreachable");
    expect(result.warnings[0]).not.toContain("ENOTFOUND");
    expect(warnOutput()).toContain("ENOTFOUND");
    expect(result.fetched).toBe(0);
    expect(result.skipped).toBe(1);
    expect(transportCalls).toHaveLength(0);
  });

  it("leaves scripts and comments untouched while rewriting real markup", async () => {
    reply = () => ({ status: 200, headers: { "content-type": "image/png" }, body: "CDATA" });
    const script = '<script>const markup = \'<img src="https://cdn.example.com/a.png">\';</script>';
    const comment = '<!-- <img src="https://cdn.example.com/b.png"> -->';
    const html = `${script}${comment}<img src="https://cdn.example.com/c.png">`;

    const result = await snapshotHtmlAssets({ html });

    const hash = sha256("CDATA");
    expect(result.html).toBe(`${script}${comment}<img src="assets/${hash}.png">`);
    expect(transportCalls).toHaveLength(1);
    expect(transportCalls[0]?.url.href).toBe("https://cdn.example.com/c.png");
  });

  it("does not fetch data or blob references", async () => {
    const html =
      '<img src="data:image/png;base64,AAAA"><img src="blob:https://cdn.example.com/123">';

    const result = await snapshotHtmlAssets({ html });

    expect(result.html).toBe(html);
    expect(result.warnings).toEqual([]);
    expect(result.fetched).toBe(0);
    expect(result.skipped).toBe(0);
    expect(transportCalls).toHaveLength(0);
    expect(dnsLookupMock).not.toHaveBeenCalled();
  });

  it("pins the first DNS answer so a rebinding second answer is never dialed", async () => {
    let answers = 0;
    dnsLookupMock.mockImplementation(async () => {
      answers += 1;
      return answers === 1
        ? [{ address: PUBLIC_IP, family: 4 }]
        : [{ address: "127.0.0.1", family: 4 }];
    });
    reply = () => ({ status: 200, headers: { "content-type": "image/png" }, body: "PNGDATA" });
    const html = '<img src="https://rebind.attacker.example/x.png">';

    const result = await snapshotHtmlAssets({ html });

    expect(result.fetched).toBe(1);
    // Exactly one resolver answer was consumed, and the connect used it.
    expect(dnsLookupMock).toHaveBeenCalledTimes(1);
    expect(dialedAddresses).toEqual([PUBLIC_IP]);
    expect(dialedAddresses.join(",")).not.toContain("127.0.0.1");
    expect(transportCalls).toHaveLength(1);
    expect(transportCalls[0]?.options.lookup).toBeTypeOf("function");
  });
});
