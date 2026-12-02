import { expect, test } from "@playwright/test";

test("renders the sign-in page with the app security headers", async ({ page }) => {
  const response = await page.goto("/login");

  expect(response?.status()).toBe(200);
  expect(response?.headers()["content-security-policy"]).toContain("default-src 'none'");
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
});
