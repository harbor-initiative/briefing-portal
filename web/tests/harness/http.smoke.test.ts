import { describe, expect, it } from "vitest";
import { appRequest, withNextServer } from "./http";

/**
 * The HTTP gate. The harness starts its own `next dev` on a free port with
 * local-only placeholder settings, so no deployment or credential is needed.
 */
describe("http harness", () => {
  it("starts a local Next server and presents the app Host header", async () => {
    await withNextServer(async () => {
      const response = await appRequest("/login");

      expect(response.status).toBe(200);
      expect(response.headers["content-security-policy"]).toContain("default-src 'none'");
      expect(response.body).toContain("Sign in");
    });
  }, 120_000);
});
