/**
 * Saved-view/collection digest sections are personal, RLS-scoped, and bounded.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool, withRequestRole } from "../harness/db";
import {
  createUserFixture,
  ensureOwnerFixture,
  withIngest,
  type UserFixture,
} from "../harness/fixtures";
import { savedDigestSections } from "../../lib/digest";

const appPool = createPool("app");
const authPool = createPool("auth");
const migratePool = createPool("migrate");
const itemIds: string[] = [];
let owner: UserFixture;
let member: UserFixture;
let other: UserFixture;

async function publishItem(input: {
  title: string;
  category: string;
  createdBy: string;
  searchText: string;
}): Promise<string> {
  const id = randomUUID();
  itemIds.push(id);
  await withIngest(migratePool, (client) =>
    client.query(
      `insert into public.items
         (id, slug, title, summary, type, category, status, published_at,
          created_by, search_text)
       values ($1, $2, $3, $4, 'report', $5, 'published', now(), $6, $7)`,
      [
        id,
        `digest-${id.slice(0, 8)}`,
        input.title,
        input.searchText,
        input.category,
        input.createdBy,
        input.searchText,
      ],
    ),
  );
  return id;
}

beforeAll(async () => {
  const sharedOwner = await ensureOwnerFixture(authPool);
  owner = {
    id: sharedOwner.id,
    email: sharedOwner.email,
    cleanup: async () => undefined,
  };
  member = await createUserFixture(authPool, { name: "Digest Member" });
  other = await createUserFixture(authPool, { name: "Other Member" });
}, 60_000);

afterAll(async () => {
  await withIngest(migratePool, (client) =>
    client.query("delete from public.items where id = any($1::uuid[])", [itemIds]),
  ).catch(() => undefined);
  await other.cleanup();
  await member.cleanup();
  await owner.cleanup();
  await Promise.all([appPool.end(), authPool.end(), migratePool.end()]);
}, 60_000);

describe("saved digest sections", () => {
  it("returns only the member's readable saved views and collections", async () => {
    const since = new Date(Date.now() - 60 * 60 * 1000);
    const item = await publishItem({
      title: "Quarterly procurement note",
      category: "reports",
      createdBy: owner.id,
      searchText: "quarterly procurement note",
    });
    const otherItem = await publishItem({
      title: "Private other note",
      category: "private",
      createdBy: other.id,
      searchText: "private other note",
    });

    await withRequestRole(appPool, { role: "authenticated", userId: member.id }, async (client) => {
      await client.query(
        `insert into public.saved_views (user_id, name, query, pinned)
         values ($1, 'Procurement', $2::jsonb, true)`,
        [member.id, JSON.stringify({ q: "procurement" })],
      );
      const collection = await client.query<{ id: string }>(
        `insert into public.collections (owner_id, name, visibility, query)
         values ($1, 'Digest collection', 'private', $2::jsonb)
         returning id`,
        [member.id, JSON.stringify({ category: "reports" })],
      );
      await client.query(
        "insert into public.collection_items (collection_id, item_id, position) values ($1, $2, 0)",
        [collection.rows[0]!.id, item],
      );
    });

    await withRequestRole(appPool, { role: "authenticated", userId: other.id }, async (client) => {
      await client.query(
        `insert into public.saved_views (user_id, name, query)
         values ($1, 'Only other member', $2::jsonb)`,
        [other.id, JSON.stringify({ q: "private" })],
      );
    });

    const sections = await savedDigestSections(member.id, since);
    expect(sections.map((section) => section.name)).toEqual(
      expect.arrayContaining(["Procurement", "Digest collection"]),
    );
    expect(sections.some((section) => section.name === "Only other member")).toBe(false);
    const view = sections.find((section) => section.name === "Procurement");
    expect(view?.events.map((event) => event.title)).toContain("Quarterly procurement note");
    expect(view?.events.map((event) => event.title)).not.toContain("Private other note");
    expect(sections.flatMap((section) => section.events.map((event) => event.itemId))).not.toContain(
      otherItem,
    );
    expect(sections.length).toBeLessThanOrEqual(12);
  }, 60_000);
});
