/**
 * Mobile, keyboard and accessibility evidence for the five primary routes.
 *
 * Routes (run-specific query parameters isolate each Playwright project):
 *   Library   /?category=mobile-<runId>   — 33 published seeded items
 *   Search    /search?q=mobfix<runId>     — 33 matching seeded items
 *   Reader    /b/<static fixture slug>
 *   Workbench /workbench
 *   You       /you
 *
 * Viewports: 390x844, 768x1024, 1280x800.
 *
 * Every assertion is a rendered measurement or a database row, never a source
 * string. The run-specific category and search token keep concurrent projects
 * from seeing each other's fixtures.
 */
import { randomUUID } from "node:crypto";
import { AxeBuilder } from "@axe-core/playwright";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { appBaseUrl } from "./fixtures/seed";
import { MOBILE_VIEWPORTS, seedMobile, type MobileSeed } from "./fixtures/mobile-seed";

test.describe.configure({ mode: "serial" });

/** WCAG 2.1 A/AA is the contract; best-practice rules are not asserted here. */
const AXE_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];

/**
 * Primary interactive targets: the app header and navigation chrome, design
 * system buttons, and form controls. Page-local headers inside `main` are
 * content, not chrome, so they are not measured here. Checkbox/radio/range
 * inputs are not in this list because their hit target is the wrapping label
 * or track, not the 20px control glyph.
 */
const PRIMARY_TARGETS = [
  "header a",
  "header button",
  "nav a",
  "[data-bp-button]",
  "input:not([type='hidden']):not([type='checkbox']):not([type='radio']):not([type='range'])",
  "select",
] as const;

type RouteEvidence = {
  name: string;
  path: string;
  heading: string;
};

const ROUTE_NAMES = ["Library", "Search", "Reader", "Workbench", "You"] as const;

function routes(seed: MobileSeed): RouteEvidence[] {
  return [
    {
      name: "Library",
      path: `/?category=${encodeURIComponent(seed.category)}`,
      heading: "Library",
    },
    {
      name: "Search",
      path: `/search?q=${encodeURIComponent(seed.searchQuery)}`,
      heading: "Search",
    },
    { name: "Reader", path: `/b/${seed.reader.slug}`, heading: seed.reader.title },
    { name: "Workbench", path: "/workbench", heading: "Workbench" },
    { name: "You", path: "/you", heading: "You" },
  ];
}

function routeFor(seed: MobileSeed, name: (typeof ROUTE_NAMES)[number]): RouteEvidence {
  const match = routes(seed).find((route) => route.name === name);
  if (!match) throw new Error(`missing route evidence for ${name}`);
  return match;
}

async function signIn(context: BrowserContext, seed: MobileSeed): Promise<void> {
  await context.addCookies([
    {
      name: seed.sessionCookieName,
      value: seed.sessionToken,
      url: appBaseUrl(),
      httpOnly: true,
      sameSite: "Lax",
      secure: appBaseUrl().startsWith("https:"),
    },
  ]);
}

async function expectHeading(page: Page, heading: string): Promise<void> {
  await expect(page.locator("h1").first()).toContainText(heading);
}

/** The document must not scroll sideways and must not hide overflow. */
async function expectNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const measure = await page.evaluate(() => {
    const root = document.documentElement;
    window.scrollTo(9999, 0);
    const scrollX = window.scrollX;
    window.scrollTo(0, 0);
    return {
      clientWidth: root.clientWidth,
      scrollWidth: root.scrollWidth,
      scrollX,
    };
  });

  expect(measure.scrollWidth, `${label}: document scrollWidth`).toBeLessThanOrEqual(
    measure.clientWidth,
  );
  expect(measure.scrollX, `${label}: window.scrollX after scrolling right`).toBe(0);
}

async function expectPrimaryTargets(page: Page, label: string): Promise<void> {
  const measured = await page.evaluate((selectors) => {
    const seen = new Set<Element>();
    const results: Array<{
      selector: string;
      label: string;
      width: number;
      height: number;
    }> = [];

    for (const selector of selectors) {
      for (const element of Array.from(document.querySelectorAll(selector))) {
        if (seen.has(element)) continue;
        seen.add(element);
        // A <header> inside <main> belongs to the page content, not to the
        // app chrome whose controls carry the 44px contract.
        const header = element.closest("header");
        if (header && header.closest("main")) continue;
        const rect = element.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        if (getComputedStyle(element).visibility === "hidden") continue;
        results.push({
          selector,
          label: (element.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 48),
          width: rect.width,
          height: rect.height,
        });
      }
    }
    return results;
  }, PRIMARY_TARGETS);

  expect(measured.length, `${label}: primary targets found`).toBeGreaterThan(0);
  for (const target of measured) {
    const name = `${label}: ${target.selector} "${target.label}"`;
    expect(target.width, `${name} width`).toBeGreaterThanOrEqual(44);
    expect(target.height, `${name} height`).toBeGreaterThanOrEqual(44);
  }
}

async function expectNoAxeViolations(
  page: Page,
  label: string,
  exclude?: string,
): Promise<void> {
  let builder = new AxeBuilder({ page }).withTags(AXE_TAGS).exclude("nextjs-portal");
  if (exclude) builder = builder.exclude(exclude);
  const results = await builder.analyze();

  // Evidence that axe actually inspected the rendered page.
  expect(results.testEngine.name).toBe("axe-core");
  expect(results.passes.length).toBeGreaterThan(0);

  // The tag filter is the policy: every WCAG 2.1 A/AA violation fails the
  // test, regardless of the impact rating axe assigned.
  const detail = results.violations
    .map((violation) => `${violation.id} (${violation.impact}): ${violation.help}`)
    .join("\n");
  expect(results.violations, `${label}: axe violations\n${detail}`).toEqual([]);
}

for (const viewport of MOBILE_VIEWPORTS) {
  test.describe(`${viewport.name} ${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height } });

    let seed: MobileSeed;

    test.beforeAll(async () => {
      seed = await seedMobile();
    });

    test.afterAll(async () => {
      await seed?.cleanup();
    });

    test.beforeEach(async ({ context }) => {
      await signIn(context, seed);
    });

    for (const routeName of ROUTE_NAMES) {
      test(`${routeName} fits the viewport, exposes 44px targets and has no WCAG axe violations`, async ({
        page,
      }) => {
        const route = routeFor(seed, routeName);
        const response = await page.goto(route.path);
        expect(response?.status(), `${routeName}: response status`).toBe(200);
        await expectHeading(page, route.heading);

        if (routeName === "Library") {
          await expect(
            page.getByText(
              `${seed.libraryItemCount} items match these filters`,
              { exact: true },
            ),
            "Library: seeded item count",
          ).toBeVisible();
        }
        if (routeName === "Search") {
          await expect(
            page
              .getByRole("status")
              .filter({ hasText: `${seed.libraryItemCount} matches on this page` }),
            "Search: seeded match count",
          ).toBeVisible();
        }

        const label = `${viewport.name} ${routeName}`;
        await expectNoHorizontalOverflow(page, label);
        await expectPrimaryTargets(page, label);
        await expectNoAxeViolations(
          page,
          label,
          routeName === "Reader" ? ".reader-frame" : undefined,
        );
      });
    }

    test("reduced motion keeps all five routes within the viewport", async ({ page }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.goto(`/?category=${encodeURIComponent(seed.category)}`);
      expect(
        await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches),
        "reduced motion: media query active",
      ).toBe(true);

      for (const route of routes(seed)) {
        await page.goto(route.path);
        await expectHeading(page, route.heading);
        await expectNoHorizontalOverflow(page, `reduced motion ${viewport.name} ${route.name}`);
        await expectPrimaryTargets(page, `reduced motion ${viewport.name} ${route.name}`);
      }

      await page.goto(`/?category=${encodeURIComponent(seed.category)}`);
      await expectPrimaryTargets(page, `reduced motion ${viewport.name} Library`);
    });

    if (viewport.name === "phone") {
      test("first Library item title is inside the first 844px viewport", async ({ page }) => {
        await page.goto(`/?category=${encodeURIComponent(seed.category)}`);
        await expectHeading(page, "Library");
        expect(await page.evaluate(() => window.scrollY), "Library: scroll position").toBe(0);

        const table = page.getByRole("table", { name: /Library index/ });
        const rows = table.locator("tbody tr");
        await expect(rows.first(), "Library: first seeded item row").toBeVisible({
          timeout: 15_000,
        });
        expect(
          await rows.count(),
          "Library: rendered seeded item rows",
        ).toBeGreaterThanOrEqual(30);

        const firstLink = rows.first().getByRole("link");
        await expect(firstLink, "Library: first item links to the seeded reader").toHaveAttribute(
          "href",
          `/b/${seed.reader.slug}`,
        );
        await expect(firstLink, "Library: first item title").toHaveText(seed.reader.title);

        const box = await firstLink.boundingBox();
        expect(box, "Library: first item title has a layout box").not.toBeNull();
        expect(box!.y, "Library: first item title top").toBeGreaterThanOrEqual(0);
        expect(
          box!.y + box!.height,
          "Library: first item title bottom inside 844px",
        ).toBeLessThanOrEqual(844);
      });

      test("Library offers Date added and shows a time on every row", async ({ page }) => {
        await page.goto(`/?category=${encodeURIComponent(seed.category)}`);
        await expectHeading(page, "Library");

        const summary = page.locator("summary", { hasText: "Sort:" });
        await expect(summary, "Library: default sort label").toContainText("Latest activity");
        // The option is in the rendered Sort menu. The menu is a closed
        // <details>; assert the link exists without toggling the disclosure.
        await expect(
          page.locator('a[href*="sort=added"]'),
          "Library: Date added option",
        ).toHaveCount(1);

        await page.goto(`/?category=${encodeURIComponent(seed.category)}&sort=added`);
        await expect(page, "Library: Date added in the URL").toHaveURL(/sort=added/);
        await expect(summary, "Library: selected sort label").toContainText("Date added");
        await expect(
          page.locator("thead th").nth(1),
          "Library: Added column header",
        ).toHaveText("Added");

        const times = page.getByRole("table", { name: /Library index/ }).locator("tbody tr time");
        await expect(times.first(), "Library: first row time").toBeVisible({ timeout: 15_000 });
        expect(await times.count(), "Library: rendered row times").toBeGreaterThan(0);
        await expect(times.first()).toHaveAttribute("datetime", /^\d{4}-\d{2}-\d{2}T/);
        expect((await times.first().textContent())?.trim(), "Library: visible row time").toBeTruthy();
      });

      test("keyboard path Library -> Reader -> Note saves a note", async ({ page, browserName }) => {
        test.skip(
          browserName === "webkit",
          "Safari/WebKit does not include links in the default Tab order; enable Press Tab to highlight each item to exercise this path.",
        );
        await page.goto(`/?category=${encodeURIComponent(seed.category)}`);
        await expectHeading(page, "Library");
        await expect(
          page.getByRole("table", { name: /Library index/ }).locator("tbody tr").first(),
        ).toBeVisible({ timeout: 15_000 });

        let reachedReader = false;
        for (let step = 0; step < 80 && !reachedReader; step += 1) {
          await page.keyboard.press("Tab");
          const active = await page.evaluate(() => {
            const element = document.activeElement as HTMLElement | null;
            if (!element) return null;
            return {
              tag: element.tagName,
              href: element.getAttribute("href"),
              text: (element.textContent ?? "").trim(),
            };
          });
          reachedReader = Boolean(
            active &&
              active.tag === "A" &&
              active.href === `/b/${seed.reader.slug}` &&
              active.text.includes(seed.reader.title),
          );
        }
        expect(
          reachedReader,
          "keyboard: the seeded reader is reachable with Tab from Library",
        ).toBe(true);

        await page.keyboard.press("Enter");
        await expect(page).toHaveURL(new RegExp(`/b/${seed.reader.slug}$`));
        await expectHeading(page, seed.reader.title);

        let openedNotes = false;
        for (let step = 0; step < 40 && !openedNotes; step += 1) {
          await page.keyboard.press("Tab");
          openedNotes = await page.evaluate(() => {
            const element = document.activeElement as HTMLElement | null;
            return (
              element?.tagName === "BUTTON" &&
              (element.getAttribute("aria-label") ?? "").startsWith("Notes and highlights")
            );
          });
        }
        expect(
          openedNotes,
          "keyboard: the Notes and highlights button is reachable with Tab from the Reader",
        ).toBe(true);

        await page.keyboard.press("Enter");
        const sheet = page.getByRole("dialog", { name: "Notes & highlights" });
        await expect(sheet).toBeVisible();

        let reachedNote = false;
        for (let step = 0; step < 40 && !reachedNote; step += 1) {
          await page.keyboard.press("Tab");
          reachedNote = await page.evaluate(
            () => document.activeElement?.id === "note-body",
          );
        }
        expect(
          reachedNote,
          "keyboard: the note textarea is reachable with Tab inside the Notes sheet",
        ).toBe(true);

        const noteBody = `Keyboard note ${seed.runId} ${randomUUID().slice(0, 8)}`;
        // The sheet can finish its opening transition after the focus probe;
        // keep the keyboard path but pin focus before typing.
        await page.locator("#note-body").focus();
        await page.keyboard.type(noteBody);
        await expect(page.locator("#note-body")).toHaveValue(noteBody);

        await page.keyboard.press("Tab");
        await expect(page.getByRole("button", { name: "Save note" })).toBeFocused();
        await page.keyboard.press("Enter");

        await expect
          .poll(
            async () => {
              const rows = await seed.queryMember<{ body: string }>(
                "select body from public.notes where user_id = $1::uuid and item_id = $2::uuid",
                [seed.userId, seed.reader.id],
              );
              return rows.map((row) => row.body);
            },
            { timeout: 20_000, message: "keyboard: the note is persisted" },
          )
          .toContain(noteBody);

        await expect(
          sheet.getByText(noteBody, { exact: true }),
          "keyboard: the note appears in the open sheet",
        ).toBeVisible();

        await page.reload();
        await expectHeading(page, seed.reader.title);

        await page.getByRole("button", { name: /^Notes and highlights/ }).click();
        await expect(
          page
            .getByRole("dialog", { name: "Notes & highlights" })
            .getByText(noteBody, { exact: true }),
          "keyboard: the saved note is visible after reload",
        ).toBeVisible();
      });

      test("offline banner and service-worker fallback appear when offline", async ({
        page,
        context,
        browserName,
      }) => {
        test.skip(
          browserName !== "chromium",
          "Playwright can only inspect service-worker navigation in Chromium; the banner and fallback are verified there",
        );

        await page.goto(`/?category=${encodeURIComponent(seed.category)}`);
        await expectHeading(page, "Library");

        await page.waitForFunction(
          async () => {
            if (!("serviceWorker" in navigator)) return false;
            const registration = await navigator.serviceWorker.ready;
            return Boolean(registration.active && navigator.serviceWorker.controller);
          },
          null,
          { timeout: 30_000 },
        );

        await context.setOffline(true);
        await expect(page.getByText("You are offline.", { exact: false })).toBeVisible();

        // A navigation while offline is answered by the service worker notice.
        await page.reload();
        await expect(page.getByRole("heading", { name: "You are offline" })).toBeVisible();
      });

      test("opt-in reader cache restores a recent page without exposing other pages", async ({
        page,
        context,
        browserName,
      }) => {
        test.skip(
          browserName !== "chromium",
          "Playwright can inspect the service-worker cache in Chromium only",
        );

        await page.goto("/you");
        await expectHeading(page, "You");
        await page.getByLabel("Keep recent reader pages on this device").check();
        await page.goto(`/b/${seed.reader.slug}`);
        await expectHeading(page, seed.reader.title);
        await page.waitForFunction(
          async ({ origin, pathname }) => {
            const registration = await navigator.serviceWorker.ready;
            if (!registration.active || !navigator.serviceWorker.controller) return false;
            const cache = await caches.open("brief-recent-v1");
            return Boolean(await cache.match(new Request(`${origin}${pathname}`)));
          },
          { origin: new URL(page.url()).origin, pathname: `/b/${seed.reader.slug}` },
          { timeout: 30_000 },
        );

        await context.setOffline(true);
        await page.reload();
        await expectHeading(page, seed.reader.title);
        await expect(page.getByRole("heading", { name: "You are offline" })).toHaveCount(0);

        await context.setOffline(false);
      });

      test("Date added persists as a stored preference and survives a reload", async ({
        page,
      }) => {
        // Issue #16 asks for the Date added selection to be stored, not carried
        // in the URL. Write it through the preferences form, read the stored row
        // back, then reload and check that a plain Library visit opens on it.
        await page.goto("/you");
        await expectHeading(page, "You");

        const sortSelect = page.locator("#preference-sort");
        await expect(
          page.locator("#preference-sort option[value='added']"),
          "You: Date added option in the preferences select",
        ).toHaveCount(1);
        await expect(sortSelect, "You: stored sort before the write").toHaveValue("newest");

        await sortSelect.selectOption("added");
        await page.getByRole("button", { name: "Save preferences" }).click();
        await expect(page.getByText("Preferences saved.", { exact: true })).toBeVisible({
          timeout: 20_000,
        });

        // The database is the source of truth, so read the stored row back.
        await expect
          .poll(
            async () => {
              const rows = await seed.queryMember<{ index_sort: string }>(
                "select index_sort from public.user_preferences where user_id = $1::uuid",
                [seed.userId],
              );
              return rows.map((row) => row.index_sort);
            },
            { timeout: 20_000, message: "preferences: the sort is stored" },
          )
          .toEqual(["added"]);

        await page.reload();
        await expect(sortSelect, "You: the selection survives a reload").toHaveValue("added");

        await page.goto("/");
        expect(
          new URL(page.url()).searchParams.get("sort"),
          "Library: no sort parameter in the URL",
        ).toBeNull();
        await expectHeading(page, "Library");
        await expect(
          page.locator("summary", { hasText: "Sort:" }),
          "Library: the stored sort is the default",
        ).toContainText("Date added");
        await expect(
          page.locator("thead th").nth(1),
          "Library: Added column header from the stored preference",
        ).toHaveText("Added");
      });
    }
  });
}
