import { atr, ema, htfAtIndex, sma, stdev, trueRange } from "./math.ts";
import {
  TF_MS,
  WARMUP,
  type ArmedSetup,
  type Bar,
  type Compression7Profile,
  type EngineResult,
  type EngineRunOptions,
  type HtfMap,
  type KlineTf,
  type Signal,
  type Timeframe,
} from "./types.ts";

/**
 * T-Rex Compression Limit v7.0 ("عن ورژن 7") — 1:1 port of T-Rex Compression Limit v7.0.txt.
 * Default Sniper 90+ preset (with selectable Sniper / Balanced / Aggressive profiles per TF):
 * - Unclean Zero-Trigger (no clean-out before breakout)
 * - ATR/APR Equilibrium + 1H alignment on 5m/15m
 * - Q168 Acceptance (2 bars on 5m/15m, 1 bar on 1h/4h) + no reversal pinbar (oppWick <= 0.42)
 * - 2.00R target, BE @ +0.55R -> max(+0.25R, feeR + 0.14R), runaway 2.0R (5m/15m) / 2.3R (1h/4h)
 */
export function runCompression7Engine(
  bars: Bar[],
  tf: Timeframe,
  htfBars?: Bar[],
  htf2Bars?: Bar[],
  htfMap?: HtfMap,
  options?: EngineRunOptions,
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

  const relTr = trArr.map((t, i) => t / Math.max(closes[i]!, 1e-8));
  const relTrSma264 = sma(relTr, 264);
  const apr = closes.map((c, i) => c * relTrSma264[i]!);

  const ema20 = ema(closes, 20);
  const ema50 = ema(closes, 50);
  const ema200 = ema(closes, 200);
  const bbStd = stdev(closes, 20);

  const is5m = tf === "5m";
  const isLowTF = tf === "5m" || tf === "15m";
  const is4h = tf === "4h";

  const profile: Compression7Profile =
    options?.profile === "sniper" ||
    options?.profile === "balanced" ||
    options?.profile === "aggressive"
      ? options.profile
      : "sniper90plus";

  // Profile preset config (Sniper 90+ default matches exact original 1:1 port)
  const effRR =
    profile === "balanced" ? 1.9 : profile === "aggressive" ? 1.8 : 2.0;
  const effBeTrig =
    profile === "sniper90plus"
      ? 0.55
      : profile === "aggressive"
        ? 0.5
        : 0.54;
  const effBeLock =
    profile === "balanced" ? 0.24 : profile === "aggressive" ? 0.2 : 0.25;
  const rtFeePct = 0.0008; // 0.08%
  const beFeeMinLockR = 0.14;
  const reqZTUnclean = profile === "sniper90plus" || profile === "sniper";
  const reqH1Align = profile === "sniper90plus";
  const maxRegRatio =
    profile === "balanced" ? 1.07 : profile === "aggressive" ? 1.12 : 1.06;
  const maxAprRatio =
    profile === "sniper90plus"
      ? 1.12
      : profile === "sniper"
        ? 1.15
        : profile === "balanced"
          ? 1.18
          : 1.25;
  const maxPatSlope =
    profile === "sniper90plus"
      ? 0.9
      : profile === "sniper"
        ? 0.95
        : profile === "balanced"
          ? 1.0
          : 1.15;
  const maxStrSlope =
    profile === "balanced" ? 0.04 : profile === "aggressive" ? 0.02 : 0.06;
  const maxShortExh =
    profile === "balanced" ? 1.36 : profile === "aggressive" ? 1.42 : 1.34;
  const maxAngleDeg =
    profile === "sniper90plus"
      ? 26.0
      : profile === "sniper"
        ? 27.0
        : profile === "balanced"
          ? 28.0
          : 32.0;
  const maxBaseHt =
    profile === "sniper90plus"
      ? 2.3
      : profile === "sniper"
        ? 2.35
        : profile === "balanced"
          ? 2.4
          : 2.6;
  const maxDirWick =
    profile === "sniper90plus"
      ? 0.28
      : profile === "sniper"
        ? 0.3
        : profile === "balanced"
          ? 0.32
          : 0.35;
  const maxConfOppW =
    profile === "sniper90plus"
      ? 0.42
      : profile === "sniper"
        ? 0.45
        : profile === "balanced"
          ? 0.48
          : 0.55;
  const slAtrFloor =
    profile === "balanced" ? 1.85 : profile === "aggressive" ? 1.75 : 1.95;
  const slBufferAtr =
    profile === "balanced" ? 0.85 : profile === "aggressive" ? 0.8 : 0.9;
  const limitExpBar = 22;

  const bScale = is5m ? 2 : 1;
  const acceptBars =
    profile === "balanced" || profile === "aggressive" ? 1 : isLowTF ? 2 : 1;
  const runawayR = isLowTF ? 2.0 : 2.3;
  const tfFloor = 0.0018;
  const minRiskPct = Math.max(tfFloor, rtFeePct * 2.5);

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
  const h1Ms = TF_MS["1h"];

  const pSrc = htfMap?.[tfPat] ?? htfBars ?? [];
  const sSrc = htfMap?.[tfStr] ?? htf2Bars ?? [];
  const mSrc = htfMap?.[tfMac] ?? [];
  const h1Src = htfMap?.["1h"] ?? (tfPat === "1h" ? pSrc : []);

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

  const h1Times = h1Src.map((b) => b.time);
  const h1Closes = h1Src.map((b) => b.close);
  const h1E20 = ema(h1Closes, 20);
  const h1E50 = ema(h1Closes, 50);

  const isZt = (idx: number) => {
    const zr = Math.max(highs[idx]! - lows[idx]!, 1e-8);
    const zb = Math.abs(closes[idx]! - opens[idx]!) / zr;
    return zb <= 0.4 && zr <= Math.max(atr55[idx] ?? 0, 1e-8);
  };

  const findBase = (barIdx: number, offset: number) => {
    const curA55 = atr55[barIdx]!;
    const effAtr = Number.isFinite(curA55) ? curA55 * Math.sqrt(bScale) : NaN;
    if (!Number.isFinite(effAtr) || effAtr <= 0) {
      return { len: 0, h: NaN, l: NaN, ztBull: false, ztBear: false };
    }
    for (let step = 4; step <= 9; step++) {
      const bl = step * bScale;
      if (barIdx <= bl + offset + 20) continue;
      let bH = highs[barIdx - offset]!;
      let bL = lows[barIdx - offset]!;
      let comp = 0;
      let sq = 0;
      let sumTr = 0;
      let ztB = false;
      let ztR = false;
      let ztTot = 0;

      for (let k = 0; k < bl; k++) {
        const idx = barIdx - (offset + k);
        if (highs[idx]! > bH) bH = highs[idx]!;
        if (lows[idx]! < bL) bL = lows[idx]!;
        sumTr += trArr[idx]!;
        if (atr55[idx]! > 0 && atr10[idx]! / atr55[idx]! <= 0.95) comp += 1;
        if (atr20[idx]! > 0 && 2.0 * bbStd[idx]! <= 1.18 * 1.5 * atr20[idx]!) {
          sq += 1;
        }
        if (isZt(idx)) {
          ztTot += 1;
          let cleanBull = true;
          let cleanBear = true;
          if (k > 0) {
            for (let m = 0; m < k; m++) {
              const fIdx = barIdx - (offset + m);
              if (closes[fIdx]! < lows[idx]!) cleanBull = false;
              if (closes[fIdx]! > highs[idx]!) cleanBear = false;
            }
          }
          if (cleanBull) ztB = true;
          if (cleanBear) ztR = true;
        }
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

      if (
        ht >= 0.45 &&
        ht <= maxBaseHt &&
        comp >= Math.max(2, Math.floor(bl / 2)) &&
        (sq / bl >= 0.4 || avgTrR <= 0.9) &&
        ang <= maxAngleDeg &&
        ztTot >= 1
      ) {
        return { len: bl, h: bH, l: bL, ztBull: ztB, ztBear: ztR };
      }
    }
    return { len: 0, h: NaN, l: NaN, ztBull: false, ztBear: false };
  };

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
    const aprV = apr[i]!;
    const effAtrUnit = Number.isFinite(a55) ? a55 * Math.sqrt(bScale) : NaN;

    const pIdx = pTimes.length ? htfAtIndex(pTimes, barCloseTime, patMs) : -1;
    const sIdx = sTimes.length ? htfAtIndex(sTimes, barCloseTime, strMs) : -1;
    const mIdx = mTimes.length ? htfAtIndex(mTimes, barCloseTime, macMs) : -1;
    const h1Idx = h1Times.length ? htfAtIndex(h1Times, barCloseTime, h1Ms) : -1;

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

    const h1C = h1Idx >= 0 ? h1Closes[h1Idx]! : NaN;
    const h1E20V = h1Idx >= 0 ? h1E20[h1Idx]! : NaN;
    const h1E50V = h1Idx >= 0 ? h1E50[h1Idx]! : NaN;

    const regRatio = a264 > 0 ? a55 / a264 : 1.0;
    const aprRatio = aprV > 0 ? a55 / aprV : 1.0;
    const patRegRatio = patA55V > 0 ? patA14V / patA55V : 1.0;
    const shortExh = i >= 1 && a55 > 0 ? atr5[i - 1]! / a55 : 1.0;

    const regimeOk =
      Number.isFinite(a55) &&
      a55 > 0 &&
      regRatio <= maxRegRatio &&
      aprRatio <= maxAprRatio &&
      patRegRatio <= maxRegRatio &&
      shortExh <= maxShortExh;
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
    const reqPatSlp = is5m ? 0.22 : 0.2;

    const needMac = !is4h;
    const macOkL = !needMac || !Number.isFinite(macE20V) || macC > macE20V;
    const macOkS = !needMac || !Number.isFinite(macE20V) || macC < macE20V;
    const h1OkL =
      !reqH1Align ||
      !isLowTF ||
      !Number.isFinite(h1E50V) ||
      (h1C > h1E20V && h1E20V > h1E50V);
    const h1OkS =
      !reqH1Align ||
      !isLowTF ||
      !Number.isFinite(h1E50V) ||
      (h1C < h1E20V && h1E20V < h1E50V);

    const bullMtf =
      Number.isFinite(ema200[i]!) &&
      bar.close > ema20[i]! &&
      ema20[i]! > ema50[i]! &&
      ema50[i]! > ema200[i]! &&
      (!Number.isFinite(patE50V) ||
        (patC > patE20V &&
          patSlope >= reqPatSlp &&
          patSlope <= maxPatSlope &&
          patE20V > patE50V)) &&
      (!Number.isFinite(strE20V) || (strC > strE20V && strSlope >= maxStrSlope)) &&
      macOkL &&
      h1OkL;

    const bearMtf =
      Number.isFinite(ema200[i]!) &&
      bar.close < ema20[i]! &&
      ema20[i]! < ema50[i]! &&
      ema50[i]! < ema200[i]! &&
      (!Number.isFinite(patE50V) ||
        (patC < patE20V &&
          -patSlope >= reqPatSlp &&
          -patSlope <= maxPatSlope &&
          patE20V < patE50V)) &&
      (!Number.isFinite(strE20V) || (strC < strE20V && -strSlope >= maxStrSlope)) &&
      macOkS &&
      h1OkS;

    if (bullMtf) lastBias = "LONG";
    else if (bearMtf) lastBias = "SHORT";
    else lastBias = "FLAT";

    if (i < WARMUP || !Number.isFinite(effAtrUnit) || effAtrUnit <= 0) continue;

    // 5. Base ownership + Unclean Zero Trigger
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
    const preLen = 11 * bScale;
    if (hasBase && i >= base.len + 1 + preLen) {
      preH = -Infinity;
      preL = Infinity;
      for (let k = 0; k < preLen; k++) {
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

    const bullZTPass = !reqZTUnclean || base.ztBull;
    const bearZTPass = !reqZTUnclean || base.ztBear;

    const bullBrk =
      regimeOk &&
      distOk &&
      bullMtf &&
      hasBase &&
      rbrBullOk &&
      bullZTPass &&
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
      bearZTPass &&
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
        beMoved = true;
        limSl = dir === 1 ? limE + lockR * limRisk : limE - lockR * limRisk;
      }
    }

    if (state === 1) {
      candAge += 1;
      const failed = dir === 1 ? bar.close < brkLvl : bar.close > brkLvl;
      if (failed) {
        state = 0;
      } else if (candAge >= acceptBars) {
        const validHold = dir === 1 ? bar.close > limE : bar.close < limE;
        const cOppW =
          dir === 1
            ? (bar.high - Math.max(bar.open, bar.close)) / rng
            : (Math.min(bar.open, bar.close) - bar.low) / rng;
        const confDirOk =
          !is4h || (dir === 1 ? bar.close > bar.open : bar.close < bar.open);
        const confNoPin = cOppW <= maxConfOppW;
        if (validHold && confDirOk && confNoPin) {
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
      const violentPrev = oppBody > 0.6 || drop2B > 0.88 || (belowE20 && oppBody > 0.3);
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
            indicator: "عن ورژن 7",
            side: dir === 1 ? "long" : "short",
            entry: limE,
            sl: limSl,
            tp: limTp,
            rr: effRR,
            atr: limAtr,
            reason: `Compression v7 ZT (${tf})`,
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
      if (!Number.isFinite(lastZone) || Math.abs(zMid - lastZone) >= 0.65 * effAtrUnit) {
        const candDir: 1 | -1 = bullBrk ? 1 : -1;
        const candLim =
          candDir === 1
            ? Math.max(base.h, bar.open + 0.15 * (bar.close - bar.open))
            : Math.min(base.l, bar.open + 0.15 * (bar.close - bar.open));
        const candRisk =
          candDir === 1
            ? Math.max(candLim - (base.l - slBufferAtr * effAtrUnit), slAtrFloor * effAtrUnit)
            : Math.max(base.h + slBufferAtr * effAtrUnit - candLim, slAtrFloor * effAtrUnit);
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
          indicator: "عن ورژن 7",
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
          reason: `Compression v7 ZT (${tf})`,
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
