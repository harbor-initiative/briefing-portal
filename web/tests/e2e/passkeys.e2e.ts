/**
 * Passkey ceremony against a named local origin. Run with:
 *   PLAYWRIGHT_BASE_URL=http://localhost:3100 \
 *     ./scripts/test-db.sh -- pnpm exec playwright test tests/e2e/passkeys.e2e.ts
 *
 * WebAuthn rejects an IP literal as an RP ID, so the normal 127.0.0.1 harness
 * cannot exercise the authenticator ceremony. The production origin is a DNS
 * name and uses the same code path.
 */
import { expect, test } from "@playwright/test";
import { appBaseUrl } from "./fixtures/seed";
import { seedMobile } from "./fixtures/mobile-seed";

test("passkey registration and passkey sign-in coexist with email links", async ({
  page,
  context,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "Playwright virtual WebAuthn is Chromium-only");
  test.skip(
    new URL(appBaseUrl()).hostname === "127.0.0.1",
    "WebAuthn requires a named local origin; run with PLAYWRIGHT_BASE_URL=http://localhost:3100",
  );
  const seed = await seedMobile();
  try {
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
    const cdp = await context.newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: {
        protocol: "ctap2",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
    expect(authenticatorId).toBeTruthy();

    await page.goto("/you");
    await expect(page.locator("h1").first()).toContainText("You");
    await page.getByRole("button", { name: "Register a passkey" }).click();
    await expect(page.getByText("Passkey", { exact: true }).first()).toBeVisible({
      timeout: 20_000,
    });

    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Sign in with a passkey" })).toBeVisible();
    await page.getByRole("button", { name: "Sign in with a passkey" }).click();
    await expect(page.locator("h1").first()).toContainText("Library", { timeout: 20_000 });
  } finally {
    await seed.cleanup();
  }
});
