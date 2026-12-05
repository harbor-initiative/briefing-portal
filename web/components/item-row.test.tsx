/**
 * F6 evidence: a Library row stamps the sort the surrounding list is ordered
 * on. Under the Date added sort the stamp is the creation time, never the
 * activity key. The two candidate instants differ by six months, so a row that
 * stamps the wrong key renders a visibly wrong date.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ItemRow } from "./item-row";
import type { Item } from "@/lib/types";

const ITEM: Item = {
  id: "11111111-1111-1111-1111-111111111111",
  slug: "shelf-stamp",
  relPath: null,
  title: "Shelf stamp fixture",
  summary: "",
  type: "report",
  category: "evidence",
  tags: [],
  theme: null,
  interactive: false,
  status: "published",
  currentChangesetId: null,
  publishedAt: null,
  activityAt: "2026-12-01T00:00:00.000Z",
  tombstonedAt: null,
  createdAt: "2026-06-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  entryPath: null,
  mime: null,
};

describe("ItemRow stamp", () => {
  it("stamps the creation time under the Date added sort", () => {
    const html = renderToStaticMarkup(
      <ItemRow item={ITEM} variant="shelf" sort="added" />,
    );
    // React's static markup emits the prop name; the HTML parser lowercases
    // it to `datetime` in the DOM, so match case-insensitively.
    expect(html).toMatch(/datetime="2026-06-01T00:00:00\.000Z"/i);
    expect(html).not.toMatch(/datetime="2026-12-01T00:00:00\.000Z"/i);
  });

  it("stamps the activity key under every other sort", () => {
    const html = renderToStaticMarkup(
      <ItemRow item={ITEM} variant="shelf" sort="newest" />,
    );
    expect(html).toMatch(/datetime="2026-12-01T00:00:00\.000Z"/i);
    expect(html).not.toMatch(/datetime="2026-06-01T00:00:00\.000Z"/i);
  });
});