import { adaptiveCatr, customAtr, ema, htfAtIndex } from "./math.ts";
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

/**
 * TREX Fractal Sniper Pro ("fractal limit 1.15R") — 1:1 port of TREX_Fractal_Limit_Pro_v5.txt.
 * Settlement-to-Main cover pivots with stop-hunt sweep + 1/3 Shibu + Last-Node Engulf
 * before arming a pre-arrival limit at 1.15R (BE @ +0.60R -> +0.10R).
 */
export function runFractal115Engine(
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

  const ltfCatr = adaptiveCatr(highs, lows, closes);
  const ema21 = ema(closes, 21);
  const ema50 = ema(closes, 50);
  const ema200 = ema(closes, 200);

  // Parameters matching script defaults & guides
  const legLookback = 30;
  const minLegAtr = 2.3;
  const awayMinAtr = 1.5;
  const shibuMin = 0.33;
  const requireStopHunt = true;
  const shMaxPatBars = 45;
  const maxSweepAtr = 1.8;
  const minBounceAtr = 0.6;
  const reqNodeEngulf = true;
  const needThird = true;

  const entryShiftAtr = 0.25;
  const slAtrMult = 2.0;
  const tpR = 1.15;
  const beAtR = 0.6;
  const beLockR = 0.1;
  const minReadyPatBars = 2.0;
  const blockBuildup = true;
  const maxNearPatBars = 4;
  const maxEma50Dist = 3.5;
  const maxOrderBars = 800;
  const feePct = 0.03;
  const cooldownBars = 2;

  const autoMinStopPct =
    tf === "5m" ? 0.14 : tf === "15m" ? 0.16 : tf === "1h" ? 0.25 : 0.35;

  // Non-repainting 4-Tier Fractal Timeframe Mapping
  const tfPat: KlineTf =
    tf === "5m" ? "30m" : tf === "15m" ? "1h" : tf === "1h" ? "4h" : "1d";
  const tfStr: KlineTf =
    tf === "5m" ? "2h" : tf === "15m" ? "4h" : tf === "1h" ? "1d" : "1w";
  const tfMac: KlineTf =
    tf === "5m" ? "4h" : tf === "15m" ? "1d" : tf === "1h" ? "3d" : "1w";
  const patMult = tf === "5m" ? 6 : 4;

  const patMs = TF_MS[tfPat];
  const strMs = TF_MS[tfStr];
  const macMs = TF_MS[tfMac];

  const pSrc = htfMap?.[tfPat] ?? htfBars ?? [];
  const sSrc = htfMap?.[tfStr] ?? htf2Bars ?? [];
  const mSrc = htfMap?.[tfMac] ?? [];

  const pTimes = pSrc.map((b) => b.time);
  const pHighs = pSrc.map((b) => b.high);
  const pLows = pSrc.map((b) => b.low);
  const pCloses = pSrc.map((b) => b.close);
  const pCatrArr = adaptiveCatr(pHighs, pLows, pCloses);
  const pEma21 = ema(pCloses, 21);
  const pEma50 = ema(pCloses, 50);

  const sTimes = sSrc.map((b) => b.time);
  const sCloses = sSrc.map((b) => b.close);
  const sEma21 = ema(sCloses, 21);
  const sEma50 = ema(sCloses, 50);

  const mTimes = mSrc.map((b) => b.time);
  const mCloses = mSrc.map((b) => b.close);
  const mEma21 = ema(mCloses, 21);
  const mEma50 = ema(mCloses, 50);

  // Pattern-TF pivot tracking
  let lastPatIdx = -1;
  let patSeq = 0;
  const patHighArr: number[] = [];
  const patHighSeq: number[] = [];
  const patLowArr: number[] = [];
  const patLowSeq: number[] = [];
  const pHisHi: number[] = [];
  const pHisLo: number[] = [];

  const checkSweptLow = (curLow: number, curA: number) => {
    if (!requireStopHunt) return true;
    const hisLen = pHisHi.length;
    if (patLowArr.length === 0 || hisLen === 0) return false;
    for (let idx = patLowArr.length - 1; idx >= 0; idx--) {
      const pPx = patLowArr[idx]!;
      const pSq = patLowSeq[idx]!;
      const ageP = patSeq - 1 - pSq;
      const swp = pPx - curLow;
      if (swp >= 0 && swp <= maxSweepAtr * curA && ageP >= 3 && ageP <= shMaxPatBars) {
        const startOff = Math.max(0, hisLen - 1 - ageP);
        let bMx = curLow;
        for (let m = startOff; m <= hisLen - 2; m++) {
          bMx = Math.max(bMx, pHisHi[m]!);
        }
        if (bMx - pPx >= minBounceAtr * curA) return true;
      }
    }
    return false;
  };

  const checkSweptHigh = (curHigh: number, curA: number) => {
    if (!requireStopHunt) return true;
    const hisLen = pHisLo.length;
    if (patHighArr.length === 0 || hisLen === 0) return false;
    for (let idx = patHighArr.length - 1; idx >= 0; idx--) {
      const pPx = patHighArr[idx]!;
      const pSq = patHighSeq[idx]!;
      const ageP = patSeq - 1 - pSq;
      const swp = curHigh - pPx;
      if (swp >= 0 && swp <= maxSweepAtr * curA && ageP >= 3 && ageP <= shMaxPatBars) {
        const startOff = Math.max(0, hisLen - 1 - ageP);
        let bMn = curHigh;
        for (let m = startOff; m <= hisLen - 2; m++) {
          bMn = Math.min(bMn, pHisLo[m]!);
        }
        if (pPx - bMn >= minBounceAtr * curA) return true;
      }
    }
    return false;
  };

  // State machine matching Pine vars
  let pendEntry = NaN;
  let pendSl = NaN;
  let pendTp = NaN;
  let pendRef = NaN;
  let pendLeg = 0;
  let pendLastNode = NaN;
  let pendPatA = NaN;
  let pendAway = 0;
  let pendMaxAw = 0;
  let pendEngulfed = false;
  let pendNearCnt = 0;
  let pendReady = false;
  let pendReadyBar = 0;
  let pendFillable = false;
  let pendArmBar = -1;
  let pendDir: -1 | 0 | 1 = 0;
  let pendStart = 0;
  let lastFill = -9999;

  const swingWindow = legLookback * patMult;
  const signals: Signal[] = [];
  let lastBias: "LONG" | "SHORT" | "FLAT" = "FLAT";

  for (let i = 0; i < n; i++) {
    const bar = bars[i]!;

    // Closed HTF lookups matching Pine request.security(..., [1], lookahead_on)
    const pIdx = htfAtIndex(pTimes, bar.time, patMs);
    const sIdx = htfAtIndex(sTimes, bar.time, strMs);
    const mIdx = htfAtIndex(mTimes, bar.time, macMs);

    const newPatBar = pIdx >= 0 && pIdx !== lastPatIdx;
    if (newPatBar) {
      lastPatIdx = pIdx;
      patSeq += 1;
      pHisHi.push(pSrc[pIdx]!.high);
      pHisLo.push(pSrc[pIdx]!.low);
      if (pHisHi.length > 120) {
        pHisHi.shift();
        pHisLo.shift();
      }
    }

    const pEma21V = pIdx >= 0 ? pEma21[pIdx]! : NaN;
    const pEma21P3 = pIdx >= 3 ? pEma21[pIdx - 3]! : NaN;
    const pEma50V = pIdx >= 0 ? pEma50[pIdx]! : NaN;
    const pClose = pIdx >= 0 ? pSrc[pIdx]!.close : NaN;

    const sClose = sIdx >= 0 ? sSrc[sIdx]!.close : NaN;
    const sEma21V = sIdx >= 0 ? sEma21[sIdx]! : NaN;
    const sEma50V = sIdx >= 0 ? sEma50[sIdx]! : NaN;

    const mClose = mIdx >= 0 ? mSrc[mIdx]!.close : NaN;
    const mEma21V = mIdx >= 0 ? mEma21[mIdx]! : NaN;
    const mEma21P2 = mIdx >= 2 ? mEma21[mIdx - 2]! : NaN;
    const mEma50V = mIdx >= 0 ? mEma50[mIdx]! : NaN;

    const patLongOk =
      Number.isFinite(pEma50V) &&
      pClose > pEma50V &&
      pEma21V > pEma50V &&
      (Number.isFinite(pEma21P3) ? pEma21V > pEma21P3 : true);
    const patShortOk =
      Number.isFinite(pEma50V) &&
      pClose < pEma50V &&
      pEma21V < pEma50V &&
      (Number.isFinite(pEma21P3) ? pEma21V < pEma21P3 : true);

    const strLongOk = !Number.isFinite(sEma50V)
      ? !Number.isFinite(sEma21V) || sClose > sEma21V
      : sClose > sEma50V && sEma21V > sEma50V;
    const strShortOk = !Number.isFinite(sEma50V)
      ? !Number.isFinite(sEma21V) || sClose < sEma21V
      : sClose < sEma50V && sEma21V < sEma50V;

    const macLongOk =
      !Number.isFinite(mEma21V) ||
      (mClose > mEma21V &&
        (!Number.isFinite(mEma50V) || mEma21V >= mEma50V) &&
        (!Number.isFinite(mEma21P2) || mEma21V > mEma21P2));
    const macShortOk =
      !Number.isFinite(mEma21V) ||
      (mClose < mEma21V &&
        (!Number.isFinite(mEma50V) || mEma21V <= mEma50V) &&
        (!Number.isFinite(mEma21P2) || mEma21V < mEma21P2));

    const chtLongOk =
      Number.isFinite(ema200[i]!) &&
      bar.close > ema200[i]! &&
      ema50[i]! > ema200[i]! &&
      ema21[i]! >= ema50[i]!;
    const chtShortOk =
      Number.isFinite(ema200[i]!) &&
      bar.close < ema200[i]! &&
      ema50[i]! < ema200[i]! &&
      ema21[i]! <= ema50[i]!;

    const htfLongOk = patLongOk && strLongOk && macLongOk && chtLongOk;
    const htfShortOk = patShortOk && strShortOk && macShortOk && chtShortOk;
    if (htfLongOk) lastBias = "LONG";
    else if (htfShortOk) lastBias = "SHORT";
    else lastBias = "FLAT";

    // Step A: Evaluate EXISTING Pending Limit Order BEFORE arming new one
    if (Number.isFinite(pendEntry) && pendDir !== 0) {
      const maxLife = Math.min(maxOrderBars, patMult * 75);
      if (i - pendStart > maxLife) {
        pendEntry = NaN;
        pendDir = 0;
        pendFillable = false;
        pendArmBar = -1;
      } else if (!pendReady) {
        pendMaxAw = Math.max(
          pendMaxAw,
          pendDir === 1 ? bar.high - pendRef : pendRef - bar.low,
        );
        const brokenEarly =
          pendDir === 1 ? bar.close < pendSl : bar.close > pendSl;
        if (brokenEarly) {
          pendEntry = NaN;
          pendDir = 0;
          pendFillable = false;
          pendArmBar = -1;
        } else {
          if (
            pendMaxAw >= shibuMin * pendLeg &&
            (!reqNodeEngulf ||
              (pendDir === 1 ? bar.close > pendLastNode : bar.close < pendLastNode))
          ) {
            pendEngulfed = true;
          }
          const clearedEntry =
            pendDir === 1
              ? bar.close > pendEntry + 0.25 * pendPatA
              : bar.close < pendEntry - 0.25 * pendPatA;
          if (pendMaxAw >= pendAway && pendEngulfed && clearedEntry) {
            pendReady = true;
            pendReadyBar = i;
          }
        }
      } else {
        const nearEntry =
          pendDir === 1
            ? bar.low <= pendEntry + 0.6 * pendPatA &&
              bar.low > pendEntry &&
              bar.high < pendEntry + 1.5 * pendPatA
            : bar.high >= pendEntry - 0.6 * pendPatA &&
              bar.high < pendEntry &&
              bar.low > pendEntry - 1.5 * pendPatA;
        if (nearEntry) {
          pendNearCnt += 1;
        } else if (
          pendDir === 1
            ? bar.close > pendEntry + 1.8 * pendPatA
            : bar.close < pendEntry - 1.8 * pendPatA
        ) {
          pendNearCnt = 0;
        }

        const inv = pendDir === 1 ? bar.low <= pendSl : bar.high >= pendSl;
        const tag = pendDir === 1 ? bar.low <= pendEntry : bar.high >= pendEntry;
        const trendOk = pendDir === 1 ? htfLongOk : htfShortOk;
        const buildupOk =
          !blockBuildup || pendNearCnt < patMult * maxNearPatBars;
        const readyAgeOk =
          i - pendReadyBar >= Math.round(patMult * minReadyPatBars);
        const proxOk =
          maxEma50Dist <= 0 ||
          (Number.isFinite(pEma50V) &&
            Math.abs(pendEntry - pEma50V) / Math.max(pendPatA, 1e-10) <=
              maxEma50Dist);

        const cooldownOk = i - lastFill >= cooldownBars;

        if (
          tag &&
          !inv &&
          trendOk &&
          buildupOk &&
          readyAgeOk &&
          proxOk &&
          cooldownOk
        ) {
          lastFill = i;
          if (i >= WARMUP) {
            signals.push({
              barIndex: i,
              barTime: bar.time,
              indicator: "fractal limit 1.15R",
              side: pendDir === 1 ? "long" : "short",
              entry: pendEntry,
              sl: pendSl,
              tp: pendTp,
              rr: tpR,
              atr: pendPatA,
              reason: `Fractal Sweep Shibu (${tf})`,
              beAtR,
              beOffsetR: beLockR,
            });
          }
          pendEntry = NaN;
          pendDir = 0;
          pendFillable = false;
          pendArmBar = -1;
        } else if (inv || tag) {
          pendEntry = NaN;
          pendDir = 0;
          pendFillable = false;
          pendArmBar = -1;
        } else {
          const fillableNow =
            trendOk && buildupOk && readyAgeOk && proxOk && cooldownOk;
          if (fillableNow) {
            if (!pendFillable || pendArmBar < 0) pendArmBar = i;
            pendFillable = true;
          } else {
            pendFillable = false;
            pendArmBar = -1;
          }
        }
      }
    }

    // Step B: Pattern-TF Settlement-to-Main Cover Pivot Detection
    if (newPatBar && pIdx >= 1) {
      const p1 = pSrc[pIdx]!;
      const p2 = pSrc[pIdx - 1]!;
      const pCatr2 = pCatrArr[pIdx - 1]!;
      if (Number.isFinite(pCatr2) && pCatr2 > 0) {
        const pRng = Math.max(p1.high - p1.low, 1e-10);
        const pRng2 = Math.max(p2.high - p2.low, 1e-10);
        const pBody2 = Math.abs(p2.close - p2.open);
        const pUp2 = p2.high - Math.max(p2.close, p2.open);
        const pDn2 = Math.min(p2.close, p2.open) - p2.low;

        const pIsMasterDn =
          pRng2 / pCatr2 >= 0.8 &&
          pRng2 / pCatr2 <= 1.2 &&
          p2.close < p2.open &&
          (pBody2 / pRng2 >= 0.75 || pUp2 / pRng2 >= 0.75 || pDn2 / pRng2 >= 0.75);
        const pIsMasterUp =
          pRng2 / pCatr2 >= 0.8 &&
          pRng2 / pCatr2 <= 1.2 &&
          p2.close > p2.open &&
          (pBody2 / pRng2 >= 0.75 || pUp2 / pRng2 >= 0.75 || pDn2 / pRng2 >= 0.75);
        const pIsLong2 = pRng2 / pCatr2 >= 1.2;

        const lineBull = pIsMasterDn
          ? p2.high
          : pIsLong2
            ? p2.low + pCatr2
            : NaN;
        const lineBear = pIsMasterUp
          ? p2.low
          : pIsLong2
            ? p2.high - pCatr2
            : NaN;

        const rawBullPivot =
          Number.isFinite(lineBull) &&
          p1.close > lineBull &&
          (!needThird || p1.close >= p1.high - pRng / 3.0);
        const rawBearPivot =
          Number.isFinite(lineBear) &&
          p1.close < lineBear &&
          (!needThird || p1.close <= p1.low + pRng / 3.0);

        let pSwingHi = -Infinity;
        let pSwingLo = Infinity;
        const swStart = Math.max(0, i - swingWindow + 1);
        for (let k = swStart; k <= i; k++) {
          if (highs[k]! > pSwingHi) pSwingHi = highs[k]!;
          if (lows[k]! < pSwingLo) pSwingLo = lows[k]!;
        }

        const prevHigh3 = pIdx >= 2 ? pSrc[pIdx - 2]!.high : p2.high;
        const prevLow3 = pIdx >= 2 ? pSrc[pIdx - 2]!.low : p2.low;

        if (rawBullPivot) {
          const sweptL = checkSweptLow(p2.low, pCatr2);
          patLowArr.push(p2.low);
          patLowSeq.push(patSeq - 1);
          if (patLowArr.length > 25) {
            patLowArr.shift();
            patLowSeq.shift();
          }
          const bullLeg = pSwingHi - p2.low;
          if (sweptL && bullLeg >= minLegAtr * pCatr2) {
            const e = p2.low - entryShiftAtr * pCatr2;
            const s = p2.low - slAtrMult * pCatr2;
            const d = Math.abs(e - s);
            const sp = (d / Math.max(e, 1e-10)) * 100.0;
            const fr = feePct / Math.max(sp, 1e-6);
            if (sp >= autoMinStopPct && tpR - fr >= 0.92) {
              pendEntry = e;
              pendSl = s;
              pendTp = e + tpR * d;
              pendRef = p2.low;
              pendLeg = bullLeg;
              pendLastNode = Math.max(p2.high, prevHigh3);
              pendPatA = pCatr2;
              pendAway = awayMinAtr * pCatr2;
              pendMaxAw = 0;
              pendEngulfed = false;
              pendNearCnt = 0;
              pendReady = false;
              pendReadyBar = i;
              pendFillable = false;
              pendArmBar = -1;
              pendDir = 1;
              pendStart = i;
            }
          }
        }

        if (rawBearPivot) {
          const sweptH = checkSweptHigh(p2.high, pCatr2);
          patHighArr.push(p2.high);
          patHighSeq.push(patSeq - 1);
          if (patHighArr.length > 25) {
            patHighArr.shift();
            patHighSeq.shift();
          }
          const bearLeg = p2.high - pSwingLo;
          if (sweptH && bearLeg >= minLegAtr * pCatr2) {
            const e = p2.high + entryShiftAtr * pCatr2;
            const s = p2.high + slAtrMult * pCatr2;
            const d = Math.abs(e - s);
            const sp = (d / Math.max(e, 1e-10)) * 100.0;
            const fr = feePct / Math.max(sp, 1e-6);
            if (sp >= autoMinStopPct && tpR - fr >= 0.92) {
              pendEntry = e;
              pendSl = s;
              pendTp = e - tpR * d;
              pendRef = p2.high;
              pendLeg = bearLeg;
              pendLastNode = Math.min(p2.low, prevLow3);
              pendPatA = pCatr2;
              pendAway = awayMinAtr * pCatr2;
              pendMaxAw = 0;
              pendEngulfed = false;
              pendNearCnt = 0;
              pendReady = false;
              pendReadyBar = i;
              pendFillable = false;
              pendArmBar = -1;
              pendDir = -1;
              pendStart = i;
            }
          }
        }
      }
    }
  }

  const lastBar = bars[n - 1];
  const fallbackCatr = customAtr(highs, lows, closes);
  const lastCatrVal = ltfCatr[n - 1];
  const lastAtrOut = Number.isFinite(lastCatrVal)
    ? lastCatrVal
    : fallbackCatr[n - 1] ?? 0;

  // Arm only when Shibu/Engulf completed AND all Pine fill gates currently pass
  const maxLifeLast = Math.min(maxOrderBars, patMult * 75);
  const armedSetup: ArmedSetup | null =
    Number.isFinite(pendEntry) &&
    pendDir !== 0 &&
    pendReady &&
    pendFillable &&
    pendArmBar >= WARMUP &&
    bars[pendArmBar]
      ? {
          indicator: "fractal limit 1.15R",
          side: pendDir === 1 ? "long" : "short",
          entry: pendEntry,
          sl: pendSl,
          tp: pendTp,
          rr: tpR,
          atr: Number.isFinite(pendPatA) ? pendPatA : lastAtrOut,
          armAge: Math.max(0, n - 1 - pendArmBar),
          ftcWait: Math.max(1, maxLifeLast - (pendArmBar - pendStart)),
          armedBarIndex: pendArmBar,
          armedBarTime: bars[pendArmBar]!.time,
          reason: `Fractal Sweep Shibu (${tf})`,
          beAtR,
          beOffsetR: beLockR,
        }
      : null;

  return {
    signals,
    lastAtr: lastAtrOut,
    lastClose: lastBar?.close ?? 0,
    lastBias,
    armed: armedSetup ? (armedSetup.side === "long" ? "LONG" : "SHORT") : null,
    armedSetup,
    armedSetups: armedSetup ? [armedSetup] : [],
  };
}
