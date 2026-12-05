import assert from "node:assert/strict";
import test from "node:test";
import { selectExcessToClose } from "./excess-trim.ts";

test("selectExcessToClose returns empty when open positions are within maxPositions", () => {
  const res = selectExcessToClose(
    [
      {
        id: 1,
        symbol: "BTCUSDT",
        side: "long",
        entry: 100,
        qty: 1,
        risk_usd: 10,
        fees_usd: 0.1,
        opened_at: "2026-01-01T00:00:00Z",
      },
      {
        id: 2,
        symbol: "ETHUSDT",
        side: "short",
        entry: 200,
        qty: 1,
        risk_usd: 10,
        fees_usd: 0.1,
        opened_at: "2026-01-01T00:05:00Z",
      },
    ],
    2,
    { BTCUSDT: 105, ETHUSDT: 190 },
  );
  assert.equal(res.length, 0);
});

test("never closes older multi-hour core positions at a loss even when newer excess trades are negative", () => {
  const positions = [
    {
      id: 1,
      symbol: "OLD_SMALL_LOSS",
      side: "long",
      entry: 100,
      qty: 10,
      risk_usd: 50,
      fees_usd: 0.5,
      notional_usd: 1000,
      opened_at: "2026-01-01T00:00:00Z",
    },
    {
      id: 2,
      symbol: "OLD_PROFIT",
      side: "long",
      entry: 100,
      qty: 10,
      risk_usd: 50,
      fees_usd: 0.5,
      notional_usd: 1000,
      opened_at: "2026-01-01T01:00:00Z",
    },
    {
      id: 3,
      symbol: "NEW_EXCESS_LOSS",
      side: "long",
      entry: 100,
      qty: 10,
      risk_usd: 50,
      fees_usd: 0.5,
      notional_usd: 1000,
      opened_at: "2026-01-01T05:00:00Z",
    },
    {
      id: 4,
      symbol: "NEW_EXCESS_TINY_GREEN",
      side: "short",
      entry: 100,
      qty: 10,
      risk_usd: 50,
      fees_usd: 0.5,
      notional_usd: 1000,
      opened_at: "2026-01-01T05:01:00Z",
    },
  ];

  // Max 2 concurrent -> ids 1 & 2 are core trades and MUST stay untouched.
  // id 3 is in loss (-$10); id 4 is only +$0.80 gross (doesn't cover $0.5 open + $0.5 close + spread).
  const held = selectExcessToClose(positions, 2, {
    OLD_SMALL_LOSS: 99.9,
    OLD_PROFIT: 105,
    NEW_EXCESS_LOSS: 99,
    NEW_EXCESS_TINY_GREEN: 99.92,
  });
  assert.equal(held.length, 0);
});

test("closes ONLY newly opened excess positions once profit covers fees + spread + small profit", () => {
  const positions = [
    {
      id: 1,
      symbol: "OLD_CORE_1",
      side: "long",
      entry: 100,
      qty: 10,
      risk_usd: 50,
      fees_usd: 0.5,
      notional_usd: 1000,
      opened_at: "2026-01-01T00:00:00Z",
    },
    {
      id: 2,
      symbol: "OLD_CORE_2",
      side: "long",
      entry: 100,
      qty: 10,
      risk_usd: 50,
      fees_usd: 0.5,
      notional_usd: 1000,
      opened_at: "2026-01-01T01:00:00Z",
    },
    {
      id: 3,
      symbol: "NEW_EXCESS_WAITING",
      side: "long",
      entry: 100,
      qty: 10,
      risk_usd: 50,
      fees_usd: 0.5,
      notional_usd: 1000,
      opened_at: "2026-01-01T05:00:00Z",
    },
    {
      id: 4,
      symbol: "NEW_EXCESS_READY",
      side: "short",
      entry: 100,
      qty: 10,
      risk_usd: 50,
      fees_usd: 0.5,
      notional_usd: 1000,
      opened_at: "2026-01-01T05:01:00Z",
    },
  ];

  const victims = selectExcessToClose(positions, 2, {
    OLD_CORE_1: 102,
    OLD_CORE_2: 103,
    NEW_EXCESS_WAITING: 100.05, // +$0.50 gross, negative after open+close fee+spread
    NEW_EXCESS_READY: 99.6,    // +$4.00 gross, cleanly positive after open+close fee+spread
  });

  assert.equal(victims.length, 1);
  assert.equal(victims[0]?.position.symbol, "NEW_EXCESS_READY");
  assert.ok(victims[0]!.estimatedPnlUsd > 0);
});

test("skips excess candidate when mark price is missing instead of falling back to entry", () => {
  const victims = selectExcessToClose(
    [
      {
        id: 1,
        symbol: "CORE1",
        side: "long",
        entry: 100,
        qty: 10,
        risk_usd: 50,
        fees_usd: 0.5,
        notional_usd: 1000,
        opened_at: "2026-01-01T00:00:00Z",
      },
      {
        id: 2,
        symbol: "EXCESS_NO_PRICE",
        side: "long",
        entry: 100,
        qty: 10,
        risk_usd: 50,
        fees_usd: 0.5,
        notional_usd: 1000,
        opened_at: "2026-01-01T02:00:00Z",
      },
    ],
    1,
    { CORE1: 110 },
  );
  assert.equal(victims.length, 0);
});

test("handles Date opened_at objects, strictly limits closes to (open - maxPos), and never touches core trades", () => {
  const base = Date.UTC(2026, 0, 1, 0, 0, 0);
  const positions = Array.from({ length: 9 }, (_, i) => ({
    id: i + 1,
    symbol: `COIN${i + 1}`,
    side: "long",
    entry: 100,
    qty: 10,
    risk_usd: 50,
    fees_usd: 0.5,
    notional_usd: 1000,
    opened_at: new Date(base + i * 60_000),
  }));
  // Make all 9 coins deeply profitable — maxPos = 7 means strictly ONLY 2 newest (COIN9, COIN8) can close.
  const marks = Object.fromEntries(positions.map((p) => [p.symbol, 102]));
  const victims = selectExcessToClose(positions, 7, marks);
  assert.equal(victims.length, 2);
  assert.deepEqual(
    victims.map((v) => v.position.symbol),
    ["COIN9", "COIN8"],
  );
});

test("rejects live excess candidate when liveUplById does not cover close fee, spread buffer, and min net profit", () => {
  const positions = [
    {
      id: 1,
      symbol: "CORE1",
      side: "long",
      entry: 100,
      qty: 10,
      risk_usd: 50,
      fees_usd: 0.5,
      notional_usd: 1000,
      opened_at: "2026-01-01T00:00:00Z",
    },
    {
      id: 2,
      symbol: "EXCESS_LIVE",
      side: "long",
      entry: 100,
      qty: 10,
      risk_usd: 50,
      fees_usd: 0.5,
      notional_usd: 1000,
      opened_at: "2026-01-01T02:00:00Z",
    },
  ];
  // Mark looks +$4.00 green, but live venue UPL is only +$0.80 -> fails after open fee ($0.5) + close fee + spread!
  const blocked = selectExcessToClose(
    positions,
    1,
    { CORE1: 100, EXCESS_LIVE: 100.4 },
    {
      liveUplById: { 2: 0.8 },
    },
  );
  assert.equal(blocked.length, 0);

  // When live venue UPL is +$5.00, net after all fees & spread easily clears minNetProfitUsd.
  const allowed = selectExcessToClose(
    positions,
    1,
    { CORE1: 100, EXCESS_LIVE: 100.5 },
    {
      liveUplById: { 2: 5.0 },
    },
  );
  assert.equal(allowed.length, 1);
  assert.equal(allowed[0]?.position.symbol, "EXCESS_LIVE");
});

test("deducts estimated funding when includeFunding is enabled", () => {
  const nowMs = Date.UTC(2026, 0, 5, 0, 0, 0);
  const fourDaysAgo = new Date(nowMs - 4 * 24 * 3600_000).toISOString();
  const res = selectExcessToClose(
    [
      {
        id: 1,
        symbol: "CORE",
        side: "long",
        entry: 100,
        qty: 10,
        risk_usd: 50,
        fees_usd: 0.5,
        notional_usd: 1000,
        opened_at: "2026-01-01T00:00:00Z",
      },
      {
        id: 2,
        symbol: "EXCESS_FUNDED",
        side: "long",
        entry: 100,
        qty: 10,
        risk_usd: 50,
        fees_usd: 0.5,
        notional_usd: 1000,
        opened_at: fourDaysAgo,
      },
    ],
    1,
    { CORE: 100, EXCESS_FUNDED: 100.28 }, // +$2.80 gross; with 4 days funding + fees + spread it fails net profit check
    { nowMs, includeFunding: true },
  );
  assert.equal(res.length, 0);
});
