import { listCollections } from "@/lib/collections";
import { getPatterns, searchItems } from "@/lib/queries";
import { getReadSessionUser } from "@/lib/session";
import type { PaletteResponse } from "@/components/search/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_QUERY = 160;
const MAX_ITEMS = 12;
const MAX_GROUPS = 6;

function json(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

/**
 * Session-gated search for the command palette. It reuses the same `searchItems`
 * path as `/search`; collections and patterns are filtered to what the caller
 * may already read, so the palette never widens visibility.
 */
export async function GET(request: Request): Promise<Response> {
  let user;
  try {
    user = await getReadSessionUser();
  } catch {
    return json({ error: "search_unavailable" }, 503);
  }
  if (!user) return json({ error: "unauthorized" }, 401);

  const params = new URL(request.url).searchParams;
  const q = (params.get("q") ?? "").trim().slice(0, MAX_QUERY);
  const category = (params.get("category") ?? "").trim();
  const type = (params.get("type") ?? "").trim();

  if (q.length < 2) {
    return json({ items: [], collections: [], patterns: [] } satisfies PaletteResponse);
  }

  try {
    const [search, collections, patterns] = await Promise.all([
      searchItems(user.id, { q, category, type, limit: MAX_ITEMS }),
      listCollections(user.id, { limit: 50 }),
      getPatterns(user.id),
    ]);

    const needle = q.toLocaleLowerCase();
    const collectionMatches = collections
      .filter((collection) => {
        return (
          collection.name.toLocaleLowerCase().includes(needle) ||
          collection.description.toLocaleLowerCase().includes(needle)
        );
      })
      .slice(0, MAX_GROUPS)
      .map((collection) => ({
        id: collection.id,
        name: collection.name,
        description: collection.description,
        itemCount: collection.itemCount,
        query: collection.query,
      }));

    const patternMatches = patterns
      .filter((pattern) => {
        return (
          pattern.name.toLocaleLowerCase().includes(needle) ||
          pattern.description.toLocaleLowerCase().includes(needle) ||
          pattern.type.toLocaleLowerCase().includes(needle)
        );
      })
      .slice(0, MAX_GROUPS)
      .map((pattern) => ({
        id: pattern.id,
        slug: pattern.slug,
        name: pattern.name,
        type: pattern.type,
        description: pattern.description,
      }));

    const body: PaletteResponse = {
      items: search.hits.map((hit) => ({
        id: hit.item.id,
        slug: hit.item.slug,
        title: hit.item.title,
        summary: hit.item.summary,
        type: hit.item.type,
        category: hit.item.category,
        publishedAt: hit.item.publishedAt ?? hit.item.createdAt,
      })),
      collections: collectionMatches,
      patterns: patternMatches,
    };

    return json(body);
  } catch {
    return json({ error: "search_unavailable" }, 503);
  }
}
