import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeBeOffsetR,
  macd,
  resample,
} from "./math.ts";
import {
  onlyClosedBars,
  resampleClosed,
  runIndicator,
  scanArmedClosed,
  scanBarClosed,
} from "./run.ts";
import {
  ALL_INDICATORS,
  TF_MS,
  type Bar,
  type HtfMap,
  type KlineTf,
  type Timeframe,
} from "./types.ts";

function makeSyntheticBars(count: number, tfMs: number, seed = 1): Bar[] {
  const t0 = Date.UTC(2024, 0, 1);
  const bars: Bar[] = [];
  let price = 100;
  for (let i = 0; i < count; i++) {
    // Multi-regime oscillating + trending wave to exercise breakout, compression, pullback, and reversal logic
    const wave =
      Math.sin((i + seed) * 0.17) * 0.9 +
      Math.cos((i + seed) * 0.043) * 1.4 +
      (i % 45 < 18 ? 0.28 : -0.22);
    const open = price;
    const close = Math.max(20, open + wave * 0.35);
    const wickUp = Math.abs(Math.sin((i + seed) * 0.71)) * 0.8 + 0.15;
    const wickDn = Math.abs(Math.cos((i + seed) * 0.53)) * 0.8 + 0.15;
    const high = Math.max(open, close) + wickUp;
    const low = Math.max(10, Math.min(open, close) - wickDn);
    bars.push({
      time: t0 + i * tfMs,
      open,
      high,
      low,
      close,
      volume: 1000 + ((i * 137) % 900),
    });
    price = close;
  }
  return bars;
}

function buildFullHtfMap(base5m: Bar[]): HtfMap {
  const tfs: KlineTf[] = [
    "5m",
    "15m",
    "20m",
    "30m",
    "1h",
    "80m",
    "2h",
    "4h",
    "5h",
    "16h",
    "1d",
    "3d",
    "4d",
    "1w",
  ];
  const map: HtfMap = {};
  for (const ktf of tfs) {
    map[ktf] = ktf === "5m" ? base5m : resample(base5m, TF_MS[ktf]);
  }
  return map;
}

describe("7 motor engines — verbatim IDs and multi-TF integrity", () => {
  it("exports the exact 7 active engine IDs", () => {
    assert.deepEqual(ALL_INDICATORS, [
      "fractal limit 1.15R",
      "ketex 1",
      "ketex 2",
      "range",
      "رنجعلی_سنجاقک",
      "عن ورژن 6",
      "عن ورژن 7",
    ]);
  });

  // Enough 5m bars to yield >320 5m/15m bars, and separate synthetic series for higher TFs
  const bars5m = makeSyntheticBars(2400, TF_MS["5m"], 3);
  const htfMapFrom5m = buildFullHtfMap(bars5m);

  const seriesByTf: Record<Timeframe, { bars: Bar[]; htfMap: HtfMap }> = {
    "5m": { bars: bars5m, htfMap: htfMapFrom5m },
    "15m": {
      bars: makeSyntheticBars(600, TF_MS["15m"], 7),
      htfMap: (() => {
        const b15 = makeSyntheticBars(600, TF_MS["15m"], 7);
        return {
          "15m": b15,
          "30m": resample(b15, TF_MS["30m"]),
          "1h": resample(b15, TF_MS["1h"]),
          "2h": resample(b15, TF_MS["2h"]),
          "4h": resample(b15, TF_MS["4h"]),
          "5h": resample(b15, TF_MS["5h"]),
          "16h": resample(b15, TF_MS["16h"]),
          "1d": resample(b15, TF_MS["1d"]),
          "3d": resample(b15, TF_MS["3d"]),
          "4d": resample(b15, TF_MS["4d"]),
          "1w": resample(b15, TF_MS["1w"]),
        };
      })(),
    },
    "1h": {
      bars: makeSyntheticBars(600, TF_MS["1h"], 13),
      htfMap: (() => {
        const b1h = makeSyntheticBars(600, TF_MS["1h"], 13);
        return {
          "1h": b1h,
          "2h": resample(b1h, TF_MS["2h"]),
          "4h": resample(b1h, TF_MS["4h"]),
          "5h": resample(b1h, TF_MS["5h"]),
          "16h": resample(b1h, TF_MS["16h"]),
          "1d": resample(b1h, TF_MS["1d"]),
          "3d": resample(b1h, TF_MS["3d"]),
          "4d": resample(b1h, TF_MS["4d"]),
          "1w": resample(b1h, TF_MS["1w"]),
        };
      })(),
    },
    "4h": {
      bars: makeSyntheticBars(600, TF_MS["4h"], 29),
      htfMap: (() => {
        const b4h = makeSyntheticBars(600, TF_MS["4h"], 29);
        return {
          "4h": b4h,
          "16h": resample(b4h, TF_MS["16h"]),
          "1d": resample(b4h, TF_MS["1d"]),
          "3d": resample(b4h, TF_MS["3d"]),
          "4d": resample(b4h, TF_MS["4d"]),
          "1w": resample(b4h, TF_MS["1w"]),
        };
      })(),
    },
  };

  for (const name of ALL_INDICATORS) {
    it(`runs "${name}" cleanly across 5m, 15m, 1h, and 4h with valid signal geometry`, () => {
      const tfs: Timeframe[] = ["5m", "15m", "1h", "4h"];
      for (const tf of tfs) {
        const { bars, htfMap } = seriesByTf[tf];
        const htf1 = tf === "5m" ? htfMap["15m"] : tf === "15m" ? htfMap["1h"] : tf === "1h" ? htfMap["4h"] : htfMap["1d"];
        const htf2 = tf === "5m" ? htfMap["1h"] : tf === "15m" ? htfMap["4h"] : tf === "1h" ? htfMap["1d"] : htfMap["1w"];
        const res = runIndicator(bars, tf, name, htf1, htf2, htfMap);

        assert.ok(Number.isFinite(res.lastAtr) && res.lastAtr >= 0, `${name} ${tf} lastAtr`);
        assert.ok(Number.isFinite(res.lastClose) && res.lastClose > 0, `${name} ${tf} lastClose`);
        assert.ok(
          res.lastBias === "LONG" || res.lastBias === "SHORT" || res.lastBias === "FLAT",
          `${name} ${tf} lastBias`,
        );

        for (const sig of res.signals) {
          assert.equal(sig.indicator, name);
          assert.ok(Number.isFinite(sig.entry) && sig.entry > 0);
          assert.ok(Number.isFinite(sig.sl) && sig.sl > 0);
          assert.ok(Number.isFinite(sig.tp) && sig.tp > 0);
          assert.ok(Number.isFinite(sig.rr) && sig.rr > 0);
          if (sig.side === "long") {
            assert.ok(sig.sl < sig.entry && sig.entry < sig.tp, `${name} ${tf} long geometry`);
          } else {
            assert.ok(sig.tp < sig.entry && sig.entry < sig.sl, `${name} ${tf} short geometry`);
          }
          if (sig.tp1 !== undefined) {
            if (sig.side === "long") {
              assert.ok(sig.tp1 > sig.entry && sig.tp1 <= sig.tp);
            } else {
              assert.ok(sig.tp1 < sig.entry && sig.tp1 >= sig.tp);
            }
          }
        }

        const armedList = res.armedSetups ?? (res.armedSetup ? [res.armedSetup] : []);
        for (const armed of armedList) {
          assert.equal(armed.indicator, name);
          assert.ok(Number.isFinite(armed.entry) && armed.entry > 0);
          assert.ok(Number.isFinite(armed.sl) && armed.sl > 0);
          assert.ok(Number.isFinite(armed.tp) && armed.tp > 0);
          if (armed.side === "long") {
            assert.ok(armed.sl < armed.entry && armed.entry < armed.tp);
          } else {
            assert.ok(armed.tp < armed.entry && armed.entry < armed.sl);
          }
        }
      }
    });
  }

  it("handles scanBarClosed and scanArmedClosed with filtered engine names without throwing", () => {
    const { bars, htfMap } = seriesByTf["15m"];
    const sigs = scanBarClosed(bars, "15m", htfMap["1h"], 2, htfMap["4h"], ALL_INDICATORS, htfMap);
    const armed = scanArmedClosed(bars, "15m", htfMap["1h"], htfMap["4h"], ALL_INDICATORS, htfMap);
    assert.ok(Array.isArray(sigs));
    assert.ok(Array.isArray(armed));
  });
});

describe("custom timeframe resampling (5h, 16h, 4d) & math helpers", () => {
  it("resamples 1h bars into 5h buckets and 4h bars into 16h buckets cleanly", () => {
    const t0 = Date.UTC(2024, 0, 1, 0, 0);
    const bars1h = Array.from({ length: 20 }, (_, i) => ({
      time: t0 + i * TF_MS["1h"],
      open: 100 + i,
      high: 102 + i,
      low: 99 + i,
      close: 101 + i,
      volume: 10,
    }));
    const bars5h = resample(bars1h, TF_MS["5h"]);
    assert.ok(bars5h.length >= 4 && bars5h.length <= 5);
    const closed5h = onlyClosedBars(bars5h, "5h", bars1h[bars1h.length - 1]!.time + TF_MS["1h"]);
    assert.ok(closed5h.length <= bars5h.length);

    const bars4h = Array.from({ length: 16 }, (_, i) => ({
      time: t0 + i * TF_MS["4h"],
      open: 200 + i,
      high: 205 + i,
      low: 198 + i,
      close: 202 + i,
      volume: 20,
    }));
    const bars16h = resampleClosed(bars4h, "16h", bars4h[bars4h.length - 1]!.time + TF_MS["4h"]);
    assert.ok(bars16h.length >= 3);
    for (const b of bars16h) {
      assert.equal(b.time % TF_MS["16h"], 0);
    }
  });

  it("computes macd and computeBeOffsetR accurately", () => {
    const closes = Array.from({ length: 60 }, (_, i) => 100 + i * 0.5 + Math.sin(i * 0.3));
    const m = macd(closes, 12, 26, 9);
    assert.equal(m.macd.length, 60);
    assert.ok(Number.isFinite(m.macd[59]!));
    assert.ok(Number.isFinite(m.signal[59]!));
    assert.ok(Number.isFinite(m.hist[59]!));

    const off = computeBeOffsetR({
      entry: 100,
      sl: 99,
      baseOffsetR: 0.1,
      beOffsetPct: 0.0008,
      beFeeMinLockR: 0.14,
    });
    // 100 * 0.0008 / 1 + 0.14 = 0.22 > 0.10
    assert.ok(Math.abs(off - 0.22) < 1e-9);
  });
});

describe("fractal limit 1.15R & رنجعلی_سنجاقک armedSetup lifecycle parity", () => {
  it("fractal limit 1.15R and رنجعلی_سنجاقک obey armAge, ftcWait, slCloseConfirm, and maxHoldBars invariants", () => {
    const t0 = Date.UTC(2025, 0, 1);
    const tfMs = TF_MS["15m"];
    const bars: Bar[] = [];
    let p = 100;
    for (let i = 0; i < 310; i++) {
      const open = p;
      const close = open + 0.18 + Math.sin(i * 0.25) * 0.05;
      bars.push({
        time: t0 + i * tfMs,
        open,
        high: Math.max(open, close) + 0.15,
        low: Math.min(open, close) - 0.15,
        close,
        volume: 1000,
      });
      p = close;
    }

    for (let extra = 0; extra < 120; extra++) {
      const i = 310 + extra;
      const wave =
        extra % 28 === 6
          ? -1.1
          : extra % 28 === 7 || extra % 28 === 8
            ? 0.9
            : 0.12;
      const open = p;
      const close = Math.max(50, open + wave);
      bars.push({
        time: t0 + i * tfMs,
        open,
        high: Math.max(open, close) + 0.2,
        low: Math.min(open, close) - (extra % 28 === 6 ? 0.9 : 0.15),
        close,
        volume: 1200,
      });
      p = close;

      const htfMap: HtfMap = {
        "15m": bars,
        "1h": resample(bars, TF_MS["1h"]),
        "4h": resample(bars, TF_MS["4h"]),
        "1d": resample(bars, TF_MS["1d"]),
      };
      const res = runIndicator(bars, "15m", "fractal limit 1.15R", htfMap["1h"], htfMap["4h"], htfMap);
      if (res.armedSetup) {
        assert.equal(res.armedSetup.armAge, bars.length - 1 - res.armedSetup.armedBarIndex);
        assert.equal(res.armedSetup.armedBarTime, bars[res.armedSetup.armedBarIndex]!.time);
        assert.ok(res.armedSetup.ftcWait >= 1 && res.armedSetup.ftcWait <= 300);
        assert.ok(res.armedSetup.ftcWait < 300 || res.armedSetup.armAge === 0);
      }
    }

    const bars5m = makeSyntheticBars(1600, TF_MS["5m"], 19);
    const htf5 = buildFullHtfMap(bars5m);
    for (let end = 600; end <= 1600; end += 25) {
      const sub = bars5m.slice(0, end);
      const subMap = buildFullHtfMap(sub);
      const fRes = runIndicator(sub, "5m", "fractal limit 1.15R", subMap["15m"], subMap["1h"], subMap);
      if (fRes.armedSetup) {
        assert.equal(fRes.armedSetup.armAge, sub.length - 1 - fRes.armedSetup.armedBarIndex);
        assert.equal(fRes.armedSetup.armedBarTime, sub[fRes.armedSetup.armedBarIndex]!.time);
        assert.ok(fRes.armedSetup.ftcWait >= 1 && fRes.armedSetup.ftcWait <= 450);
      }
      const rRes = runIndicator(sub, "5m", "رنجعلی_سنجاقک", subMap["15m"], subMap["1h"], subMap);
      if (rRes.armedSetup) {
        assert.equal(rRes.armedSetup.indicator, "رنجعلی_سنجاقک");
        assert.equal(rRes.armedSetup.armAge, sub.length - 1 - rRes.armedSetup.armedBarIndex);
        assert.equal(rRes.armedSetup.armedBarTime, sub[rRes.armedSetup.armedBarIndex]!.time);
        assert.equal(rRes.armedSetup.ftcWait, 14);
        assert.equal(rRes.armedSetup.maxHoldBars, 96);
        assert.equal(rRes.armedSetup.slCloseConfirm, true);
        assert.equal(rRes.armedSetup.rr, 2.5);
      }
    }
    void htf5;
  });

  it("رنجعلی_سنجاقک locks range compression box, requires opposing pivot, arms sweep limit, and tracks per-TF RR/time-exit", () => {
    // 400 flat-oscillating bars in [98..102] create low ADX, high Chop, tight EMA separation on both 15m and 1h
    const t0 = Date.UTC(2025, 2, 1);
    const tfMs = TF_MS["15m"];
    const bars: Bar[] = [];
    for (let i = 0; i < 420; i++) {
      // Gentle choppy oscillation across 16-bar box [98.2 .. 101.8] with internal 3-bar swing pivots
      const phase = i % 16;
      const mid =
        phase === 2 ? 98.3
        : phase === 6 ? 100.8
        : phase === 10 ? 99.1
        : phase === 14 ? 101.7
        : 100.0 + Math.sin(i * 0.9) * 0.7;
      const open = mid - 0.15;
      const close = phase === 2 ? 98.9 : phase === 14 ? 101.1 : mid + 0.15;
      bars.push({
        time: t0 + i * tfMs,
        open,
        high: phase === 14 ? 101.8 : Math.max(open, close) + 0.35,
        low: phase === 2 ? 98.2 : Math.min(open, close) - 0.35,
        close,
        volume: 1000,
      });
    }
    const htfMap: HtfMap = {
      "15m": bars,
      "1h": resample(bars, TF_MS["1h"]),
      "4h": resample(bars, TF_MS["4h"]),
      "1d": resample(bars, TF_MS["1d"]),
    };
    const res15 = runIndicator(bars, "15m", "رنجعلی_سنجاقک", htfMap["1h"], htfMap["4h"], htfMap);
    assert.ok(res15.signals.length > 0 || res15.armedSetup !== null, "expected رنجعلی_سنجاقک setups in choppy range");
    for (const s of res15.signals) {
      assert.equal(s.indicator, "رنجعلی_سنجاقک");
      assert.equal(s.rr, 2.0);
      assert.equal(s.maxHoldBars, 48);
      assert.equal(s.slCloseConfirm, true);
    }
  });

  it("runs عن ورژن 7 and range profiles with exact default parity and clean overrides", () => {
    const bars5m = makeSyntheticBars(2400, TF_MS["5m"], 3);
    const htfMap = buildFullHtfMap(bars5m);

    // range: "auto" equals "sniper" on 5m and "balanced" on 1h
    const r5Default = runIndicator(bars5m, "5m", "range", htfMap["15m"], htfMap["1h"], htfMap);
    const r5Sniper = runIndicator(bars5m, "5m", "range", htfMap["15m"], htfMap["1h"], htfMap, { profile: "sniper" });
    const r5Balanced = runIndicator(bars5m, "5m", "range", htfMap["15m"], htfMap["1h"], htfMap, { profile: "balanced" });
    assert.deepEqual(r5Default, r5Sniper);
    assert.ok(Array.isArray(r5Balanced.signals));

    const b1h = makeSyntheticBars(600, TF_MS["1h"], 13);
    const htf1h: HtfMap = {
      "1h": b1h,
      "4h": resample(b1h, TF_MS["4h"]),
      "1d": resample(b1h, TF_MS["1d"]),
      "1w": resample(b1h, TF_MS["1w"]),
    };
    const r1hDefault = runIndicator(b1h, "1h", "range", htf1h["4h"], htf1h["1d"], htf1h);
    const r1hBalanced = runIndicator(b1h, "1h", "range", htf1h["4h"], htf1h["1d"], htf1h, { profile: "balanced" });
    const r1hSniper = runIndicator(b1h, "1h", "range", htf1h["4h"], htf1h["1d"], htf1h, { profile: "sniper" });
    assert.deepEqual(r1hDefault, r1hBalanced);
    assert.ok(Array.isArray(r1hSniper.signals));

    // عن ورژن 7: default equals "sniper90plus", and sniper/balanced/aggressive run cleanly
    const c7Default = runIndicator(bars5m, "5m", "عن ورژن 7", htfMap["20m"], htfMap["80m"], htfMap);
    const c7S90 = runIndicator(bars5m, "5m", "عن ورژن 7", htfMap["20m"], htfMap["80m"], htfMap, {
      profile: "sniper90plus",
    });
    assert.deepEqual(c7Default, c7S90);
    for (const p of ["sniper", "balanced", "aggressive"] as const) {
      const res = runIndicator(bars5m, "5m", "عن ورژن 7", htfMap["20m"], htfMap["80m"], htfMap, { profile: p });
      assert.ok(Number.isFinite(res.lastClose) && res.lastClose > 0);
      for (const sig of res.signals) {
        assert.equal(sig.indicator, "عن ورژن 7");
        assert.equal(sig.rr, p === "balanced" ? 1.9 : p === "aggressive" ? 1.8 : 2.0);
      }
    }
  });
});


