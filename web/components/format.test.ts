import { describe, expect, it } from "vitest";
import { formatDate, formatTimeAgo } from "./format";

const NOW = new Date("2026-12-04T12:00:00.000Z");

function ago(ms: number): string {
  return new Date(NOW.getTime() - ms).toISOString();
}

describe("formatTimeAgo", () => {
  it("shows Just now under one minute", () => {
    expect(formatTimeAgo(ago(59_000), NOW)).toBe("Just now");
  });

  it("shows minutes under one hour", () => {
    expect(formatTimeAgo(ago(2 * 60_000), NOW)).toBe("2 min ago");
  });

  it("shows hours under one day, including exactly one hour", () => {
    expect(formatTimeAgo(ago(60 * 60_000), NOW)).toBe("1 h ago");
    expect(formatTimeAgo(ago(5 * 60 * 60_000), NOW)).toBe("5 h ago");
  });

  it("shows days under seven days, including exactly one day", () => {
    expect(formatTimeAgo(ago(24 * 60 * 60_000), NOW)).toBe("1 d ago");
    expect(formatTimeAgo(ago(6 * 24 * 60 * 60_000), NOW)).toBe("6 d ago");
  });

  it("falls back to the short date at seven days and beyond", () => {
    const sevenDays = ago(7 * 24 * 60 * 60_000);
    expect(formatTimeAgo(sevenDays, NOW)).toBe(formatDate(sevenDays));
  });

  it("returns an empty string for missing or invalid input", () => {
    expect(formatTimeAgo(null, NOW)).toBe("");
    expect(formatTimeAgo("not-a-date", NOW)).toBe("");
  });
});
