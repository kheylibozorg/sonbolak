import assert from "node:assert/strict";
import test from "node:test";
import {
  approachDistanceAtr,
  clampMaxLimitQueue,
  pickSwapVictim,
  rankQueueCandidates,
  resolveEffectiveQueueCap,
  resolveSmartLimitTtlBars,
  shouldStageInWatchQueue,
} from "./smart-queue.ts";

test("clampMaxLimitQueue supports 0 (auto) and bounds 1..40", () => {
  assert.equal(clampMaxLimitQueue(0), 0);
  assert.equal(clampMaxLimitQueue(-5), 0);
  assert.equal(clampMaxLimitQueue(1), 1);
  assert.equal(clampMaxLimitQueue(12), 12);
  assert.equal(clampMaxLimitQueue(100), 40);
});

test("resolveEffectiveQueueCap honors safeLimitMode vs user maxLimitQueue", () => {
  assert.equal(
    resolveEffectiveQueueCap({ safeLimitMode: true, maxPositions: 4, openCount: 1, maxLimitQueue: 20 }),
    3,
  );
  assert.equal(
    resolveEffectiveQueueCap({ safeLimitMode: false, maxPositions: 4, openCount: 1, maxLimitQueue: 12 }),
    12,
  );
  assert.equal(
    resolveEffectiveQueueCap({ safeLimitMode: false, maxPositions: 6, openCount: 2, maxLimitQueue: 0 }),
    12,
  );
});

test("resolveSmartLimitTtlBars preserves exact engine-native wait bars across all timeframes", () => {
  assert.equal(resolveSmartLimitTtlBars("4h", 0, 8), 8);
  assert.equal(resolveSmartLimitTtlBars("1h", 0, 12), 12);
  assert.equal(resolveSmartLimitTtlBars("15m", 0, 11), 11);
  assert.equal(resolveSmartLimitTtlBars("5m", 0, 300), 300);
  assert.equal(resolveSmartLimitTtlBars("4h", 10, 14), 14);
});

test("shouldStageInWatchQueue lets all 7 engines emit confirmed limits directly", () => {
  assert.equal(shouldStageInWatchQueue({ timeframe: "4h", distanceAtr: 2.1 }), false);
  assert.equal(shouldStageInWatchQueue({ timeframe: "1h", distanceAtr: 1.4 }), false);
  assert.equal(shouldStageInWatchQueue({ timeframe: "5m", distanceAtr: 2.0 }), false);
});

test("approachDistanceAtr normalizes distance to entry", () => {
  assert.equal(approachDistanceAtr({ entry: 100, currentPrice: 101.5, atr: 1.5 }), 1);
  assert.equal(approachDistanceAtr({ entry: 100, currentPrice: 100, atr: 2 }), 0);
});

test("rankQueueCandidates orders closer / faster setups first and deduplicates coin:side", () => {
  const ranked = rankQueueCandidates([
    {
      symbol: "ETHUSDT",
      coin: "ETH",
      timeframe: "1h",
      indicator: "رنجعلی_سنجاقک",
      side: "long",
      distanceAtr: 2.4,
      rr: 1.35,
    },
    {
      symbol: "SOLUSDT",
      coin: "SOL",
      timeframe: "5m",
      indicator: "range",
      side: "short",
      distanceAtr: 0.3,
      rr: 1.5,
    },
    {
      symbol: "BTCUSDT",
      coin: "BTC",
      timeframe: "15m",
      indicator: "عن ورژن 6",
      side: "long",
      distanceAtr: 0.6,
      rr: 2.0,
    },
    {
      symbol: "BTCUSDT",
      coin: "BTC",
      timeframe: "4h",
      indicator: "fractal limit 1.15R",
      side: "long",
      distanceAtr: 1.8,
      rr: 1.15,
    },
  ]);

  assert.equal(ranked.length, 3);
  assert.equal(ranked[0]?.coin, "SOL");
  assert.equal(ranked[1]?.coin, "BTC");
  assert.equal(ranked[2]?.coin, "ETH");
});

test("pickSwapVictim evicts farthest active limit when much closer setup arrives and respects htfAtCap", () => {
  const victim = pickSwapVictim({
    incoming: {
      symbol: "SOLUSDT",
      coin: "SOL",
      timeframe: "5m",
      indicator: "رنجعلی_سنجاقک",
      side: "short",
      distanceAtr: 0.25,
      rr: 1.1,
    },
    activePending: [
      { id: 1, symbol: "BTCUSDT", coin: "BTC", timeframe: "15m", distanceAtr: 2.0 },
      { id: 2, symbol: "ETHUSDT", coin: "ETH", timeframe: "15m", distanceAtr: 0.7 },
      { id: 3, symbol: "AVAXUSDT", coin: "AVAX", timeframe: "1h", distanceAtr: 1.6 },
    ],
    htfMaxPositions: 4,
    htfOpenCount: 0,
    htfPendingCount: 1,
  });
  assert.equal(victim?.id, 1);

  const noVictimWhenClose = pickSwapVictim({
    incoming: {
      symbol: "SOLUSDT",
      coin: "SOL",
      timeframe: "5m",
      indicator: "ketex 1",
      side: "short",
      distanceAtr: 1.1,
      rr: 2.0,
    },
    activePending: [
      { id: 1, symbol: "BTCUSDT", coin: "BTC", timeframe: "15m", distanceAtr: 2.0 },
    ],
    htfMaxPositions: 4,
    htfOpenCount: 0,
    htfPendingCount: 0,
  });
  assert.equal(noVictimWhenClose, null);
});
