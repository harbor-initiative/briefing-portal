/**
 * Phase 3 / agent-gate end-to-end contract.
 *
 * One deterministic round trip proves the gate and the agent HTTP surface
 * together, against a local `next dev` and the disposable Postgres from
 * `web/scripts/test-db.sh`:
 *
 *   gate open -> scoped keys -> idempotent draft -> asset -> publish ->
 *   stale CAS 409 -> rollback -> share -> human request (inbox/ack/reply) ->
 *   key revoke kills the share -> audit + provenance.
 *
 * Every product action is an HTTP request. Fixtures and the gate snapshot are
 * handled by `seed.ts`; the gate is restored exactly as found in `afterAll`.
 */
import { createHash, randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool, withRequestRole } from "../harness/db";
import { appRequest, startNextServer, type NextServer } from "../harness/http";
import {
  asIngest,
  cleanupFixtures,
  createAgentKey,
  createHumanRequest,
  ensureOwner,
  openGate,
  readGate,
  revokeAgentKey,
  type AgentKeyFixture,
  type GateSnapshot,
  type OwnerFixture,
} from "./seed";

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const STORAGE_ROOT = path.resolve(WEB_ROOT, `.data/agent-flow-${randomUUID()}`);
const GATE_COMMIT = "agent-flow-e2e-0000000";

const appPool = createPool("app");
const authPool = createPool("auth");
const migratePool = createPool("migrate");

let server: NextServer;
let owner: OwnerFixture;
let priorGate: GateSnapshot | undefined;
let mainKey: AgentKeyFixture;
let assetsOnlyKey: AgentKeyFixture;
let publishOnlyKey: AgentKeyFixture;
let savedEnv: Record<string, string | undefined> = {};

const itemIds: string[] = [];
const keyIds: string[] = [];

const fileSchema = z.object({ path: z.string() }).passthrough();
const itemSchema = z
  .object({
    id: z.string(),
    slug: z.string(),
    title: z.string(),
    status: z.string(),
    currentChangesetId: z.string().nullable(),
    files: z.array(fileSchema),
  })
  .passthrough();
const itemEnvelope = z.object({ data: itemSchema }).passthrough();
const listEnvelope = z
  .object({ data: z.array(z.object({ slug: z.string() }).passthrough()) })
  .passthrough();
const errorEnvelope = z
  .object({
    error: z.object({ code: z.string(), message: z.string() }),
    reason: z.string().optional(),
    current_changeset_id: z.string().nullable().optional(),
  })
  .passthrough();
const publishEnvelope = z
  .object({ data: z.object({ slug: z.string(), status: z.string() }).passthrough() })
  .passthrough();
const assetEnvelope = z
  .object({
    data: z
      .object({
        changesetId: z.string(),
        file: z
          .object({ path: z.string(), bytes: z.number(), change: z.string() })
          .passthrough(),
      })
      .passthrough(),
  })
  .passthrough();
const rollbackEnvelope = z
  .object({ data: z.object({ changesetId: z.string(), slug: z.string() }).passthrough() })
  .passthrough();
const shareEnvelope = z
  .object({ data: z.object({ shareId: z.string(), url: z.string() }).passthrough() })
  .passthrough();
const inboxEnvelope = z
  .object({
    data: z.array(
      z
        .object({
          id: z.string(),
          kind: z.string(),
          request_id: z.string().nullable(),
          payload: z.object({ prompt: z.string().optional() }).passthrough(),
        })
        .passthrough(),
    ),
  })
  .passthrough();
const ackEnvelope = z
  .object({
    data: z
      .object({ read_at: z.string().nullable(), handled_at: z.string().nullable() })
      .passthrough(),
  })
  .passthrough();
const replyEnvelope = z
  .object({ data: z.object({ id: z.string(), status: z.string() }).passthrough() })
  .passthrough();
const requestsEnvelope = z
  .object({
    data: z.array(
      z
        .object({
          id: z.string(),
          status: z.string(),
          completed_at: z.string().nullable(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function approvalHash(method: string, pathname: string, body: string): string {
  return createHash("sha256")
    .update(`${method.toUpperCase()}\n${pathname}\n`)
    .update(body, "utf8")
    .digest("hex");
}

type ApiInit = {
  method?: string;
  key?: string;
  body?: unknown;
  idempotencyKey?: string;
  headers?: Record<string, string>;
};

type ApiResult = {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
  json: unknown;
};

async function api(requestPath: string, init: ApiInit = {}): Promise<ApiResult> {
  const headers: Record<string, string> = { ...init.headers };
  if (init.key) headers.authorization = `Bearer ${init.key}`;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  if (init.idempotencyKey) headers["idempotency-key"] = init.idempotencyKey;
  const response = await appRequest(requestPath, {
    method: init.method ?? "GET",
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  let json: unknown = null;
  try {
    json = response.body ? (JSON.parse(response.body) as unknown) : null;
  } catch {
    json = null;
  }
  return { status: response.status, headers: response.headers, text: response.body, json };
}

function expectStatus(result: ApiResult, status: number): void {
  expect(result.status, `${result.status}: ${result.text.slice(0, 500)}`).toBe(status);
}

async function readItem(slug: string, key: string): Promise<z.infer<typeof itemSchema>> {
  const result = await api(`/api/v1/briefings/${slug}`, { key });
  expectStatus(result, 200);
  return itemEnvelope.parse(result.json).data;
}

/**
 * `pnpm test` is the unit command and runs without Postgres. This file needs
 * the disposable database exported by `scripts/test-db.sh`; without those
 * explicit DSNs the suite (and its hooks) are skipped instead of failing the
 * unit job.
 */
const HAS_DB_ENV = Boolean(
  process.env.DATABASE_URL && process.env.MIGRATE_DATABASE_URL,
);
const suite = HAS_DB_ENV ? describe : describe.skip;

if (HAS_DB_ENV) {
beforeAll(async () => {
  owner = await ensureOwner(authPool);
  priorGate = await readGate(migratePool);
  await openGate(appPool, owner.id, GATE_COMMIT);

  mainKey = await createAgentKey(appPool, owner.id, "agent-flow-content", [
    "read",
    "content",
    "assets",
    "publish",
    "share",
    "inbox",
  ]);
  assetsOnlyKey = await createAgentKey(appPool, owner.id, "agent-flow-assets", [
    "read",
    "assets",
  ]);
  publishOnlyKey = await createAgentKey(appPool, owner.id, "agent-flow-publish", [
    "read",
    "publish",
  ]);
  keyIds.push(mainKey.id, assetsOnlyKey.id, publishOnlyKey.id);

  savedEnv = {
    APP_ORIGIN: process.env.APP_ORIGIN,
    APP_TEST_URL: process.env.APP_TEST_URL,
    CONTENT_ORIGIN: process.env.CONTENT_ORIGIN,
    CONTENT_TEST_URL: process.env.CONTENT_TEST_URL,
    STORAGE_LOCAL_ROOT: process.env.STORAGE_LOCAL_ROOT,
  };
  server = await startNextServer({
    env: {
      AGENT_KEYS_ALLOWED: "true",
      STORAGE_DRIVER: "local",
      STORAGE_LOCAL_ROOT: STORAGE_ROOT,
    },
  });
  process.env.APP_ORIGIN = server.baseUrl;
  process.env.APP_TEST_URL = server.baseUrl;
  process.env.CONTENT_ORIGIN = `http://content.localhost:${new URL(server.baseUrl).port}`;
  process.env.CONTENT_TEST_URL = server.baseUrl;
  process.env.STORAGE_LOCAL_ROOT = STORAGE_ROOT;
}, 180_000);

afterAll(async () => {
  try {
    if (priorGate !== undefined) {
      await cleanupFixtures(migratePool, {
        ownerId: owner?.id ?? null,
        keyIds,
        itemIds,
        gateCommit: GATE_COMMIT,
        priorGate,
      });
    }
  } finally {
    await server?.stop().catch(() => undefined);
    await rm(STORAGE_ROOT, { recursive: true, force: true }).catch(() => undefined);
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await Promise.all([appPool.end(), authPool.end(), migratePool.end()]);
  }
}, 120_000);
}

suite("agent gate and Phase 3 content round trip", () => {
  it("runs the full scoped agent flow and leaves audit and provenance", async () => {
    const suffix = randomUUID().slice(0, 8);
    const slug = `agent-flow-${suffix}`;
    const title = `Agent flow ${suffix}`;
    const html = `<h1>${title}</h1><p>Phase 3 agent evidence.</p>`;
    const createPayload = {
      slug,
      title,
      summary: "Idempotent agent round trip",
      type: "report",
      category: "harness",
      tags: ["agent", "e2e"],
      html,
      run_id: "run-agent-flow",
      model: "test-model-1",
      prompt_hash: sha256Hex("agent flow prompt"),
      pattern_slug: "quarterly-brief",
      pattern_version: 2,
    };

    // --- negative scope checks: a key cannot borrow another key's surface ---
    const assetsCreate = await api("/api/v1/briefings", {
      method: "POST",
      key: assetsOnlyKey.secret,
      body: { title: "Assets only", html: "<p>no content scope</p>" },
    });
    expectStatus(assetsCreate, 403);
    expect(errorEnvelope.parse(assetsCreate.json).error.code).toBe("insufficient_scope");

    const publishCreate = await api("/api/v1/briefings", {
      method: "POST",
      key: publishOnlyKey.secret,
      body: { title: "Publish only", html: "<p>no content scope</p>" },
    });
    expectStatus(publishCreate, 403);
    expect(errorEnvelope.parse(publishCreate.json).error.code).toBe("insufficient_scope");

    const assetsPublish = await api(`/api/v1/briefings/${slug}/publish`, {
      method: "POST",
      key: assetsOnlyKey.secret,
    });
    expectStatus(assetsPublish, 403);
    expect(errorEnvelope.parse(assetsPublish.json).error.code).toBe("insufficient_scope");

    const publishAsset = await api(`/api/v1/briefings/${slug}/assets`, {
      method: "POST",
      key: publishOnlyKey.secret,
      body: {
        path: "assets/nope.txt",
        content_base64: Buffer.from("nope").toString("base64"),
      },
    });
    expectStatus(publishAsset, 403);
    expect(errorEnvelope.parse(publishAsset.json).error.code).toBe("insufficient_scope");

    // --- idempotent draft creation ---
    const createIdempotencyKey = `agent-flow-create-${suffix}`;
    const created = await api("/api/v1/briefings", {
      method: "POST",
      key: mainKey.secret,
      idempotencyKey: createIdempotencyKey,
      body: createPayload,
    });
    expectStatus(created, 201);
    const item = itemEnvelope.parse(created.json).data;
    itemIds.push(item.id);
    expect(item).toMatchObject({ slug, title, status: "draft" });
    const initialChangesetId = item.currentChangesetId;
    expect(initialChangesetId).toMatch(/^[0-9a-f-]{36}$/);
    if (!initialChangesetId) throw new Error("the draft has no current changeset");

    const replay = await api("/api/v1/briefings", {
      method: "POST",
      key: mainKey.secret,
      idempotencyKey: createIdempotencyKey,
      body: createPayload,
    });
    expectStatus(replay, 201);
    expect(itemEnvelope.parse(replay.json).data).toMatchObject({ id: item.id, slug });

    const counts = await asIngest(migratePool, async (client) => {
      const items = await client.query<{ count: string }>(
        "select count(*)::text as count from public.items where slug = $1 and created_by_agent = $2",
        [slug, mainKey.id],
      );
      const changesets = await client.query<{ count: string }>(
        "select count(*)::text as count from public.changesets where item_id = $1",
        [item.id],
      );
      return {
        items: Number(items.rows[0]?.count),
        changesets: Number(changesets.rows[0]?.count),
      };
    });
    expect(counts).toEqual({ items: 1, changesets: 1 });

    const listed = await api(`/api/v1/briefings?q=${encodeURIComponent(title)}`, {
      key: mainKey.secret,
    });
    expectStatus(listed, 200);
    expect(
      listEnvelope.parse(listed.json).data.filter((row) => row.slug === slug),
    ).toHaveLength(1);

    // --- asset upload on the current changeset ---
    const assetBody = "agent flow asset\n";
    const asset = await api(`/api/v1/briefings/${slug}/assets`, {
      method: "POST",
      key: mainKey.secret,
      idempotencyKey: `agent-flow-asset-${suffix}`,
      body: {
        path: "assets/note.txt",
        content_base64: Buffer.from(assetBody).toString("base64"),
        content_type: "text/plain",
        base_changeset_id: initialChangesetId,
        run_id: "run-agent-flow",
        model: "test-model-1",
      },
    });
    expectStatus(asset, 201);
    const assetData = assetEnvelope.parse(asset.json).data;
    const assetChangesetId = assetData.changesetId;
    expect(assetData.file).toMatchObject({
      path: "assets/note.txt",
      bytes: Buffer.byteLength(assetBody),
      change: "added",
    });

    const afterAsset = await readItem(slug, mainKey.secret);
    expect(afterAsset.currentChangesetId).toBe(assetChangesetId);
    expect(afterAsset.files.map((file) => file.path)).toEqual(
      expect.arrayContaining(["index.html", "assets/note.txt"]),
    );

    // --- publish with the publish scope ---
    const published = await api(`/api/v1/briefings/${slug}/publish`, {
      method: "POST",
      key: mainKey.secret,
    });
    expectStatus(published, 200);
    expect(publishEnvelope.parse(published.json).data).toMatchObject({
      slug,
      status: "published",
    });
    const live = await readItem(slug, mainKey.secret);
    expect(live.status).toBe("published");

    // --- stale optimistic-concurrency guard ---
    const stale = await api(`/api/v1/briefings/${slug}`, {
      method: "PUT",
      key: mainKey.secret,
      body: {
        title: `${title} stale`,
        html: `<h1>${title} stale</h1>`,
        base_changeset_id: randomUUID(),
      },
    });
    expectStatus(stale, 409);
    const staleBody = errorEnvelope.parse(stale.json);
    expect(staleBody.error.code).toBe("conflict");
    expect(staleBody.reason).toBe("base_mismatch");
    expect(staleBody.current_changeset_id).toBe(assetChangesetId);

    // --- rollback to the original changeset ---
    const rollback = await api(`/api/v1/briefings/${slug}/rollback`, {
      method: "POST",
      key: mainKey.secret,
      idempotencyKey: `agent-flow-rollback-${suffix}`,
      body: {
        changeset_id: initialChangesetId,
        base_changeset_id: assetChangesetId,
        run_id: "run-rollback",
        model: "test-model-2",
      },
    });
    expectStatus(rollback, 200);
    const rollbackChangesetId = rollbackEnvelope.parse(rollback.json).data.changesetId;
    expect(rollbackChangesetId).not.toBe(initialChangesetId);
    expect(rollbackChangesetId).not.toBe(assetChangesetId);

    const rolledBack = await readItem(slug, mainKey.secret);
    expect(rolledBack.currentChangesetId).toBe(rollbackChangesetId);
    expect(rolledBack.files.map((file) => file.path)).toEqual(["index.html"]);

    // --- mint a share for the own, published item ---
    const share = await api(`/api/v1/briefings/${slug}/share`, {
      method: "POST",
      key: mainKey.secret,
      idempotencyKey: `agent-flow-share-${suffix}`,
      body: { days: 7 },
    });
    expectStatus(share, 200);
    const shareData = shareEnvelope.parse(share.json).data;
    expect(shareData.url.startsWith(server.baseUrl)).toBe(true);
    const shareToken = new URL(shareData.url).pathname.split("/").filter(Boolean).pop();
    expect(shareToken).toBeTruthy();
    if (!shareToken) throw new Error("share URL has no token");

    const sharePreview = await appRequest(`/a/${shareToken}`);
    expect(sharePreview.status).toBe(200);
    expect(sharePreview.body).toContain(title);

    // --- owner-created human request: inbox list, ack, reply ---
    const human = await createHumanRequest(
      appPool,
      owner.id,
      mainKey.id,
      "Summarize this week's agent flow evidence.",
    );
    const inbox = await api("/api/v1/inbox?limit=50", { key: mainKey.secret });
    expectStatus(inbox, 200);
    const requestEvent = inboxEnvelope
      .parse(inbox.json)
      .data.find((event) => event.request_id === human.requestId);
    expect(requestEvent).toBeTruthy();
    if (!requestEvent) throw new Error("inbox has no request event");
    expect(requestEvent.kind).toBe("request");
    expect(requestEvent.payload.prompt).toContain("agent flow evidence");

    const ack = await api(`/api/v1/inbox/${requestEvent.id}/ack`, {
      method: "POST",
      key: mainKey.secret,
    });
    expectStatus(ack, 200);
    expect(ackEnvelope.parse(ack.json).data).toMatchObject({
      read_at: expect.any(String),
      handled_at: expect.any(String),
    });

    const reply = await api(`/api/v1/requests/${human.requestId}/reply`, {
      method: "POST",
      key: mainKey.secret,
      body: { status: "done", message: "Evidence attached." },
    });
    expectStatus(reply, 200);
    expect(replyEnvelope.parse(reply.json).data).toMatchObject({
      id: human.requestId,
      status: "done",
    });

    const requests = await api("/api/v1/requests", { key: mainKey.secret });
    expectStatus(requests, 200);
    const answered = requestsEnvelope
      .parse(requests.json)
      .data.find((row) => row.id === human.requestId);
    expect(answered?.status).toBe("done");
    expect(answered?.completed_at).toBeTruthy();

    // --- revoking the key kills its share and its API access ---
    await revokeAgentKey(appPool, owner.id, mainKey.id);

    const deadShare = await asIngest(migratePool, async (client) => {
      const result = await client.query<{ revoked_at: Date | null }>(
        "select revoked_at from public.share_links where id = $1",
        [shareData.shareId],
      );
      return result.rows[0]?.revoked_at ?? null;
    });
    expect(deadShare).not.toBeNull();

    const deadPreview = await appRequest(`/a/${shareToken}`);
    expect(deadPreview.status).toBe(200);
    expect(deadPreview.body).toContain("This link is not available");
    expect(deadPreview.body).not.toContain(title);

    const revoked = await api("/api/v1/briefings", { key: mainKey.secret });
    expectStatus(revoked, 401);
    expect(errorEnvelope.parse(revoked.json).error.code).toBe("unauthorized");

    // --- audit rows: domain writes and route decisions ---
    const audit = await asIngest(migratePool, async (client) => {
      const result = await client.query<{
        action: string;
        via: string;
        item_id: string | null;
        agent_key_id: string | null;
        detail: { status?: number } | null;
      }>(
        `select action, via, item_id, agent_key_id, detail
           from public.access_log
          where agent_key_id = $1 or item_id = $2
          order by id`,
        [mainKey.id, item.id],
      );
      return result.rows;
    });
    const agentActions = new Set(
      audit
        .filter((row) => row.agent_key_id === mainKey.id && row.via === "agent")
        .map((row) => row.action),
    );
    for (const action of [
      "briefings.create",
      "briefings.assets",
      "briefings.publish",
      "briefings.rollback",
      "briefings.share",
      "inbox.ack",
      "requests.reply",
      "briefing.create",
      "briefing.asset",
      "briefing.publish",
      "briefing.rollback",
      "share.mint",
    ]) {
      expect(agentActions.has(action), `missing audit action ${action}`).toBe(true);
    }
    expect(
      audit.some((row) => row.action === "briefing.asset" && row.item_id === item.id),
    ).toBe(true);
    expect(
      audit.some(
        (row) => row.action === "briefings.update" && row.detail?.status === 409,
      ),
    ).toBe(true);

    // --- provenance persisted on every changeset ---
    const changesets = await asIngest(migratePool, async (client) => {
      const result = await client.query<{
        id: string;
        parent_id: string | null;
        agent_key_id: string | null;
        run_id: string | null;
        model: string | null;
        prompt_hash: string | null;
        pattern_slug: string | null;
        pattern_version: number | null;
        files: Array<{ path: string }>;
      }>(
        `select id, parent_id, agent_key_id, run_id, model, prompt_hash,
                pattern_slug, pattern_version, files
           from public.changesets
          where item_id = $1
          order by created_at`,
        [item.id],
      );
      return result.rows;
    });
    const initial = changesets.find((row) => row.id === initialChangesetId);
    expect(initial).toMatchObject({
      parent_id: null,
      agent_key_id: mainKey.id,
      run_id: "run-agent-flow",
      model: "test-model-1",
      prompt_hash: sha256Hex("agent flow prompt"),
      pattern_slug: "quarterly-brief",
      pattern_version: 2,
    });
    const rolled = changesets.find((row) => row.id === rollbackChangesetId);
    expect(rolled).toMatchObject({
      parent_id: assetChangesetId,
      agent_key_id: mainKey.id,
      run_id: "run-rollback",
      model: "test-model-2",
    });
    expect(rolled?.files.map((file) => file.path)).toEqual(["index.html"]);
    for (const row of changesets) expect(row.agent_key_id).toBe(mainKey.id);
  }, 240_000);

  it("persists append-only agent run activity for the key and owner", async () => {
    const runKey = await createAgentKey(appPool, owner.id, "agent-flow-runs", [
      "read",
      "content",
    ]);
    keyIds.push(runKey.id);
    const runId = `run-${randomUUID()}`;
    const first = await api("/api/v1/runs/events", {
      method: "POST",
      key: runKey.secret,
      body: {
        run_id: runId,
        kind: "started",
        message: "The agent started the task.",
        payload: { step: 1 },
      },
    });
    expectStatus(first, 201);
    const second = await api("/api/v1/runs/events", {
      method: "POST",
      key: runKey.secret,
      body: {
        run_id: runId,
        kind: "completed",
        message: "The agent completed the task.",
        payload: { step: 2 },
      },
    });
    expectStatus(second, 201);

    const listed = await api("/api/v1/runs?limit=20", { key: runKey.secret });
    expectStatus(listed, 200);
    const runs = z
      .object({
        data: z.array(
          z.object({ runId: z.string(), eventCount: z.number(), lastKind: z.string() }),
        ),
      })
      .parse(listed.json).data;
    expect(runs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ runId, eventCount: 2, lastKind: "completed" }),
      ]),
    );

    const events = await api(`/api/v1/runs/${encodeURIComponent(runId)}`, {
      key: runKey.secret,
    });
    expectStatus(events, 200);
    const rows = z
      .object({ data: z.array(z.object({ runId: z.string(), kind: z.string() })) })
      .parse(events.json).data;
    expect(rows.map((row) => row.kind)).toEqual(["started", "completed"]);
  }, 60_000);

  it("requires a payload-bound approval and consumes it exactly once", async () => {
    const key = await createAgentKey(appPool, owner.id, "agent-flow-approval", [
      "read",
      "content",
    ]);
    keyIds.push(key.id);
    await withRequestRole(
      appPool,
      { role: "authenticated", userId: owner.id },
      (client) =>
        client.query(
          `insert into public.agent_key_action_policies (agent_key_id, create_draft)
           values ($1, 'ask')
           on conflict (agent_key_id) do update set create_draft = 'ask'`,
          [key.id],
        ),
    );

    const suffix = randomUUID().slice(0, 8);
    const body = {
      slug: `agent-approval-${suffix}`,
      title: `Agent approval ${suffix}`,
      type: "report",
      html: `<h1>Agent approval ${suffix}</h1><p>Payload-bound approval.</p>`,
    };
    const path = "/api/v1/briefings";
    const payloadHash = approvalHash("POST", path, JSON.stringify(body));

    const blocked = await api(path, { method: "POST", key: key.secret, body });
    expectStatus(blocked, 403);
    expect(errorEnvelope.parse(blocked.json).error.code).toBe("approval_required");

    const createdRequest = await api("/api/v1/approvals", {
      method: "POST",
      key: key.secret,
      body: {
        action: "create_draft",
        resource_type: "briefing",
        resource_id: randomUUID(),
        method: "POST",
        path,
        payload_hash: payloadHash,
      },
    });
    expectStatus(createdRequest, 201);
    const approvalId = z
      .object({ data: z.object({ id: z.string() }).passthrough() })
      .parse(createdRequest.json).data.id;

    const listed = await api("/api/v1/approvals", { key: key.secret });
    expectStatus(listed, 200);
    expect(
      z
        .object({ data: z.array(z.object({ id: z.string() })) })
        .parse(listed.json)
        .data.some((entry) => entry.id === approvalId),
    ).toBe(true);

    const decision = await withRequestRole(
      appPool,
      { role: "authenticated", userId: owner.id },
      (client) =>
        client.query<{ status: string }>(
          "select public.app_decide_approval_request($1::uuid, 'approved', 'harness') as status",
          [approvalId],
        ),
    );
    expect(decision.rows[0]?.status).toBe("approved");

    const retried = await api(path, {
      method: "POST",
      key: key.secret,
      body,
      headers: { "x-approval-id": approvalId },
    });
    expectStatus(retried, 201);
    const item = itemEnvelope.parse(retried.json).data;
    itemIds.push(item.id);

    const replayed = await api(path, {
      method: "POST",
      key: key.secret,
      body,
      headers: { "x-approval-id": approvalId },
    });
    expectStatus(replayed, 403);
    expect(errorEnvelope.parse(replayed.json).error.code).toBe("approval_required");

    const wrongPayload = await api(path, {
      method: "POST",
      key: key.secret,
      body: { ...body, title: `${body.title} changed` },
      headers: { "x-approval-id": approvalId },
    });
    expectStatus(wrongPayload, 403);
    expect(errorEnvelope.parse(wrongPayload.json).error.code).toBe("approval_required");

    // Idempotent replay is checked before the single-use claim, so a successful
    // request can be replayed without burning a second approval.
    const replayBody = {
      ...body,
      slug: `agent-approval-replay-${suffix}`,
      title: `Agent approval replay ${suffix}`,
    };
    const replayHash = approvalHash("POST", path, JSON.stringify(replayBody));
    const replayRequest = await api("/api/v1/approvals", {
      method: "POST",
      key: key.secret,
      body: {
        action: "create_draft",
        resource_type: "briefing",
        resource_id: randomUUID(),
        method: "POST",
        path,
        payload_hash: replayHash,
      },
    });
    expectStatus(replayRequest, 201);
    const replayApprovalId = z
      .object({ data: z.object({ id: z.string() }).passthrough() })
      .parse(replayRequest.json).data.id;
    await withRequestRole(
      appPool,
      { role: "authenticated", userId: owner.id },
      (client) =>
        client.query(
          "select public.app_decide_approval_request($1::uuid, 'approved', 'harness')",
          [replayApprovalId],
        ),
    );
    const replayKey = `agent-approval-replay-${suffix}`;
    const firstReplay = await api(path, {
      method: "POST",
      key: key.secret,
      idempotencyKey: replayKey,
      body: replayBody,
      headers: { "x-approval-id": replayApprovalId },
    });
    expectStatus(firstReplay, 201);
    const replayItem = itemEnvelope.parse(firstReplay.json).data;
    itemIds.push(replayItem.id);
    const secondReplay = await api(path, {
      method: "POST",
      key: key.secret,
      idempotencyKey: replayKey,
      body: replayBody,
      headers: { "x-approval-id": replayApprovalId },
    });
    expectStatus(secondReplay, 201);
    expect(itemEnvelope.parse(secondReplay.json).data.id).toBe(replayItem.id);
  }, 120_000);
});
