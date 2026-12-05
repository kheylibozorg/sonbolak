import { atr, ema, htfAtIndex, macd, rsi } from "./math.ts";
import {
  TF_MS,
  WARMUP,
  type ArmedSetup,
  type Bar,
  type EngineResult,
  type HtfMap,
  type KlineTf,
  type Signal,
  type Timeframe,
} from "./types.ts";

interface HtfZoneSeries {
  demEx: number[];
  demIn: number[];
  demAt: number[];
  supEx: number[];
  supIn: number[];
  supAt: number[];
}

function computeHtfZones(src: Bar[]): HtfZoneSeries {
  const n = src.length;
  const highs = src.map((b) => b.high);
  const lows = src.map((b) => b.low);
  const closes = src.map((b) => b.close);
  const a14 = atr(highs, lows, closes, 14);

  const demExOut = new Array<number>(n).fill(NaN);
  const demInOut = new Array<number>(n).fill(NaN);
  const demAtOut = new Array<number>(n).fill(NaN);
  const supExOut = new Array<number>(n).fill(NaN);
  const supInOut = new Array<number>(n).fill(NaN);
  const supAtOut = new Array<number>(n).fill(NaN);

  let supEx = NaN;
  let supIn = NaN;
  let supAt = NaN;
  let demEx = NaN;
  let demIn = NaN;
  let demAt = NaN;

  for (let i = 0; i < n; i++) {
    const a = a14[i]!;
    if (i >= 4 && Number.isFinite(a) && a > 0) {
      const b = src[i]!;
      const b2 = src[i - 2]!;
      const ph =
        b2.high > src[i - 4]!.high &&
        b2.high > src[i - 3]!.high &&
        b2.high > src[i - 1]!.high &&
        b2.high > b.high;
      const pl =
        b2.low < src[i - 4]!.low &&
        b2.low < src[i - 3]!.low &&
        b2.low < src[i - 1]!.low &&
        b2.low < b.low;

      let bH = -Infinity;
      let bL = Infinity;
      for (let k = 1; k <= 3; k++) {
        bH = Math.max(bH, src[i - k]!.high);
        bL = Math.min(bL, src[i - k]!.low);
      }
      const bR = bH - bL;
      const bd = Math.abs(b.close - b.open);
      const dbd =
        bR <= 1.3 * a && b.close < b.open && bd >= 0.7 * a && b.close < bL;
      const rbr =
        bR <= 1.3 * a && b.close > b.open && bd >= 0.7 * a && b.close > bH;

      if (ph) {
        supEx = b2.high;
        supIn = Math.max(Math.min(b2.open, b2.close), b2.high - 0.55 * a);
        supAt = a;
      } else if (dbd) {
        supEx = bH;
        supIn = Math.max(bL, bH - 0.65 * a);
        supAt = a;
      }

      if (pl) {
        demEx = b2.low;
        demIn = Math.min(Math.max(b2.open, b2.close), b2.low + 0.55 * a);
        demAt = a;
      } else if (rbr) {
        demEx = bL;
        demIn = Math.min(bH, bL + 0.65 * a);
        demAt = a;
      }

      if (Number.isFinite(demEx) && b.close < demEx - 0.35 * (Number.isFinite(demAt) ? demAt : a)) {
        demEx = NaN;
        demIn = NaN;
      }
      if (Number.isFinite(supEx) && b.close > supEx + 0.35 * (Number.isFinite(supAt) ? supAt : a)) {
        supEx = NaN;
        supIn = NaN;
      }
    }
    demExOut[i] = demEx;
    demInOut[i] = demIn;
    demAtOut[i] = demAt;
    supExOut[i] = supEx;
    supInOut[i] = supIn;
    supAtOut[i] = supAt;
  }

  return {
    demEx: demExOut,
    demIn: demInOut,
    demAt: demAtOut,
    supEx: supExOut,
    supIn: supInOut,
    supAt: supAtOut,
  };
}

interface TrackedZone {
  dir: 1 | -1;
  ex: number;
  inn: number;
  bar: number;
  atr: number;
  dep: boolean;
  pk: number;
  pkb: number;
  tap: boolean;
  tb: number;
  ext: number;
  used: boolean;
}

/**
 * TRex MTF Sniper v6 ("ketex 2") — 1:1 port of TRex_MTF_Sniper_ketex_v6.txt.
 * Adaptive Auto profile by TF:
 * - 5m: Sniper 90 Confirmed Retrace (tp1=0.45R 60% -> BE+0.06% -> 2.0R)
 * - 15m: Sniper 90 Hybrid A+ (tp1=0.45R 60% -> BE+0.06% -> 2.0R)
 * - 1h/4h: Balanced Pro Hybrid A+ (tp1=0.55R 58% -> BE+0.06% -> 2.0R)
 */
export function runKetex2Engine(
  bars: Bar[],
  tf: Timeframe,
  htfBars?: Bar[],
  htf2Bars?: Bar[],
  htfMap?: HtfMap,
): EngineResult {
  const n = bars.length;
  const highs = bars.map((b) => b.high);
  const lows = bars.map((b) => b.low);
  const closes = bars.map((b) => b.close);

  const atr5 = atr(highs, lows, closes, 5);
  const atr10 = atr(highs, lows, closes, 10);
  const atr14 = atr(highs, lows, closes, 14);
  const atr21 = atr(highs, lows, closes, 21);
  const atr66 = atr(highs, lows, closes, 66);
  const atr132 = atr(highs, lows, closes, 132);
  const atr264 = atr(highs, lows, closes, 264);
  const catr = closes.map(
    (_, i) =>
      (atr5[i]! +
        atr10[i]! +
        2.0 * atr21[i]! +
        3.0 * atr66[i]! +
        5.0 * atr132[i]! +
        8.0 * atr264[i]!) /
      20.0,
  );

  const ema21 = ema(closes, 21);
  const ema84 = ema(closes, 84);
  const ema200 = ema(closes, 200);

  const isLtf = tf === "5m" || tf === "15m";
  const is5m = tf === "5m";
  const is1h4h = tf === "1h" || tf === "4h";
  const is4hPlus = tf === "4h";

  const minRisk = is5m ? 0.0045 : 0.0048; // Crypto adaptive
  const maxE200 = 6.0;

  // Adaptive Auto Profile Resolution
  const useBalProf = is1h4h;
  const effExec = is5m ? "Confirmed Retrace Only" : "Hybrid A+ (Pre-Arrival + Confirmed)";
  const allowPre = effExec !== "Confirmed Retrace Only";
  const allowConf = true;

  const tp1R = useBalProf ? 0.55 : 0.45;
  const tp1W = useBalProf ? 0.58 : 0.6;
  const tp2R = 2.0;
  const slMult = 1.85;
  const htfFlrM = 0.45;
  const retraceP = 0.85;
  const beBuffer = 0.0006; // 0.06%

  const maxApr = useBalProf ? 1.25 : 1.24;
  const maxAtr5 = useBalProf ? 1.3 : 1.28;
  const maxAng = useBalProf ? 0.8 : 0.78;
  const bosStrict = !useBalProf;
  const rsiCap = 74.0;
  const minClrR = 0.45;
  const useHtfZ = true;
  const useMacd = true;

  const htf1Tf: KlineTf =
    tf === "5m" ? "15m" : tf === "15m" ? "1h" : tf === "1h" ? "4h" : "1d";
  const htf2Tf: KlineTf =
    tf === "5m" ? "1h" : tf === "15m" ? "4h" : tf === "1h" ? "1d" : "4d";

  const chartTfMs = TF_MS[tf];
  const h1Ms = TF_MS[htf1Tf];
  const h2Ms = TF_MS[htf2Tf];
  const dMs = TF_MS["1d"];

  const h1Src = htfMap?.[htf1Tf] ?? htfBars ?? [];
  const h2Src = htfMap?.[htf2Tf] ?? htf2Bars ?? [];
  const dSrc = htfMap?.["1d"] ?? (htf2Tf === "1d" ? h2Src : htf1Tf === "1d" ? h1Src : []);

  const h1Times = h1Src.map((b) => b.time);
  const h1Closes = h1Src.map((b) => b.close);
  const h1Highs = h1Src.map((b) => b.high);
  const h1Lows = h1Src.map((b) => b.low);
  const h1E21 = ema(h1Closes, 21);
  const h1AtrArr = atr(h1Highs, h1Lows, h1Closes, 14);
  const h1RsiArr = rsi(h1Closes, 14);
  const h1MacdArr = macd(h1Closes, 12, 26, 9).hist;
  const h1Zones = computeHtfZones(h1Src);

  const h2Times = h2Src.map((b) => b.time);
  const h2Closes = h2Src.map((b) => b.close);
  const h2Highs = h2Src.map((b) => b.high);
  const h2Lows = h2Src.map((b) => b.low);
  const h2E21 = ema(h2Closes, 21);
  const h2E55 = ema(h2Closes, 55);
  const h2AtrArr = atr(h2Highs, h2Lows, h2Closes, 14);
  const h2Zones = computeHtfZones(h2Src);

  const dTimes = dSrc.map((b) => b.time);
  const dCloses = dSrc.map((b) => b.close);
  const dE55 = ema(dCloses, 55);

  // Position & order state machine
  let openDir: -1 | 0 | 1 = 0;
  let openEntry = NaN;
  let openSl = NaN;
  let openTp1 = NaN;
  let openTp2 = NaN;
  let openTp1Hit = false;
  let lastFill = -9999;
  let lastRbr = -9999;

  let pendDir: -1 | 0 | 1 = 0;
  let pendLim = NaN;
  let pendSl = NaN;
  let pendTp1 = NaN;
  let pendTp2 = NaN;
  let pendAge = 0;
  let pendMaxW = 16;
  let pendTag = "";
  let pendBar = 0;
  let pendAtr = 0;

  let lastSwH = NaN;
  let lastSwL = NaN;
  const zones: TrackedZone[] = [];

  const signals: Signal[] = [];
  let lastBias: "LONG" | "SHORT" | "FLAT" = "FLAT";

  for (let i = 0; i < n; i++) {
    const bar = bars[i]!;
    const cAtr = catr[i]!;
    const rng = Math.max(bar.high - bar.low, 1e-10);
    const barCloseTime = bar.time + chartTfMs;

    const h1Idx = h1Times.length ? htfAtIndex(h1Times, barCloseTime, h1Ms) : -1;
    const h2Idx = h2Times.length ? htfAtIndex(h2Times, barCloseTime, h2Ms) : -1;
    const dIdx = dTimes.length ? htfAtIndex(dTimes, barCloseTime, dMs) : -1;

    const h1C = h1Idx >= 0 ? h1Closes[h1Idx]! : NaN;
    const h1E = h1Idx >= 0 ? h1E21[h1Idx]! : NaN;
    const h1EPrev = h1Idx >= 1 ? h1E21[h1Idx - 1]! : NaN;
    const h1Atr = h1Idx >= 0 ? h1AtrArr[h1Idx]! : NaN;
    const h1Rsi = h1Idx >= 0 ? h1RsiArr[h1Idx]! : NaN;
    const h1Macd = h1Idx >= 0 ? h1MacdArr[h1Idx]! : NaN;

    const h2C = h2Idx >= 0 ? h2Closes[h2Idx]! : NaN;
    const h2E = h2Idx >= 0 ? h2E21[h2Idx]! : NaN;
    const h2EPrev = h2Idx >= 1 ? h2E21[h2Idx - 1]! : NaN;
    const h2E5 = h2Idx >= 0 ? h2E55[h2Idx]! : NaN;
    const h2Atr = h2Idx >= 0 ? h2AtrArr[h2Idx]! : NaN;

    const dC = dIdx >= 0 ? dCloses[dIdx]! : NaN;
    const dE5 = dIdx >= 0 ? dE55[dIdx]! : NaN;

    const h1DemEx = h1Idx >= 0 ? h1Zones.demEx[h1Idx]! : NaN;
    const h1DemIn = h1Idx >= 0 ? h1Zones.demIn[h1Idx]! : NaN;
    const h1DemAt = h1Idx >= 0 ? h1Zones.demAt[h1Idx]! : NaN;
    const h1SupEx = h1Idx >= 0 ? h1Zones.supEx[h1Idx]! : NaN;
    const h1SupIn = h1Idx >= 0 ? h1Zones.supIn[h1Idx]! : NaN;
    const h1SupAt = h1Idx >= 0 ? h1Zones.supAt[h1Idx]! : NaN;

    const h2DemEx = h2Idx >= 0 ? h2Zones.demEx[h2Idx]! : NaN;
    const h2DemIn = h2Idx >= 0 ? h2Zones.demIn[h2Idx]! : NaN;
    const h2DemAt = h2Idx >= 0 ? h2Zones.demAt[h2Idx]! : NaN;
    const h2SupEx = h2Idx >= 0 ? h2Zones.supEx[h2Idx]! : NaN;
    const h2SupIn = h2Idx >= 0 ? h2Zones.supIn[h2Idx]! : NaN;
    const h2SupAt = h2Idx >= 0 ? h2Zones.supAt[h2Idx]! : NaN;

    const nearHtfZone = (dir: 1 | -1, pxLow: number, pxHigh: number) => {
      if (!isLtf || !useHtfZ) return true;
      let ok = false;
      if (is5m) {
        if (dir === 1 && Number.isFinite(h2DemEx)) {
          ok = pxLow <= h2DemIn + 0.45 * h2DemAt && pxHigh >= h2DemEx - 0.25 * h2DemAt;
        }
        if (dir === -1 && Number.isFinite(h2SupEx)) {
          ok = pxHigh >= h2SupIn - 0.45 * h2SupAt && pxLow <= h2SupEx + 0.25 * h2SupAt;
        }
      } else {
        if (dir === 1 && Number.isFinite(h1DemEx)) {
          ok = pxLow <= h1DemIn + 0.45 * h1DemAt && pxHigh >= h1DemEx - 0.25 * h1DemAt;
        }
        if (dir === 1 && !ok && Number.isFinite(h2DemEx)) {
          ok = pxLow <= h2DemIn + 0.45 * h2DemAt && pxHigh >= h2DemEx - 0.25 * h2DemAt;
        }
        if (dir === -1 && Number.isFinite(h1SupEx)) {
          ok = pxHigh >= h1SupIn - 0.45 * h1SupAt && pxLow <= h1SupEx + 0.25 * h1SupAt;
        }
        if (dir === -1 && !ok && Number.isFinite(h2SupEx)) {
          ok = pxHigh >= h2SupIn - 0.45 * h2SupAt && pxLow <= h2SupEx + 0.25 * h2SupAt;
        }
      }
      return ok;
    };

    const h1L =
      !Number.isFinite(h1E) || !Number.isFinite(h1EPrev)
        ? true
        : h1C >= h1E && h1E >= h1EPrev;
    const h1S =
      !Number.isFinite(h1E) || !Number.isFinite(h1EPrev)
        ? true
        : h1C <= h1E && h1E <= h1EPrev;
    const h2L =
      !Number.isFinite(h2E) || !Number.isFinite(h2EPrev)
        ? true
        : h2C >= h2E && h2E >= h2EPrev && (is4hPlus || !Number.isFinite(h2E5) || h2C >= h2E5);
    const h2S =
      !Number.isFinite(h2E) || !Number.isFinite(h2EPrev)
        ? true
        : h2C <= h2E && h2E <= h2EPrev && (is4hPlus || !Number.isFinite(h2E5) || h2C <= h2E5);
    const macroL = !isLtf || !Number.isFinite(dE5) ? true : dC >= dE5;
    const macroS = !isLtf || !Number.isFinite(dE5) ? true : dC <= dE5;

    const emaL =
      bar.close >= ema84[i]! && ema21[i]! >= ema84[i]! && bar.close >= ema200[i]!;
    const emaS =
      bar.close <= ema84[i]! && ema21[i]! <= ema84[i]! && bar.close <= ema200[i]!;

    const hasCatr = Number.isFinite(cAtr) && cAtr > 0;
    const aprR = atr264[i]! > 0 ? atr21[i]! / atr264[i]! : 1.0;
    const volOk =
      hasCatr &&
      atr5[i]! / cAtr <= maxAtr5 &&
      atr14[i]! / cAtr <= 1.38 &&
      aprR <= maxApr;
    const e200Ok =
      hasCatr && Number.isFinite(ema200[i]!) && Math.abs(bar.close - ema200[i]!) / cAtr <= maxE200;
    const htfFloor = isLtf
      ? htfFlrM *
        (is5m
          ? Number.isFinite(h2Atr)
            ? h2Atr
            : (hasCatr ? cAtr : 0) * 3.0
          : Number.isFinite(h1Atr)
            ? h1Atr
            : (hasCatr ? cAtr : 0) * 2.0)
      : 0.0;
    const macdL = !useMacd || is4hPlus || !Number.isFinite(h1Macd) ? true : h1Macd > 0;
    const macdS = !useMacd || is4hPlus || !Number.isFinite(h1Macd) ? true : h1Macd < 0;

    if (h1L && h2L) lastBias = "LONG";
    else if (h1S && h2S) lastBias = "SHORT";
    else lastBias = "FLAT";

    if (i < WARMUP || !hasCatr) continue;

    // 1. Manage Open Position
    if (openDir === 1) {
      if (bar.low <= openSl) {
        openDir = 0;
      } else {
        if (!openTp1Hit && bar.high >= openTp1) {
          openTp1Hit = true;
          openSl = openEntry * (1.0 + beBuffer);
        }
        if (bar.high >= openTp2) {
          openDir = 0;
        }
      }
    } else if (openDir === -1) {
      if (bar.high >= openSl) {
        openDir = 0;
      } else {
        if (!openTp1Hit && bar.low <= openTp1) {
          openTp1Hit = true;
          openSl = openEntry * (1.0 - beBuffer);
        }
        if (bar.low <= openTp2) {
          openDir = 0;
        }
      }
    }

    // 2. Manage Pending Limit Order
    if (pendDir !== 0 && openDir === 0) {
      pendAge += 1;
      const tpBefore =
        pendDir === 1
          ? bar.high >= pendTp1 && bar.low > pendLim
          : bar.low <= pendTp1 && bar.high < pendLim;
      const slBefore =
        pendDir === 1
          ? bar.low <= pendSl && bar.high < pendLim
          : bar.high >= pendSl && bar.low > pendLim;
      if (tpBefore || slBefore) {
        pendDir = 0;
      } else if (pendDir === 1 ? bar.low <= pendLim : bar.high >= pendLim) {
        lastFill = i;
        const fillPx =
          pendDir === 1 ? Math.min(bar.open, pendLim) : Math.max(bar.open, pendLim);
        const sd = pendDir === 1 ? fillPx - pendSl : pendSl - fillPx;
        const sameBarSl =
          (pendDir === 1 ? bar.low <= pendSl : bar.high >= pendSl) || sd <= 0;
        if (!sameBarSl) {
          openDir = pendDir;
          openEntry = fillPx;
          openSl = pendSl;
          openTp1 = pendDir === 1 ? fillPx + tp1R * sd : fillPx - tp1R * sd;
          openTp2 = pendDir === 1 ? fillPx + tp2R * sd : fillPx - tp2R * sd;
          openTp1Hit = false;
          signals.push({
            barIndex: i,
            barTime: bar.time,
            indicator: "ketex 2",
            side: pendDir === 1 ? "long" : "short",
            entry: pendLim,
            sl: pendSl,
            tp: pendTp2,
            rr: tp2R,
            atr: pendAtr,
            reason: `v6 ${pendTag} (${tf})`,
            tp1: pendTp1,
            tp1Frac: tp1W,
            beAtR: tp1R,
            beOffsetR: 0,
            beOffsetPct: beBuffer,
            cancelOnTp: true,
          });
        }
        pendDir = 0;
      } else {
        const blowOff =
          rng / cAtr >= 2.2 &&
          (pendDir === 1
            ? bar.close < bar.open && (bar.close - bar.low) / rng < 0.25
            : bar.close > bar.open && (bar.high - bar.close) / rng < 0.25);
        if (blowOff || pendAge >= pendMaxW) {
          pendDir = 0;
        }
      }
    }

    // 3. 7-Bar Swing Pivot Detection + Pre-Arrival BOS Origin
    if (i >= 6) {
      const h3 = highs[i - 3]!;
      const l3 = lows[i - 3]!;
      const isSwH =
        h3 > highs[i - 4]! &&
        h3 > highs[i - 5]! &&
        h3 > highs[i - 6]! &&
        h3 > highs[i - 2]! &&
        h3 > highs[i - 1]! &&
        h3 > bar.high;
      const isSwL =
        l3 < lows[i - 4]! &&
        l3 < lows[i - 5]! &&
        l3 < lows[i - 6]! &&
        l3 < lows[i - 2]! &&
        l3 < lows[i - 1]! &&
        l3 < bar.low;

      if (isSwH) {
        const bosS = Number.isFinite(lastSwL) && bar.close < lastSwL;
        lastSwH = h3;
        const inn = Math.max(
          Math.min(bars[i - 3]!.open, bars[i - 3]!.close),
          h3 - 0.55 * cAtr,
        );
        zones.push({
          dir: -1,
          ex: h3,
          inn,
          bar: i - 3,
          atr: cAtr,
          dep: false,
          pk: bar.low,
          pkb: i,
          tap: false,
          tb: -1,
          ext: h3,
          used: false,
        });
        if (
          allowPre &&
          !isLtf &&
          openDir === 0 &&
          pendDir === 0 &&
          i - lastFill >= 5 &&
          h1S &&
          h2S &&
          emaS &&
          volOk &&
          macdS &&
          e200Ok
        ) {
          if (
            (h3 - bar.close) / cAtr >= 1.75 &&
            bosS &&
            (!Number.isFinite(h1Rsi) || h1Rsi >= 100.0 - rsiCap)
          ) {
            const lim = h3 - 0.5 * (h3 - inn);
            const sl = h3 + Math.max(slMult * cAtr, htfFloor);
            const sd = sl - lim;
            if (sd / lim >= minRisk) {
              pendDir = -1;
              pendLim = lim;
              pendSl = sl;
              pendTp1 = lim - tp1R * sd;
              pendTp2 = lim - tp2R * sd;
              pendAge = 0;
              pendMaxW = 24;
              pendTag = "ORIG";
              pendBar = i;
              pendAtr = cAtr;
              zones[zones.length - 1]!.used = true;
            }
          }
        }
      }

      if (isSwL) {
        const bosL = Number.isFinite(lastSwH) && bar.close > lastSwH;
        lastSwL = l3;
        const inn = Math.min(
          Math.max(bars[i - 3]!.open, bars[i - 3]!.close),
          l3 + 0.55 * cAtr,
        );
        zones.push({
          dir: 1,
          ex: l3,
          inn,
          bar: i - 3,
          atr: cAtr,
          dep: false,
          pk: bar.high,
          pkb: i,
          tap: false,
          tb: -1,
          ext: l3,
          used: false,
        });
        if (
          allowPre &&
          !isLtf &&
          openDir === 0 &&
          pendDir === 0 &&
          i - lastFill >= 5 &&
          h1L &&
          h2L &&
          emaL &&
          volOk &&
          macdL &&
          e200Ok
        ) {
          if (
            (bar.close - l3) / cAtr >= 1.75 &&
            bosL &&
            (!Number.isFinite(h1Rsi) || h1Rsi <= rsiCap)
          ) {
            const lim = l3 + 0.5 * (inn - l3);
            const sl = l3 - Math.max(slMult * cAtr, htfFloor);
            const sd = lim - sl;
            if (sd / lim >= minRisk) {
              pendDir = 1;
              pendLim = lim;
              pendSl = sl;
              pendTp1 = lim + tp1R * sd;
              pendTp2 = lim + tp2R * sd;
              pendAge = 0;
              pendMaxW = 24;
              pendTag = "ORIG";
              pendBar = i;
              pendAtr = cAtr;
              zones[zones.length - 1]!.used = true;
            }
          }
        }
      }
    }

    // 4. Pre-Arrival BOS-Verified Compressed Base (RBR / DBD) Shibo Limit
    if (
      allowPre &&
      openDir === 0 &&
      pendDir === 0 &&
      i - lastFill >= 5 &&
      i - lastRbr >= 6 &&
      i >= 3
    ) {
      let bH = -Infinity;
      let bL = Infinity;
      for (let k = 1; k <= 3; k++) {
        bH = Math.max(bH, highs[i - k]!);
        bL = Math.min(bL, lows[i - k]!);
      }
      const bRng = bH - bL;
      const bodyI = Math.abs(bar.close - bar.open);
      if (bRng <= 1.05 * cAtr && bodyI >= 0.85 * cAtr && volOk && aprR <= 1.14 && e200Ok) {
        const bosOkL = !bosStrict || (Number.isFinite(lastSwH) && bar.close > lastSwH);
        const bosOkS = !bosStrict || (Number.isFinite(lastSwL) && bar.close < lastSwL);
        if (
          bar.close > bH &&
          bosOkL &&
          (bar.close - bar.low) / rng >= 0.68 &&
          emaL &&
          h1L &&
          h2L &&
          (macroL || isLtf) &&
          macdL &&
          (!Number.isFinite(h1Rsi) || h1Rsi <= rsiCap) &&
          nearHtfZone(1, bL, bar.close)
        ) {
          const lim = bL + 0.5 * bRng;
          const sl = bL - Math.max(slMult * cAtr, htfFloor);
          const sd = lim - sl;
          if (sd / lim >= minRisk) {
            pendDir = 1;
            pendLim = lim;
            pendSl = sl;
            pendTp1 = lim + tp1R * sd;
            pendTp2 = lim + tp2R * sd;
            pendAge = 0;
            pendMaxW = 14;
            pendTag = "RBR";
            lastRbr = i;
            pendBar = i;
            pendAtr = cAtr;
          }
        } else if (
          bar.close < bL &&
          bosOkS &&
          (bar.high - bar.close) / rng >= 0.68 &&
          emaS &&
          h1S &&
          h2S &&
          (macroS || isLtf) &&
          macdS &&
          (!Number.isFinite(h1Rsi) || h1Rsi >= 100.0 - rsiCap) &&
          nearHtfZone(-1, bar.close, bH)
        ) {
          const lim = bH - 0.5 * bRng;
          const sl = bH + Math.max(slMult * cAtr, htfFloor);
          const sd = sl - lim;
          if (sd / lim >= minRisk) {
            pendDir = -1;
            pendLim = lim;
            pendSl = sl;
            pendTp1 = lim - tp1R * sd;
            pendTp2 = lim - tp2R * sd;
            pendAge = 0;
            pendMaxW = 14;
            pendTag = "DBD";
            lastRbr = i;
            pendBar = i;
            pendAtr = cAtr;
          }
        }
      }
    }

    while (zones.length > 25) zones.shift();

    // 5. Confirmed Cover + Market Angle Limit Placement
    const canPlace = allowConf && i - lastFill >= 5 && openDir === 0 && pendDir === 0;
    const bullBar = bar.close > bar.open && (bar.close - bar.low) / rng >= 0.58;
    const bearBar = bar.close < bar.open && (bar.high - bar.close) / rng >= 0.58;
    let placed = false;

    for (let idx = zones.length - 1; idx >= 0; idx--) {
      const z = zones[idx]!;
      const expired =
        i - z.bar > 180 ||
        (z.dir === 1 && bar.close < z.ex - 0.4 * z.atr) ||
        (z.dir === -1 && bar.close > z.ex + 0.4 * z.atr);
      if (expired) {
        zones.splice(idx, 1);
        continue;
      }
      if (z.used || placed) continue;

      if (!z.dep) {
        if (
          (z.dir === 1 && bar.high >= z.ex + 1.5 * z.atr) ||
          (z.dir === -1 && bar.low <= z.ex - 1.5 * z.atr)
        ) {
          z.dep = true;
          z.pk = z.dir === 1 ? bar.high : bar.low;
          z.pkb = i;
        }
        continue;
      } else if (!z.tap) {
        if (z.dir === 1 && bar.high > z.pk) {
          z.pk = bar.high;
          z.pkb = i;
        }
        if (z.dir === -1 && bar.low < z.pk) {
          z.pk = bar.low;
          z.pkb = i;
        }
      }

      const ftc =
        z.dir === 1
          ? Math.max(z.inn, z.ex + 0.2 * z.atr)
          : Math.min(z.inn, z.ex - 0.2 * z.atr);
      if (
        (z.dir === 1 ? bar.low <= ftc : bar.high >= ftc) &&
        !z.tap &&
        i - z.bar >= 5
      ) {
        z.tap = true;
        z.tb = i;
        z.ext = z.dir === 1 ? bar.low : bar.high;
      }

      if (z.tap) {
        z.ext = z.dir === 1 ? Math.min(z.ext, bar.low) : Math.max(z.ext, bar.high);
        if (i - z.tb > 5) {
          z.used = true;
          continue;
        }
        const depSlope =
          Math.abs(z.pk - z.ex) / z.atr / Math.max(1, z.pkb - z.bar);
        const retSlope =
          Math.abs(z.pk - ftc) / z.atr / Math.max(1, z.tb - z.pkb);
        const ang = retSlope / Math.max(depSlope, 0.01);
        const sl =
          z.dir === 1
            ? Math.min(z.ex, z.ext) - Math.max(slMult * cAtr, htfFloor)
            : Math.max(z.ex, z.ext) + Math.max(slMult * cAtr, htfFloor);

        if (
          z.dir === 1 &&
          bar.close > ftc &&
          bullBar &&
          emaL &&
          h1L &&
          h2L &&
          (macroL || isLtf) &&
          macdL &&
          volOk &&
          e200Ok &&
          ang <= maxAng &&
          nearHtfZone(1, z.ext, bar.close) &&
          (!Number.isFinite(h1Rsi) || h1Rsi <= rsiCap) &&
          canPlace
        ) {
          const lim = bar.close - retraceP * (bar.close - z.ext);
          const sd = lim - sl;
          const clr =
            is4hPlus || minClrR <= 0 || !Number.isFinite(lastSwH) || lastSwH <= lim
              ? true
              : lastSwH - lim >= minClrR * sd;
          if (sd / lim >= minRisk && clr) {
            pendDir = 1;
            pendLim = lim;
            pendSl = sl;
            pendTp1 = lim + tp1R * sd;
            pendTp2 = lim + tp2R * sd;
            pendAge = 0;
            pendMaxW = 16;
            pendTag = "REJ";
            pendBar = i;
            pendAtr = cAtr;
            z.used = true;
            placed = true;
          }
        } else if (
          z.dir === -1 &&
          bar.close < ftc &&
          bearBar &&
          emaS &&
          h1S &&
          h2S &&
          (macroS || isLtf) &&
          macdS &&
          volOk &&
          e200Ok &&
          ang <= maxAng &&
          nearHtfZone(-1, bar.close, z.ext) &&
          (!Number.isFinite(h1Rsi) || h1Rsi >= 100.0 - rsiCap) &&
          canPlace
        ) {
          const lim = bar.close + retraceP * (z.ext - bar.close);
          const sd = sl - lim;
          const clr =
            is4hPlus || minClrR <= 0 || !Number.isFinite(lastSwL) || lastSwL >= lim
              ? true
              : lim - lastSwL >= minClrR * sd;
          if (sd / lim >= minRisk && clr) {
            pendDir = -1;
            pendLim = lim;
            pendSl = sl;
            pendTp1 = lim - tp1R * sd;
            pendTp2 = lim - tp2R * sd;
            pendAge = 0;
            pendMaxW = 16;
            pendTag = "REJ";
            pendBar = i;
            pendAtr = cAtr;
            z.used = true;
            placed = true;
          }
        }
      }
    }
  }

  const lastBar = bars[n - 1];
  const armedSetup: ArmedSetup | null =
    pendDir !== 0 &&
    openDir === 0 &&
    Number.isFinite(pendLim) &&
    pendBar >= WARMUP &&
    bars[pendBar]
      ? {
          indicator: "ketex 2",
          side: pendDir === 1 ? "long" : "short",
          entry: pendLim,
          sl: pendSl,
          tp: pendTp2,
          rr: tp2R,
          atr: pendAtr || catr[n - 1] || 0,
          armAge: pendAge,
          ftcWait: pendMaxW,
          armedBarIndex: pendBar,
          armedBarTime: bars[pendBar]!.time,
          reason: `v6 ${pendTag} (${tf})`,
          tp1: pendTp1,
          tp1Frac: tp1W,
          beAtR: tp1R,
          beOffsetR: 0,
          beOffsetPct: beBuffer,
          cancelOnTp: true,
        }
      : null;

  return {
    signals,
    lastAtr: catr[n - 1] ?? 0,
    lastClose: lastBar?.close ?? 0,
    lastBias,
    armed: armedSetup ? (armedSetup.side === "long" ? "LONG" : "SHORT") : null,
    armedSetup,
    armedSetups: armedSetup ? [armedSetup] : [],
  };
}
