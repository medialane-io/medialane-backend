import { describe, expect, test } from "bun:test";
import { isDueThisMonth } from "./rewardsCompute.js";

describe("monthly rewards compute", () => {
  const now = new Date("2026-12-21T10:00:00Z");

  test("runs when nothing has been computed", () => {
    expect(isDueThisMonth(null, now)).toBe(true);
  });

  test("runs once the last compute is from an earlier UTC month", () => {
    expect(isDueThisMonth(new Date("2026-11-30T23:59:59Z"), now)).toBe(true);
  });

  test("does not run again within the same UTC month", () => {
    expect(isDueThisMonth(new Date("2026-12-01T00:00:00Z"), now)).toBe(false);
    expect(isDueThisMonth(new Date("2026-12-21T09:00:00Z"), now)).toBe(false);
  });
});
