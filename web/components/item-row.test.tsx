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
  sourceDate: null,
  sourceMtime: null,
  honorSourceDate: false,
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

describe("ItemRow Originally line", () => {
  const HONORED: Item = {
    ...ITEM,
    // Noon UTC so the rendered local date is Jan 3 in every US timezone; the
    // midnight instant would render as Jan 2 under EST.
    sourceDate: "2026-01-03T12:00:00.000Z",
    sourceMtime: "2026-01-03T12:00:00.000Z",
    honorSourceDate: true,
  };

  it("renders the recorded source date when it differs from the activity key by more than a day", () => {
    const html = renderToStaticMarkup(
      <ItemRow item={HONORED} variant="index" sort="newest" />,
    );
    expect(html).toContain("Originally");
    // en renders month-then-day; accept either order so the assertion pins
    // the instant, not the locale's layout.
    expect(html).toMatch(/Jan 3,? 2026/);
  });

  it("omits the line when the source date is within a day of the activity key", () => {
    const html = renderToStaticMarkup(
      <ItemRow
        item={{ ...HONORED, sourceDate: "2026-11-30T12:00:00.000Z" }}
        variant="index"
        sort="newest"
      />,
    );
    expect(html).not.toContain("Originally");
  });

  it("omits the line when no source date is recorded", () => {
    const html = renderToStaticMarkup(
      <ItemRow item={ITEM} variant="index" sort="newest" />,
    );
    expect(html).not.toContain("Originally");
  });
});