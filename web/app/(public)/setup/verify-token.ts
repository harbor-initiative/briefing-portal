import { createHash, timingSafeEqual } from "node:crypto";
import { setupToken } from "@/lib/env";

/**
 * Hash before comparing so the comparison is both timing-safe and independent
 * of the candidate's length. The expected token itself is never echoed.
 */
export function verifySetupToken(candidate: string | undefined): boolean {
  const value = candidate?.trim();
  if (!value) return false;
  const expected = setupToken();
  const candidateDigest = createHash("sha256").update(value, "utf8").digest();
  const expectedDigest = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(candidateDigest, expectedDigest);
}
