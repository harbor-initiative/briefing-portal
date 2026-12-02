import {
  expect,
  test,
  type BrowserContext,
  type Frame,
  type Locator,
  type Page,
} from "@playwright/test";
import {
  appBaseUrl,
  contentFetch,
  contentOriginUrl,
  seedPortal,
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

async function loadOriginal(
  page: Page,
  slug: string,
  mode: "original" | "reader" = "original",
): Promise<{ iframe: Locator; frame: Frame }> {
  await signIn(page.context());
  await page.goto(`/b/${slug}?mode=${mode}`);
  const iframe = page.locator(".reader-frame iframe");
  await expect(iframe).toBeVisible();
  await iframe.scrollIntoViewIfNeeded();
  const handle = await iframe.elementHandle();
  const frame = await handle?.contentFrame();
  expect(frame, "the original document frame must attach").not.toBeNull();
  await frame!.waitForSelector("body");
  // Inline scripts run during parsing; wait for load so the marker checks see
  // the final document instead of racing the parser.
  await frame!.waitForLoadState("load");
  return { iframe, frame: frame! };
}

test("content host answers every app path with the uniform 404 and no cookie", async ({
  page,
  context,
}) => {
  await signIn(context);
  const origin = contentOriginUrl();
  const seen: Array<{ url: string; cookie: string | undefined }> = [];
  page.on("request", (request) => {
    if (request.url().startsWith(origin)) {
      seen.push({ url: request.url(), cookie: request.headers()["cookie"] });
    }
  });

  const shareOpenPath = `/api/share/${encodeURIComponent(seed.staticItem.shareToken)}/open`;
  for (const appPath of ["/", "/login", "/api/healthz", "/api/v1/briefings", shareOpenPath]) {
    const response = await page.goto(`${origin}${appPath}`);
    expect(response?.status()).toBe(404);
    expect(await response!.text()).toBe("Not Found\n");
    expect(response!.headers()["set-cookie"]).toBeUndefined();
  }

  // The content host must not open a share or mint its cookie either.
  const contentOpen = await contentFetch(shareOpenPath, { method: "POST" });
  expect(contentOpen.status).toBe(404);
  expect(contentOpen.headers["set-cookie"]).toBeUndefined();

  // A live token is still served by the content host, without any cookie.
  const live = await contentFetch(
    `/c/${encodeURIComponent(seed.staticContentToken)}/index.html`,
  );
  expect(live.status).toBe(200);
  expect(live.headers["set-cookie"]).toBeUndefined();
  expect(live.headers["content-security-policy"]).toContain("sandbox");
  expect(live.headers["content-security-policy"]).not.toContain("allow-scripts");

  expect(await context.cookies(origin)).toEqual([]);
  expect(seen.length).toBeGreaterThan(0);
  for (const request of seen) {
    expect(request.cookie, `cookie leaked to ${request.url}`).toBeUndefined();
  }
});

test("app host /c is the same uniform 404 even for a live token", async ({ page }) => {
  const livePath = `/c/${encodeURIComponent(seed.staticContentToken)}/index.html`;
  const appResponse = await page.goto(livePath);
  expect(appResponse?.status()).toBe(404);
  const appBody = await appResponse!.text();
  expect(appBody).toBe("Not Found\n");

  // The same token is alive on the content origin, so the app 404 is routing,
  // not an invalid capability.
  const contentResponse = await contentFetch(livePath);
  expect(contentResponse.status).toBe(200);

  const unknown = await page.goto("/c/not-a-token/index.html");
  expect(unknown?.status()).toBe(404);
  expect(await unknown!.text()).toBe(appBody);
  expect(unknown!.headers()["set-cookie"]).toBeUndefined();
});

test("static original loads from the content origin under a sandbox without scripts", async ({
  page,
}) => {
  const { iframe, frame } = await loadOriginal(page, seed.staticItem.slug);

  const sandbox = await iframe.getAttribute("sandbox");
  expect(sandbox).toBe("");
  expect(sandbox).not.toContain("allow-scripts");
  expect(new URL(frame.url()).origin).toBe(new URL(contentOriginUrl()).origin);
  await expect(frame.locator("#static-title")).toHaveText("Static fixture");

  const state = await frame.evaluate(() => ({
    scriptRan: document.documentElement.getAttribute("data-script-ran"),
    svgRan: document.documentElement.getAttribute("data-svg-ran"),
  }));
  expect(state.scriptRan).toBeNull();
  expect(state.svgRan).toBeNull();
});

test("author base, meta refresh and svg onload are neutralized in a static original", async ({
  page,
}) => {
  const { frame } = await loadOriginal(page, seed.staticItem.slug);
  const initialUrl = frame.url();

  const state = await frame.evaluate(() => ({
    baseUri: document.baseURI,
    refreshMeta: document.querySelectorAll('meta[http-equiv="refresh"]').length,
    bases: Array.from(document.querySelectorAll("base")).map((base) =>
      base.getAttribute("href"),
    ),
  }));

  const base = new URL(state.baseUri);
  const content = new URL(contentOriginUrl());
  expect(base.origin).toBe(content.origin);
  const documentPath = new URL(initialUrl).pathname;
  expect(base.pathname).toBe(
    documentPath.slice(0, documentPath.lastIndexOf("/") + 1),
  );
  expect(state.bases.length).toBeGreaterThan(0);
  expect(state.bases[0]).not.toContain("evil.example");
  expect(state.refreshMeta).toBe(0);

  // The relative image only resolves if the injected token base is in force.
  const image = frame.locator("#static-image");
  await expect
    .poll(() =>
      image.evaluate((node) => {
        const element = node as HTMLImageElement;
        return element.complete && element.naturalWidth > 0;
      }),
    )
    .toBe(true);

  // A meta refresh that survived would navigate this frame away.
  await page.waitForTimeout(750);
  expect(frame.url()).toBe(initialUrl);
});

test("interactive item runs only in an opaque allow-scripts sandbox", async ({ page }) => {
  const { iframe, frame } = await loadOriginal(page, seed.interactiveItem.slug);

  const sandbox = await iframe.getAttribute("sandbox");
  expect(sandbox).toContain("allow-scripts");
  expect(sandbox).not.toContain("allow-same-origin");
  await expect(frame.locator("#interactive-title")).toHaveText("Interactive fixture");

  const state = await frame.evaluate(() => {
    const data = document.documentElement.dataset;
    return {
      scriptRan: data.scriptRan,
      origin: data.origin,
      locationOrigin: location.origin,
      storage: data.storageAccess,
      parent: data.parentAccess,
      cookie: data.cookieAccess,
    };
  });

  expect(state.scriptRan).toBe("yes");
  // `window.origin` is opaque; `location.origin` still names the URL origin.
  expect(state.origin).toBe("null");
  expect(state.locationOrigin).toBe(new URL(contentOriginUrl()).origin);
  expect(state.parent).toBe("denied");
  expect(state.storage).toBe("denied");
  expect(["empty", "denied"]).toContain(state.cookie);
  expect(state.cookie).not.toContain(seed.sessionToken);
});

test("legacy static reader mode renders the sandboxed original and its image from the content origin", async ({
  page,
}) => {
  // Legacy HTML has no host-rendered reader view: ?mode=reader must still show
  // the authored document inside the sandboxed, scriptless original frame.
  const { iframe, frame } = await loadOriginal(page, seed.staticItem.slug, "reader");

  expect(await iframe.getAttribute("sandbox")).toBe("");
  expect(new URL(frame.url()).origin).toBe(new URL(contentOriginUrl()).origin);
  await expect(page.locator("article.reading")).toHaveCount(0);

  const image = frame.locator("#static-image");
  await expect(image).toBeVisible();
  const source = await image.evaluate((node) => (node as HTMLImageElement).src);
  expect(source).toBeTruthy();

  const imageUrl = new URL(source);
  expect(imageUrl.origin).toBe(new URL(contentOriginUrl()).origin);
  expect(imageUrl.pathname.startsWith("/c/")).toBe(true);

  await expect
    .poll(() =>
      image.evaluate((node) => {
        const element = node as HTMLImageElement;
        return element.complete && element.naturalWidth > 0;
      }),
    )
    .toBe(true);

  const response = await contentFetch(imageUrl.pathname);
  expect(response.status).toBe(200);
  expect(response.headers["content-type"]).toContain("image/png");
});
