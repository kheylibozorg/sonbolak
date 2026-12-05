import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  MIN_SCAN_BUDGET_MS,
  SCAN_MIN_REMAINING_MS,
  canLaunchScanWorker,
  canStartChartScan,
  computePreScanDeadline,
  remainingTimeoutMs,
  shouldReuseDbUniverse,
  splitQueueKlineKeys,
} from "./tick-budget.ts";

describe("tick-budget deadlines and chart scan guards", () => {
  it("reserves MIN_SCAN_BUDGET_MS for chart scans on local 45s budget", () => {
    const t0 = 1_000_000;
    const preDeadline = computePreScanDeadline({
      t0,
      totalBudgetMs: 45_000,
      hasDueTfs: true,
    });
    assert.equal(preDeadline, t0 + 45_000 - MIN_SCAN_BUDGET_MS);
    assert.equal(
      canStartChartScan({ now: preDeadline, deadline: t0 + 45_000, hasDueTfs: true }),
      true,
    );
  });

  it("reserves chart scan budget even on 8s serverless VERCEL budget", () => {
    const t0 = 1_000_000;
    const totalBudgetMs = 8_000;
    const deadline = t0 + totalBudgetMs;
    const preDeadline = computePreScanDeadline({
      t0,
      totalBudgetMs,
      hasDueTfs: true,
    });
    assert.equal(preDeadline, t0 + 4_500);
    assert.equal(canStartChartScan({ now: preDeadline, deadline, hasDueTfs: true }), true);
    assert.equal(
      canStartChartScan({ now: deadline - SCAN_MIN_REMAINING_MS, deadline, hasDueTfs: true }),
      false,
    );
    assert.equal(canStartChartScan({ now: t0 + 1_000, deadline, hasDueTfs: false }), false);
  });

  it("clamps remainingTimeoutMs strictly inside the active deadline", () => {
    const deadline = 10_000;
    assert.equal(remainingTimeoutMs({ now: 2_000, deadline, maxMs: 2_500, minGuardMs: 80 }), 2_500);
    assert.equal(remainingTimeoutMs({ now: 9_200, deadline, maxMs: 2_500, minGuardMs: 80 }), 720);
    assert.equal(remainingTimeoutMs({ now: 9_920, deadline, maxMs: 2_500, minGuardMs: 80 }), 0);
    assert.equal(remainingTimeoutMs({ now: 11_000, deadline, maxMs: 2_500 }), 0);
  });

  it("always allows the first coin worker and halts subsequent workers past guard", () => {
    const deadline = 10_000;
    assert.equal(canLaunchScanWorker({ tried: 0, now: 9_800, deadline }), true);
    assert.equal(canLaunchScanWorker({ tried: 1, now: 9_200, deadline, guardMs: 450 }), true);
    assert.equal(canLaunchScanWorker({ tried: 1, now: 9_550, deadline, guardMs: 450 }), false);
    assert.equal(canLaunchScanWorker({ tried: 4, now: 9_600, deadline, guardMs: 450 }), false);
  });

  it("splits pending order keys ahead of deduplicated watch keys and includes engine-specific MTFs", () => {
    const { pendingKeys, watchKeys } = splitQueueKlineKeys({
      pendingOrders: [{ symbol: "BTCUSDT", timeframe: "15m", indicator: "ketex 1" }],
      watchOrders: [
        { symbol: "BTCUSDT", timeframe: "15m", indicator: "ketex 1" },
        { symbol: "ETHUSDT", timeframe: "5m", indicator: "عن ورژن 6" },
        { symbol: "SOLUSDT", timeframe: "4h", indicator: "ketex 2" },
      ],
    });
    assert.ok(pendingKeys.includes("BTCUSDT|15m"));
    assert.ok(pendingKeys.includes("BTCUSDT|1d"));
    assert.equal(watchKeys.some((k) => k.startsWith("BTCUSDT|")), false);
    assert.ok(watchKeys.includes("ETHUSDT|5m"));
    assert.ok(watchKeys.includes("ETHUSDT|5h"));
    assert.ok(watchKeys.includes("SOLUSDT|4d"));
  });

  it("reuses fresh matching-book DB universe and rejects stale, mismatched, or fallback sets", () => {
    const now = 10_000_000;
    assert.equal(
      shouldReuseDbUniverse({
        force: false,
        storedVenue: "aster",
        bookVenue: "aster",
        rowCount: 120,
        isFallback: false,
        latestUpdatedAtMs: now - 60_000,
        nowMs: now,
        ttlMs: 1_800_000,
      }),
      true,
    );
    assert.equal(
      shouldReuseDbUniverse({
        force: false,
        storedVenue: "hyperliquid",
        bookVenue: "aster",
        rowCount: 120,
        isFallback: false,
        latestUpdatedAtMs: now - 60_000,
        nowMs: now,
        ttlMs: 1_800_000,
      }),
      false,
    );
    assert.equal(
      shouldReuseDbUniverse({
        force: false,
        storedVenue: "aster",
        bookVenue: "aster",
        rowCount: 10,
        isFallback: true,
        latestUpdatedAtMs: now - 60_000,
        nowMs: now,
        ttlMs: 1_800_000,
      }),
      false,
    );
  });
});
