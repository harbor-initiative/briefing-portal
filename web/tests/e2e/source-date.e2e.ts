/**
 * Per-item source-date switch (migration 0020, briefing-portal#20) browser
 * evidence.
 *
 * Three surfaces must render the kept source date: the Library index row, the
 * reader details list, and the item-page owner control. Every assertion here
 * is a rendered read-back or a database row, never a source string. The
 * owner control test also proves the owner action end to end: the checkbox
 * flips the stored switch, the recorded source date clears, and the activity
 * key never moves.
 */
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { appBaseUrl, seedPortal, type PortalSeed } from "./fixtures/seed";

// The owner surface is a singleton: users_single_owner_idx allows exactly one
// owner per instance, and every test here seeds its own fixture user and
// promotes it. Concurrent owner-surface runs (parallel tests or extra browser
// projects against one shared scratch database) would demote each other
// mid-assertion, so this file runs serially and on chromium only.
test.describe.configure({ mode: "serial" });

let seed: PortalSeed;

test.beforeEach(async ({}, testInfo) => {
  test.skip(
    testInfo.project.name !== "chromium",
    "owner-surface e2e runs on chromium; the single-owner index makes concurrent runs unsound",
  );
  seed = await seedPortal();
});

test.afterEach(async () => {
  await seed?.cleanup();
});

async function signIn(context: BrowserContext): Promise<void> {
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

/**
 * The seeded fixture user is a reader. The Manage section and the source-date
 * control are owner surfaces, so this run's fixture user is flipped to owner
 * in the scratch database before the owner assertions run.
 */
async function makeFixtureUserOwner(): Promise<void> {
  // One statement: demote any current owner and promote this run's fixture
  // user atomically. users_single_owner_idx allows one owner per instance.
  await seed.query(
    "update public.users set is_owner = (id = $1::uuid) where is_owner or id = $1::uuid",
    [seed.userId],
  );
}

/** An old source write time plus the switch, written the way the ingester does. */
const OLD_SOURCE = "2026-01-15T12:00:00Z";
const ORIGINALLY_RE = /Jan 15,? 2026/;

async function honorStaticItem(): Promise<void> {
  await seed.query(
    `update public.items
        set source_mtime = $2::timestamptz, honor_source_date = true
      where slug = $1`,
    [seed.staticItem.slug, OLD_SOURCE],
  );
}

async function openDetailsSheet(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Reader menu" }).click();
  await page.getByRole("menuitem", { name: "Details" }).click();
}

type SourceDateRow = {
  activity_at: Date;
  honor_source_date: boolean;
  source_date: Date | null;
};

async function readSourceDateRow(slug: string): Promise<SourceDateRow> {
  const rows = await seed.query<SourceDateRow>(
    "select activity_at, honor_source_date, source_date from public.items where slug = $1",
    [slug],
  );
  return rows[0]!;
}

test("the index, the reader, and the item page each render the kept source date", async ({
  page,
  context,
}) => {
  await makeFixtureUserOwner();
  await honorStaticItem();
  await signIn(context);

  // Surface 1 — the Library index row carries the secondary "Originally"
  // line beside its activity stamp. The List view renders a table row.
  await page.goto("/");
  const row = page.locator("tr", { hasText: "Static HTML fixture" }).first();
  await expect(row).toBeVisible();
  await expect(row).toContainText("Originally");
  await expect(row).toContainText(ORIGINALLY_RE);

  // Surface 2 — the reader details list shows the same recorded date.
  await page.goto(`/b/${seed.staticItem.slug}`);
  await openDetailsSheet(page);
  await expect(page.getByText("Originally", { exact: true })).toBeVisible();
  await expect(
    page.locator("dd").filter({ hasText: ORIGINALLY_RE }),
  ).toBeVisible();

  // Surface 3 — the item-page owner control shows the value it acts on.
  await expect(
    page.getByRole("checkbox", { name: "Use the original file date" }),
  ).toBeChecked();
  await expect(page.getByText(/Source write time: Jan 15,? 2026/)).toBeVisible();
});

test("the owner control flips the switch, clears the recorded date, and keeps the key", async ({
  page,
  context,
}) => {
  await makeFixtureUserOwner();
  await honorStaticItem();
  await signIn(context);

  const before = await readSourceDateRow(seed.staticItem.slug);
  expect(before.honor_source_date).toBe(true);
  expect(before.source_date).not.toBeNull();
  expect(before.source_date!.toISOString()).toBe(
    new Date(OLD_SOURCE).toISOString(),
  );

  await page.goto(`/b/${seed.staticItem.slug}`);
  await openDetailsSheet(page);
  const checkbox = page.getByRole("checkbox", { name: "Use the original file date" });
  await expect(checkbox).toBeChecked();

  await checkbox.uncheck();
  await page.getByRole("button", { name: "Save" }).click();
  await expect(
    page.getByText("The item now starts at its arrival date; the recorded source date was cleared."),
  ).toBeVisible();

  // Rendered read-back: the recorded date is gone from the details list and
  // the control sits unchecked.
  await expect(page.getByText("Originally", { exact: true })).toHaveCount(0);
  await expect(checkbox).not.toBeChecked();

  // Database read-back: the switch is off, the recorded date is cleared, and
  // turning the switch off never moved the activity key.
  const after = await readSourceDateRow(seed.staticItem.slug);
  expect(after.honor_source_date).toBe(false);
  expect(after.source_date).toBeNull();
  expect(after.activity_at.toISOString()).toBe(before.activity_at.toISOString());
});

test("the owner control is disabled and explains why without a source time", async ({
  page,
  context,
}) => {
  await makeFixtureUserOwner();
  await signIn(context);

  // The interactive fixture was seeded without a source file time.
  const row = await readSourceDateRow(seed.interactiveItem.slug);
  expect(row.honor_source_date).toBe(false);

  await page.goto(`/b/${seed.interactiveItem.slug}`);
  await openDetailsSheet(page);
  const checkbox = page.getByRole("checkbox", { name: "Use the original file date" });
  await expect(checkbox).toBeDisabled();
  await expect(
    page.getByText("This item has no source file time, so there is no original date to use."),
  ).toBeVisible();
});
