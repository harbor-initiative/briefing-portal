import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "../harness/db";
import {
  createUserFixture,
  ensureOwnerFixture,
  withIngest,
  type UserFixture,
} from "../harness/fixtures";
import { askLibrary } from "../../lib/ask";

const authPool = createPool("auth");
const migratePool = createPool("migrate");
const itemIds: string[] = [];
let ownerId = "";
let member: UserFixture;
let other: UserFixture;

async function publishItem(title: string, phrase: string, createdBy: string): Promise<string> {
  const id = randomUUID();
  itemIds.push(id);
  await withIngest(migratePool, (client) =>
    client.query(
      `insert into public.items
         (id, slug, title, summary, type, status, published_at, created_by, search_text)
       values ($1, $2, $3, $4, 'report', 'published', now(), $5, $6)`,
      [id, `ask-${id.slice(0, 8)}`, title, phrase, createdBy, `${title} ${phrase}`],
    ),
  );
  return id;
}

beforeAll(async () => {
  const sharedOwner = await ensureOwnerFixture(authPool);
  ownerId = sharedOwner.id;
  member = await createUserFixture(authPool, { name: "Ask Member" });
  other = await createUserFixture(authPool, { name: "Ask Other" });
}, 60_000);

afterAll(async () => {
  await withIngest(migratePool, (client) =>
    client.query("delete from public.items where id = any($1::uuid[])", [itemIds]),
  ).catch(() => undefined);
  await other.cleanup();
  await member.cleanup();
  await Promise.all([authPool.end(), migratePool.end()]);
}, 60_000);

describe("Ask citations", () => {
  it("answers only from readable sources and carries their links", async () => {
    const readable = await publishItem(
      "Procurement decision log",
      "The procurement decision log records the vendor review.",
      ownerId,
    );
    const otherPrivateDraft = await publishItem(
      "Other member private draft",
      "A private draft about procurement that must not leak.",
      other.id,
    );
    await withIngest(migratePool, (client) =>
      client.query("update public.items set status = 'draft' where id = $1", [
        otherPrivateDraft,
      ]),
    );

    const result = await askLibrary(member.id, "procurement", 5);
    expect(result.question).toBe("procurement");
    expect(result.answer).toContain("procurement");
    expect(result.citations.length).toBeGreaterThan(0);
    expect(result.citations[0]?.href).toMatch(/^\/b\//);
    expect(result.citations.some((citation) => citation.slug.startsWith("ask-"))).toBe(true);
    expect(result.citations.map((citation) => citation.title)).toContain(
      "Procurement decision log",
    );
    expect(result.citations.map((citation) => citation.title)).not.toContain(
      "Other member private draft",
    );
    expect(result.citations[0]?.plainText).not.toContain("private draft");
    expect(result.citations[0]?.index).toBe(1);
    expect(readable).toBeTruthy();
  }, 60_000);

  it("returns no invented answer when nothing readable matches", async () => {
    const result = await askLibrary(member.id, "zzzz-no-source-zzzz", 5);
    expect(result.citations).toEqual([]);
    expect(result.answer).toBeNull();
  }, 60_000);
});
