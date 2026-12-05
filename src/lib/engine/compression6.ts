import { atr, ema, htfAtIndex, stdev, trueRange } from "./math.ts";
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
 * T-Rex Compression Limit v6.0 ("عن ورژن 6") — 1:1 port of شکست.txt.
 * Auto Adaptive (Timeframe Smart):
 * - 5m/15m -> Sniper 90 (2.00R, BE +0.54R -> max(+0.25R, feeR + 0.14R), runaway 2.0R)
 * - 1h/4h  -> Balanced Pro (1.90R, BE +0.54R -> max(+0.24R, feeR + 0.14R), runaway 2.3R)
 */
export function runCompression6Engine(
  bars: Bar[],
  tf: Timeframe,
  htfBars?: Bar[],
  htf2Bars?: Bar[],
  htfMap?: HtfMap,
): EngineResult {
  const n = bars.length;
  const opens = bars.map((b) => b.open);
  const highs = bars.map((b) => b.high);
  const lows = bars.map((b) => b.low);
  const closes = bars.map((b) => b.close);
  const trArr = trueRange(highs, lows, closes);

  const atr5 = atr(highs, lows, closes, 5);
  const atr10 = atr(highs, lows, closes, 10);
  const atr20 = atr(highs, lows, closes, 20);
  const atr55 = atr(highs, lows, closes, 55);
  const atr264 = atr(highs, lows, closes, 264);
  const ema20 = ema(closes, 20);
  const ema50 = ema(closes, 50);
  const ema200 = ema(closes, 200);
  const bbStd = stdev(closes, 20);

  // Adaptive TF parameters
  const is5m = tf === "5m";
  const isLowTF = tf === "5m" || tf === "15m";
  const isSniper = isLowTF;

  const effRR = isLowTF ? 2.0 : 1.9;
  const effBeTrig = 0.54;
  const effBeLock = isLowTF ? 0.25 : 0.24;
  const rtFeePct = 0.0008; // 0.08%
  const beFeeMinLockR = 0.14;
  const effEntryMix = 0.15;
  const effMinStep = isSniper ? 4 : 3;
  const effPatSlpMin = isSniper ? 0.2 : 0.18;
  const effStrSlpMin = isSniper ? 0.06 : 0.05;
  const effCancelB = isSniper ? 0.6 : 0.62;
  const effCancel2B = isSniper ? 0.88 : 0.9;
  const effMaxReg = isLowTF ? 1.06 : 1.07;
  const effMaxPatReg = isSniper ? 1.06 : 1.07;
  const effShortExh = isSniper ? 1.34 : 1.36;
  const effMaxAng = isLowTF ? 27.0 : 28.0;
  const effMaxHt = isLowTF ? 2.3 : 2.35;
  const effSlBuf = isLowTF ? 0.9 : 0.85;
  const effSlFlr = isLowTF ? 1.95 : 1.85;
  const maxDirWick = 0.28;
  const limitExpBar = 22;

  const bScale = is5m ? 4 : tf === "15m" ? 2 : 1;
  const runawayR = isLowTF ? 2.0 : 2.3;
  const tfFloor = is5m ? 0.0032 : tf === "15m" ? 0.0022 : 0.0018;
  const minRiskPct = Math.max(tfFloor, rtFeePct * 4.0);

  // HTF chain (4x / 16x / 64x)
  const tfPat: KlineTf =
    tf === "5m" ? "20m" : tf === "15m" ? "1h" : tf === "1h" ? "4h" : "16h";
  const tfStr: KlineTf =
    tf === "5m" ? "80m" : tf === "15m" ? "4h" : tf === "1h" ? "16h" : "3d";
  const tfMac: KlineTf =
    tf === "5m" ? "5h" : tf === "15m" ? "16h" : tf === "1h" ? "3d" : "1w";

  const chartTfMs = TF_MS[tf];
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
  const pE20 = ema(pCloses, 20);
  const pE50 = ema(pCloses, 50);
  const pA14 = atr(pHighs, pLows, pCloses, 14);
  const pA55 = atr(pHighs, pLows, pCloses, 55);

  const sTimes = sSrc.map((b) => b.time);
  const sHighs = sSrc.map((b) => b.high);
  const sLows = sSrc.map((b) => b.low);
  const sCloses = sSrc.map((b) => b.close);
  const sE20 = ema(sCloses, 20);
  const sA55 = atr(sHighs, sLows, sCloses, 55);

  const mTimes = mSrc.map((b) => b.time);
  const mCloses = mSrc.map((b) => b.close);
  const mE20 = ema(mCloses, 20);

  const isZt = (idx: number) => {
    const zr = Math.max(highs[idx]! - lows[idx]!, 1e-8);
    const zb = Math.abs(closes[idx]! - opens[idx]!) / zr;
    return zb <= 0.4 && zr <= Math.max(atr55[idx] ?? 0, 1e-8);
  };

  const findBase = (barIdx: number, offset: number) => {
    const curA55 = atr55[barIdx]!;
    const effAtr = Number.isFinite(curA55) ? curA55 * Math.sqrt(bScale) : NaN;
    if (!Number.isFinite(effAtr) || effAtr <= 0) {
      return { len: 0, h: NaN, l: NaN };
    }
    const stepMin = is5m ? Math.max(effMinStep, 4) : effMinStep;
    for (let step = stepMin; step <= 9; step++) {
      const bl = step * bScale;
      if (barIdx <= bl + offset + 14) continue;
      let bH = highs[barIdx - offset]!;
      let bL = lows[barIdx - offset]!;
      let comp = 0;
      let sq = 0;
      let sumTr = 0;
      let ztCnt = 0;
      for (let k = 0; k < bl; k++) {
        const idx = barIdx - (offset + k);
        if (highs[idx]! > bH) bH = highs[idx]!;
        if (lows[idx]! < bL) bL = lows[idx]!;
        sumTr += trArr[idx]!;
        if (atr55[idx]! > 0 && atr10[idx]! / atr55[idx]! <= 0.95) comp += 1;
        const kcH = 1.5 * atr20[idx]!;
        const bbH = 2.0 * bbStd[idx]!;
        if (kcH > 0 && bbH <= 1.18 * kcH) sq += 1;
        if (isZt(idx)) ztCnt += 1;
      }
      const ht = (bH - bL) / effAtr;
      const avgTrR = curA55 > 0 ? sumTr / bl / curA55 : 99;
      const a55Off = atr55[barIdx - offset]!;
      const ang =
        (Math.atan(
          (Math.abs(closes[barIdx - offset]! - closes[barIdx - (offset + bl)]!) /
            Math.max(bl * a55Off, 1e-8)) *
            2.2,
        ) *
          180) /
        Math.PI;
      const sqOk = sq / bl >= 0.4 || avgTrR <= 0.9;
      if (
        ht >= 0.45 &&
        ht <= effMaxHt &&
        comp >= Math.max(2, Math.floor(bl / 2)) &&
        sqOk &&
        ang <= effMaxAng &&
        ztCnt >= 1
      ) {
        return { len: bl, h: bH, l: bL };
      }
    }
    return { len: 0, h: NaN, l: NaN };
  };

  // State machine (0=idle, 1=acceptance, 2=resting limit, 3=in trade)
  let state: 0 | 1 | 2 | 3 = 0;
  let dir: 1 | -1 = 1;
  let candAge = 0;
  let brkLvl = NaN;
  let limE = NaN;
  let limSl = NaN;
  let limTp = NaN;
  let limRisk = NaN;
  let limExp = 0;
  let limPlacedBar = 0;
  let limAtr = 0;
  let beMoved = false;
  let maxFavR = 0;
  let lastZone = NaN;

  const signals: Signal[] = [];
  let lastBias: "LONG" | "SHORT" | "FLAT" = "FLAT";

  for (let i = 0; i < n; i++) {
    const bar = bars[i]!;
    const barCloseTime = bar.time + chartTfMs;
    const a55 = atr55[i]!;
    const a264 = atr264[i]!;
    const effAtrUnit = Number.isFinite(a55) ? a55 * Math.sqrt(bScale) : NaN;

    const pIdx = pTimes.length ? htfAtIndex(pTimes, barCloseTime, patMs) : -1;
    const sIdx = sTimes.length ? htfAtIndex(sTimes, barCloseTime, strMs) : -1;
    const mIdx = mTimes.length ? htfAtIndex(mTimes, barCloseTime, macMs) : -1;

    const patC = pIdx >= 0 ? pCloses[pIdx]! : NaN;
    const patE20V = pIdx >= 0 ? pE20[pIdx]! : NaN;
    const patE20_5 = pIdx >= 5 ? pE20[pIdx - 5]! : NaN;
    const patE50V = pIdx >= 0 ? pE50[pIdx]! : NaN;
    const patA14V = pIdx >= 0 ? pA14[pIdx]! : NaN;
    const patA55V = pIdx >= 0 ? pA55[pIdx]! : NaN;

    const strC = sIdx >= 0 ? sCloses[sIdx]! : NaN;
    const strE20V = sIdx >= 0 ? sE20[sIdx]! : NaN;
    const strE20_4 = sIdx >= 4 ? sE20[sIdx - 4]! : NaN;
    const strA55V = sIdx >= 0 ? sA55[sIdx]! : NaN;

    const macC = mIdx >= 0 ? mCloses[mIdx]! : NaN;
    const macE20V = mIdx >= 0 ? mE20[mIdx]! : NaN;

    const regRatio = a264 > 0 ? a55 / a264 : 1.0;
    const patRegRatio = patA55V > 0 ? patA14V / patA55V : 1.0;
    const shortExh = i >= 1 && a55 > 0 ? atr5[i - 1]! / a55 : 1.0;
    const regimeOk =
      Number.isFinite(a55) &&
      a55 > 0 &&
      regRatio <= effMaxReg &&
      patRegRatio <= effMaxPatReg &&
      shortExh <= effShortExh;
    const distOk =
      a55 > 0 &&
      Number.isFinite(ema50[i]!) &&
      Math.abs(bar.close - ema50[i]!) / a55 <= 2.8;

    const patSlope =
      patA55V > 0 && Number.isFinite(patE20V) && Number.isFinite(patE20_5)
        ? (patE20V - patE20_5) / patA55V
        : 0.0;
    const strSlope =
      strA55V > 0 && Number.isFinite(strE20V) && Number.isFinite(strE20_4)
        ? (strE20V - strE20_4) / strA55V
        : 0.0;
    const reqPatSlope = is5m ? Math.max(effPatSlpMin, 0.25) : effPatSlpMin;

    const needMac = tf !== "4h";
    const macOkL = !needMac || !Number.isFinite(macE20V) || macC > macE20V;
    const macOkS = !needMac || !Number.isFinite(macE20V) || macC < macE20V;

    const bullMtf =
      Number.isFinite(ema200[i]!) &&
      bar.close > ema20[i]! &&
      ema20[i]! > ema50[i]! &&
      bar.close > ema200[i]! &&
      (!Number.isFinite(patE50V) ||
        (patC > patE20V && patSlope >= reqPatSlope && patE20V > patE50V)) &&
      (!Number.isFinite(strE20V) || (strC > strE20V && strSlope >= effStrSlpMin)) &&
      macOkL;

    const bearMtf =
      Number.isFinite(ema200[i]!) &&
      bar.close < ema20[i]! &&
      ema20[i]! < ema50[i]! &&
      bar.close < ema200[i]! &&
      (!Number.isFinite(patE50V) ||
        (patC < patE20V && -patSlope >= reqPatSlope && patE20V < patE50V)) &&
      (!Number.isFinite(strE20V) || (strC < strE20V && -strSlope >= effStrSlpMin)) &&
      macOkS;

    if (bullMtf) lastBias = "LONG";
    else if (bearMtf) lastBias = "SHORT";
    else lastBias = "FLAT";

    if (i < WARMUP || !Number.isFinite(effAtrUnit) || effAtrUnit <= 0) continue;

    // 5. Base & breakout
    const base = findBase(i, 1);
    const hasBase = base.len > 0;
    const swBars = 12 * bScale;
    let swH = -Infinity;
    let swL = Infinity;
    for (let k = 1; k <= swBars && i - k >= 0; k++) {
      if (highs[i - k]! > swH) swH = highs[i - k]!;
      if (lows[i - k]! < swL) swL = lows[i - k]!;
    }
    const rng = Math.max(bar.high - bar.low, 1e-8);
    const bodyR = Math.abs(bar.close - bar.open) / rng;
    const bullWick = (bar.high - bar.close) / rng;
    const bearWick = (bar.close - bar.low) / rng;

    let preH = NaN;
    let preL = NaN;
    if (hasBase && i >= base.len + 12) {
      preH = -Infinity;
      preL = Infinity;
      for (let k = 0; k < 11; k++) {
        const idx = i - (base.len + 2 + k);
        if (highs[idx]! > preH) preH = highs[idx]!;
        if (lows[idx]! < preL) preL = lows[idx]!;
      }
    }
    const rbrBullOk = Number.isFinite(preH) && base.l >= preL + 0.35 * (preH - preL);
    const rbrBearOk = Number.isFinite(preH) && base.h <= preH - 0.35 * (preH - preL);

    const e50BullSlope =
      i >= 15 && a55 > 0 && Number.isFinite(ema50[i - 15]!)
        ? (ema50[i]! - ema50[i - 15]!) / a55
        : 0.0;
    const e50BearSlope =
      i >= 15 && a55 > 0 && Number.isFinite(ema50[i - 15]!)
        ? (ema50[i - 15]! - ema50[i]!) / a55
        : 0.0;

    const bullBrk =
      regimeOk &&
      distOk &&
      bullMtf &&
      hasBase &&
      rbrBullOk &&
      e50BullSlope >= 0.06 &&
      rng >= 0.8 * a55 &&
      rng <= 2.6 * a55 &&
      bodyR >= 0.48 &&
      bar.close > Math.max(base.h, swH) &&
      bar.close > bar.open &&
      (bar.close - bar.low) / rng >= 0.6 &&
      bullWick <= maxDirWick;

    const bearBrk =
      regimeOk &&
      distOk &&
      bearMtf &&
      hasBase &&
      rbrBearOk &&
      e50BearSlope >= 0.06 &&
      rng >= 0.8 * a55 &&
      rng <= 2.6 * a55 &&
      bodyR >= 0.48 &&
      bar.close < Math.min(base.l, swL) &&
      bar.close < bar.open &&
      (bar.high - bar.close) / rng >= 0.6 &&
      bearWick <= maxDirWick;

    // 6. State Machine
    if (state === 3) {
      const hitSl = dir === 1 ? bar.low <= limSl : bar.high >= limSl;
      const hitTp = dir === 1 ? bar.high >= limTp : bar.low <= limTp;
      const fav =
        dir === 1 ? (bar.high - limE) / limRisk : (limE - bar.low) / limRisk;
      maxFavR = Math.max(maxFavR, fav);
      const feeR = (rtFeePct * limE) / limRisk;
      const lockR = Math.max(effBeLock, feeR + beFeeMinLockR);
      if (hitSl || hitTp) {
        state = 0;
        beMoved = false;
        maxFavR = 0;
      } else if (effBeTrig > 0 && !beMoved && maxFavR >= effBeTrig) {
        limSl = dir === 1 ? limE + lockR * limRisk : limE - lockR * limRisk;
        beMoved = true;
      }
    }

    if (state === 1) {
      candAge += 1;
      const failed = dir === 1 ? bar.close < brkLvl : bar.close > brkLvl;
      if (failed) {
        state = 0;
      } else if (candAge >= 1) {
        const validHold = dir === 1 ? bar.close > limE : bar.close < limE;
        if (validHold) {
          state = 2;
          limPlacedBar = i;
          limExp = i + limitExpBar * bScale;
        } else {
          state = 0;
        }
      }
    }

    if (state === 2) {
      const runAway =
        dir === 1
          ? bar.high >= limE + runawayR * limRisk
          : bar.low <= limE - runawayR * limRisk;
      const pa55 = Math.max(atr55[i - 1]!, 1e-8);
      const oppBody =
        dir === 1
          ? (opens[i - 1]! - closes[i - 1]!) / pa55
          : (closes[i - 1]! - opens[i - 1]!) / pa55;
      const drop2B =
        i >= 2
          ? dir === 1
            ? (opens[i - 2]! - closes[i - 1]!) / pa55
            : (closes[i - 1]! - opens[i - 2]!) / pa55
          : 0;
      const belowE20 =
        dir === 1 ? closes[i - 1]! < ema20[i - 1]! : closes[i - 1]! > ema20[i - 1]!;
      const violentPrev =
        oppBody > effCancelB || drop2B > effCancel2B || (belowE20 && oppBody > 0.3);
      const mtfLost =
        Number.isFinite(patE20V) &&
        ((dir === 1 && patC < patE20V) || (dir === -1 && patC > patE20V));

      if (i > limExp || runAway || violentPrev || mtfLost) {
        state = 0;
      } else if (bar.low <= limE && limE <= bar.high) {
        const hitSlSame = dir === 1 ? bar.low <= limSl : bar.high >= limSl;
        if (hitSlSame) {
          state = 0;
        } else {
          state = 3;
          beMoved = false;
          maxFavR = 0;
          signals.push({
            barIndex: i,
            barTime: bar.time,
            indicator: "عن ورژن 6",
            side: dir === 1 ? "long" : "short",
            entry: limE,
            sl: limSl,
            tp: limTp,
            rr: effRR,
            atr: limAtr,
            reason: `Compression v6 FTR (${tf})`,
            beAtR: effBeTrig,
            beOffsetR: effBeLock,
            beOffsetPct: rtFeePct,
            beFeeMinLockR,
            frontRunR: runawayR,
          });
        }
      }
    }

    const canScan = state === 0 || (state === 2 && i - limPlacedBar >= 8 * bScale);
    if (canScan && (bullBrk || bearBrk)) {
      const zMid = 0.5 * (base.h + base.l);
      const virginOk = !Number.isFinite(lastZone) || Math.abs(zMid - lastZone) >= 0.65 * effAtrUnit;
      if (virginOk) {
        const candDir: 1 | -1 = bullBrk ? 1 : -1;
        const candLim =
          candDir === 1
            ? Math.max(base.h, bar.open + effEntryMix * (bar.close - bar.open))
            : Math.min(base.l, bar.open + effEntryMix * (bar.close - bar.open));
        const candRisk =
          candDir === 1
            ? Math.max(candLim - (base.l - effSlBuf * effAtrUnit), effSlFlr * effAtrUnit)
            : Math.max(base.h + effSlBuf * effAtrUnit - candLim, effSlFlr * effAtrUnit);
        if (candRisk / candLim >= minRiskPct) {
          dir = candDir;
          limE = candLim;
          limRisk = candRisk;
          limSl = dir === 1 ? limE - limRisk : limE + limRisk;
          limTp = dir === 1 ? limE + effRR * limRisk : limE - effRR * limRisk;
          brkLvl =
            dir === 1
              ? Math.max(base.h, swH) - 0.1 * a55
              : Math.min(base.l, swL) + 0.1 * a55;
          lastZone = zMid;
          limAtr = effAtrUnit;
          candAge = 0;
          state = 1;
        }
      }
    }
  }

  const lastBar = bars[n - 1];
  const armedSetup: ArmedSetup | null =
    state === 2 &&
    Number.isFinite(limE) &&
    limPlacedBar >= WARMUP &&
    bars[limPlacedBar]
      ? {
          indicator: "عن ورژن 6",
          side: dir === 1 ? "long" : "short",
          entry: limE,
          sl: limSl,
          tp: limTp,
          rr: effRR,
          atr: limAtr || atr55[n - 1] || 0,
          armAge: n - 1 - limPlacedBar,
          ftcWait: limitExpBar * bScale,
          armedBarIndex: limPlacedBar,
          armedBarTime: bars[limPlacedBar]!.time,
          reason: `Compression v6 FTR (${tf})`,
          beAtR: effBeTrig,
          beOffsetR: effBeLock,
          beOffsetPct: rtFeePct,
          beFeeMinLockR,
          frontRunR: runawayR,
        }
      : null;

  return {
    signals,
    lastAtr: atr55[n - 1] ?? 0,
    lastClose: lastBar?.close ?? 0,
    lastBias,
    armed: armedSetup ? (armedSetup.side === "long" ? "LONG" : "SHORT") : null,
    armedSetup,
    armedSetups: armedSetup ? [armedSetup] : [],
  };
}
