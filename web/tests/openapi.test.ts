/**
 * OpenAPI conformance: the document, the registered operation matrix and every
 * route file under `app/api/v1/**` must describe the same methods and paths.
 *
 * The route is executed in a child `tsx` process because the application uses
 * the `@/` tsconfig alias, which plain Vitest does not resolve without an extra
 * plugin. The child imports the real route module, so the comparison is against
 * the response the server returns, not a copy of its source.
 */
import { spawnSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { IMPLEMENTED_OPERATION_SPECS } from "../lib/scopes";

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const API_V1_DIR = path.join(WEB_ROOT, "app", "api", "v1");
const OPENAPI_ROUTE = path.join(WEB_ROOT, "app", "api", "openapi.json", "route.ts");

const HANDLER_METHODS = /export\s+(?:(?:async\s+)?function|const)\s+(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\b/g;
const SUPPORTED_METHODS = new Set(["GET", "POST", "PUT", "DELETE"]);

type OpenApiOperation = {
  operationId?: unknown;
  "x-required-scopes"?: unknown;
  "x-implemented"?: unknown;
  security?: unknown;
};

type OpenApiDocument = {
  openapi?: unknown;
  paths?: Record<string, Record<string, OpenApiOperation>>;
};

function loadOpenApiDocument(): OpenApiDocument {
  const script = `
    const module = await import(${JSON.stringify(pathToFileURL(OPENAPI_ROUTE).href)});
    const response = module.GET();
    process.stdout.write(await response.text());
  `;
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "--eval", script],
    { cwd: WEB_ROOT, encoding: "utf8", timeout: 30_000 },
  );
  if (result.status !== 0) {
    throw new Error(
      `openapi route failed (${result.status ?? "signal"}):\n${result.stderr || result.stdout}`,
    );
  }
  return JSON.parse(result.stdout) as OpenApiDocument;
}

/** One child run for the whole file; the route is deterministic and pure. */
const DOCUMENT = loadOpenApiDocument();

async function walkRouteFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await walkRouteFiles(target)));
    else if (entry.isFile() && entry.name === "route.ts") files.push(target);
  }
  return files;
}

/** Turn `briefings/[slug]/shares/[shareId]` into `/api/v1/briefings/{slug}/shares/{shareId}`. */
function routePathFor(file: string): string {
  const relative = path.relative(API_V1_DIR, path.dirname(file));
  const segments = relative
    .split(path.sep)
    .filter(Boolean)
    .map((segment) => {
      if (segment.startsWith("[...") && segment.endsWith("]")) {
        return `{${segment.slice(4, -1)}}`;
      }
      if (segment.startsWith("[") && segment.endsWith("]")) {
        return `{${segment.slice(1, -1)}}`;
      }
      return segment;
    });
  return ["/api/v1", ...segments].join("/");
}

function methodsIn(source: string): string[] {
  return [...source.matchAll(HANDLER_METHODS)].map((match) => match[1]!);
}

function documentedOperations(document: OpenApiDocument): string[] {
  return Object.entries(document.paths ?? {}).flatMap(([routePath, item]) =>
    Object.keys(item).map((method) => `${method.toUpperCase()} ${routePath}`),
  );
}

function specOperations(): string[] {
  return IMPLEMENTED_OPERATION_SPECS.map((spec) => `${spec.method} ${spec.path}`);
}

describe("OpenAPI conformance", () => {
  it("documents exactly the registered implemented operations", () => {
    expect(DOCUMENT.openapi).toBe("3.1.0");

    expect(documentedOperations(DOCUMENT).sort()).toEqual(specOperations().sort());
  });

  it("documents every method exported by every app/api/v1 route file", async () => {
    const documented = new Set(documentedOperations(DOCUMENT));
    const physical = new Set<string>();

    for (const file of await walkRouteFiles(API_V1_DIR)) {
      const routePath = routePathFor(file);
      const methods = methodsIn(await readFile(file, "utf8"));
      expect(methods.length, `${routePath} exports no supported handler`).toBeGreaterThan(0);
      for (const method of methods) {
        expect(
          SUPPORTED_METHODS.has(method),
          `${routePath} exports unsupported method ${method}`,
        ).toBe(true);
        physical.add(`${method} ${routePath}`);
      }
    }

    expect([...physical].sort()).toEqual([...documented].sort());
  });

  it("keeps per-operation scopes and security in lockstep with scopes.ts", () => {
    for (const spec of IMPLEMENTED_OPERATION_SPECS) {
      const operation = DOCUMENT.paths?.[spec.path]?.[spec.method.toLowerCase()];
      expect(operation, `${spec.method} ${spec.path}`).toBeDefined();
      expect(operation!["x-implemented"], `${spec.operation} x-implemented`).toBe(true);
      expect(operation!["x-required-scopes"], `${spec.operation} scopes`).toEqual([
        ...spec.scopes,
      ]);
      expect(operation!.security, `${spec.operation} security`).toEqual([{ bearerAuth: [] }]);
      expect(operation!.operationId, `${spec.operation} operationId`).toBe(
        spec.operation.replaceAll(".", "_"),
      );
    }
  });

  it("does not publish planned operations or undocumented alias paths", () => {
    expect(DOCUMENT.paths?.["/api/v1/notifications"]).toBeUndefined();
    for (const routePath of Object.keys(DOCUMENT.paths ?? {})) {
      expect(routePath.startsWith("/api/v1/"), routePath).toBe(true);
    }
    for (const spec of IMPLEMENTED_OPERATION_SPECS) {
      expect(spec.planned, `${spec.operation} is planned`).not.toBe(true);
    }
  });
});
