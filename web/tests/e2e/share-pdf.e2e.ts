import { expect, test, type BrowserContext } from "@playwright/test";
import {
  appBaseUrl,
  contentFetch,
  contentOriginUrl,
  readShareState,
  seedPortal,
  shareCookieName,
  type PortalSeed,
} from "./fixtures/seed";

let seed: PortalSeed;

test.beforeEach(async () => {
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

test("share GET and HEAD previews never spend a single-use link", async ({ page, request }) => {
  const token = seed.staticItem.shareToken;
  const response = await page.goto(`/a/${token}`);
  expect(response?.status()).toBe(200);
  expect(response!.headers()["set-cookie"]).toBeUndefined();
  await expect(page.getByRole("button", { name: "Open briefing" })).toBeVisible();
  await expect(
    page.getByRole("heading", { name: seed.staticItem.title }),
  ).toBeVisible();

  const afterGet = await readShareState(seed, seed.staticItem.shareId);
  expect(afterGet.usedAt).toBeNull();
  expect(afterGet.openedAt).toBeNull();
  expect(afterGet.accessCount).toBe(0);
  expect(afterGet.tokenCount).toBe(0);
  expect(afterGet.openLogCount).toBe(0);

  const head = await request.head(`/a/${token}`);
  expect(head.status()).toBe(200);
  expect(head.headers()["set-cookie"]).toBeUndefined();

  const preview = await request.get(`/a/${token}`);
  expect(preview.status()).toBe(200);
  expect(preview.headers()["set-cookie"]).toBeUndefined();

  const afterHead = await readShareState(seed, seed.staticItem.shareId);
  expect(afterHead).toEqual(afterGet);
});

test("POST open spends once and a reload reuses the content cookie", async ({ page, request }) => {
  const token = seed.staticItem.shareToken;
  await page.goto(`/a/${token}`);
  await page.getByRole("button", { name: "Open briefing" }).click();
  await expect(page).toHaveURL(`/a/${token}`);

  const iframe = page.locator(".reader-frame iframe");
  await expect(iframe).toBeVisible();
  expect(new URL((await iframe.getAttribute("src"))!).origin).toBe(
    new URL(contentOriginUrl()).origin,
  );

  const opened = await readShareState(seed, seed.staticItem.shareId);
  expect(opened.usedAt).not.toBeNull();
  expect(opened.openedAt).not.toBeNull();
  expect(opened.accessCount).toBe(1);
  expect(opened.tokenCount).toBe(1);
  expect(opened.openLogCount).toBe(1);

  const cookies = await page.context().cookies(appBaseUrl());
  const contentCookie = cookies.find((cookie) => cookie.name === shareCookieName(token));
  expect(contentCookie, "the open must store a content-token cookie").toBeTruthy();
  expect(contentCookie!.httpOnly).toBe(true);
  expect(contentCookie!.sameSite).toBe("Lax");
  expect(contentCookie!.domain.startsWith(".")).toBe(false);
  expect(contentCookie!.domain).toBe(new URL(appBaseUrl()).hostname);

  await page.reload();
  await expect(page.locator(".reader-frame iframe")).toBeVisible();
  const reloaded = await readShareState(seed, seed.staticItem.shareId);
  expect(reloaded.usedAt).toBe(opened.usedAt);
  expect(reloaded.openedAt).toBe(opened.openedAt);
  expect(reloaded.accessCount).toBe(1);
  expect(reloaded.tokenCount).toBe(1);

  // A second open of the spent single-use link cannot mint another token.
  const second = await request.post(`/api/share/${encodeURIComponent(token)}/open`, {
    maxRedirects: 0,
  });
  expect(second.status()).toBe(303);
  expect(second.headers()["location"]).toContain("open=unavailable");
  expect(second.headers()["set-cookie"]).toBeUndefined();

  const afterSecond = await readShareState(seed, seed.staticItem.shareId);
  expect(afterSecond.accessCount).toBe(1);
  expect(afterSecond.tokenCount).toBe(1);
  expect(afterSecond.usedAt).toBe(opened.usedAt);
});

test("a spent link opened in a fresh browser withholds metadata", async ({
  browser,
  request,
}) => {
  const token = seed.staticItem.shareToken;
  const spend = await request.post(`/api/share/${encodeURIComponent(token)}/open`, {
    maxRedirects: 0,
  });
  expect(spend.status()).toBe(303);
  expect(spend.headers()["set-cookie"]).toBeTruthy();

  const fresh = await browser.newContext({ baseURL: appBaseUrl() });
  try {
    const freshPage = await fresh.newPage();
    await freshPage.goto(`/a/${token}`);
    await expect(
      freshPage.getByRole("heading", { name: "This link is not available" }),
    ).toBeVisible();
    await expect(freshPage.getByRole("button", { name: "Open briefing" })).toHaveCount(0);
    await expect(freshPage.getByText(seed.staticItem.title)).toHaveCount(0);
  } finally {
    await fresh.close();
  }

  const state = await readShareState(seed, seed.staticItem.shareId);
  expect(state.accessCount).toBe(1);
  expect(state.tokenCount).toBe(1);
});

test("a forged refresh cookie is refused; the issued cookie refreshes without a spend", async ({
  page,
  playwright,
}) => {
  const token = seed.staticItem.shareToken;
  const name = shareCookieName(token);
  await page.goto(`/a/${token}`);
  await page.getByRole("button", { name: "Open briefing" }).click();
  await expect(page.locator(".reader-frame iframe")).toBeVisible();

  const issued = (await page.context().cookies(appBaseUrl())).find(
    (cookie) => cookie.name === name,
  );
  expect(issued, "a successful open must issue the content cookie").toBeTruthy();
  expect(issued!.value.startsWith("v1.")).toBe(true);

  const expiry = Math.floor(Date.now() / 1000) + 600;
  // Separate request contexts keep cookie jars from mixing the issued and
  // forged values in one Cookie header.
  const forgedApi = await playwright.request.newContext({ baseURL: appBaseUrl() });
  try {
    // A live token for another purpose (the static item) is not proof for
    // this share. Shape-valid but unissued values must fail the same way.
    const forged = await forgedApi.post(`/api/share/${encodeURIComponent(token)}/refresh`, {
      headers: { cookie: `${name}=v1.${expiry}.${seed.staticContentToken}` },
    });
    expect(forged.status()).toBe(404);
    expect((await forged.json()).error.code).toBe("not_found");
  } finally {
    await forgedApi.dispose();
  }

  const afterForgery = await readShareState(seed, seed.staticItem.shareId);
  expect(afterForgery.tokenCount).toBe(1);
  expect(afterForgery.usedAt).not.toBeNull();

  const validApi = await playwright.request.newContext({ baseURL: appBaseUrl() });
  try {
    const refreshed = await validApi.post(`/api/share/${encodeURIComponent(token)}/refresh`, {
      headers: { cookie: `${name}=${issued!.value}` },
    });
    expect(refreshed.status()).toBe(200);
    expect((await refreshed.json()).ok).toBe(true);
    expect(refreshed.headers()["set-cookie"]).toContain(`${name}=v1.`);
    expect(refreshed.headers()["set-cookie"]).not.toContain(issued!.value);
  } finally {
    await validApi.dispose();
  }

  const afterRefresh = await readShareState(seed, seed.staticItem.shareId);
  expect(afterRefresh.accessCount).toBe(1);
  expect(afterRefresh.usedAt).toBe(afterForgery.usedAt);
  expect(afterRefresh.tokenCount).toBe(2);
});

test("PDF fixture renders a canvas page from the app's PDF route", async ({ page }) => {
  test.slow();
  await signIn(page.context());
  const pdfResponse = page.waitForResponse(
    (response) => response.url().includes("/api/pdf/"),
    { timeout: 90_000 },
  );
  await page.goto(`/b/${seed.pdfItem.slug}`);

  const bytes = await pdfResponse;
  // pdf.js may open with a whole-document GET or a range request; the local
  // storage driver answers both.
  expect([200, 206]).toContain(bytes.status());
  expect(bytes.headers()["content-type"]).toContain("application/pdf");
  expect(bytes.headers()["set-cookie"]).toBeUndefined();

  const canvas = page.locator(".pdf-reader canvas.pdf-page").first();
  await expect(canvas).toBeVisible({ timeout: 90_000 });
  await expect(page.locator(".pdf-reader canvas.pdf-page")).toHaveCount(1);
  await expect(canvas).toHaveAttribute("aria-label", /PDF fixture, page 1 of 1/);

  const size = await canvas.evaluate((node) => ({
    width: (node as HTMLCanvasElement).width,
    height: (node as HTMLCanvasElement).height,
  }));
  expect(size.width).toBeGreaterThan(0);
  expect(size.height).toBeGreaterThan(0);
  await expect(page.locator(".pdf-reader__bar [role='status']")).toHaveText("PDF");
});

test("invalid PDF tokens and non-PDF paths are the uniform 404", async ({ request }) => {
  const invalid = "A".repeat(43);
  const missing = await request.get(`/api/pdf/${invalid}/report.pdf`);
  expect(missing.status()).toBe(404);
  expect(await missing.text()).toBe("Not Found\n");
  expect(missing.headers()["content-type"]).toContain("text/plain");
  expect(missing.headers()["set-cookie"]).toBeUndefined();

  const head = await request.head(`/api/pdf/${invalid}/report.pdf`);
  expect(head.status()).toBe(404);

  // A live token cannot turn a non-PDF manifest entry into a PDF response.
  const notPdf = await request.get(
    `/api/pdf/${encodeURIComponent(seed.staticContentToken)}/index.html`,
  );
  expect(notPdf.status()).toBe(404);
  expect(await notPdf.text()).toBe("Not Found\n");

  // The same bytes as the content origin's uniform miss.
  const contentMiss = await contentFetch(`/c/${invalid}/index.html`);
  expect(contentMiss.status).toBe(404);
  expect(contentMiss.body).toBe("Not Found\n");
});
