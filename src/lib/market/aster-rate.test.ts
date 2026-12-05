import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import {
  asterCooldownRemainingMs,
  clearAsterCooldown,
  getAsterRateSnapshot,
  isAsterWeightNearLimit,
  recordAsterResponseHeaders,
  setAsterWeightLimit,
} from "./aster-rate.ts";

function fakeHeaders(map: Record<string, string>) {
  const lower = Object.fromEntries(Object.entries(map).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    get(name: string) {
      return lower[name.toLowerCase()] ?? null;
    },
  };
}

describe("aster-rate weight and 418/429 tracking", () => {
  beforeEach(() => {
    clearAsterCooldown();
    setAsterWeightLimit(2_400);
  });

  it("halts when used weight crosses 78% of the minute cap and resets on next minute", () => {
    const t0 = Date.UTC(2026, 0, 1, 12, 0, 10);
    recordAsterResponseHeaders(fakeHeaders({ "x-mbx-used-weight-1m": "1200" }), 200, t0);
    assert.equal(isAsterWeightNearLimit(t0 + 1_000), false);

    recordAsterResponseHeaders(fakeHeaders({ "x-mbx-used-weight-1m": "1900" }), 200, t0 + 2_000);
    assert.equal(isAsterWeightNearLimit(t0 + 3_000), true);

    const nextMinute = Date.UTC(2026, 0, 1, 12, 1, 1);
    assert.equal(isAsterWeightNearLimit(nextMinute), false);
    assert.equal(getAsterRateSnapshot(nextMinute).usedWeight1m, 0);
  });

  it("enters cooldown from Retry-After on 418 and 429 and clears once expired", () => {
    const t0 = Date.UTC(2026, 0, 1, 12, 0, 0);
    recordAsterResponseHeaders(fakeHeaders({ "retry-after": "120" }), 418, t0);
    assert.equal(asterCooldownRemainingMs(t0 + 30_000), 90_000);
    assert.equal(isAsterWeightNearLimit(t0 + 30_000), true);
    assert.equal(asterCooldownRemainingMs(t0 + 125_000), 0);
    assert.equal(isAsterWeightNearLimit(t0 + 125_000), false);
  });
});
