import { atr, dmi, ema, htfAtIndex } from "./math.ts";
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

interface TfStats {
  bull: boolean[];
  bear: boolean[];
  slp: number[];
  adx: number[];
  er20: number[];
  r55: number[];
  r260: number[];
  dist: number[];
  atr14: number[];
}

function computeTfStats(src: Bar[], req2050: boolean): TfStats {
  const n = src.length;
  const highs = src.map((b) => b.high);
  const lows = src.map((b) => b.low);
  const closes = src.map((b) => b.close);

  const e10 = ema(closes, 10);
  const e20 = ema(closes, 20);
  const e50 = ema(closes, 50);
  const a10 = atr(highs, lows, closes, 10);
  const a14 = atr(highs, lows, closes, 14);
  const a55 = atr(highs, lows, closes, 55);
  const a260 = atr(highs, lows, closes, 260);
  const { adx } = dmi(highs, lows, closes, 14, 14);

  const bull = new Array<boolean>(n).fill(false);
  const bear = new Array<boolean>(n).fill(false);
  const slp = new Array<number>(n).fill(NaN);
  const er20 = new Array<number>(n).fill(0);
  const r55 = new Array<number>(n).fill(NaN);
  const r260 = new Array<number>(n).fill(NaN);
  const dist = new Array<number>(n).fill(NaN);
  const atr14 = new Array<number>(n).fill(NaN);

  for (let i = 0; i < n; i++) {
    const a14v = a14[i]!;
    if (!Number.isFinite(a14v)) continue;
    const atrVal = Math.max(a14v, 1e-8);
    atr14[i] = atrVal;

    if (i >= 20) {
      const erNet = Math.abs(closes[i]! - closes[i - 20]!);
      let erVol = 0;
      for (let k = i - 19; k <= i; k++) {
        erVol += Math.abs(closes[k]! - closes[k - 1]!);
      }
      er20[i] = erVol > 0 ? erNet / erVol : 0;
    }

    if (i >= 3 && Number.isFinite(e10[i]!) && Number.isFinite(e10[i - 3]!)) {
      slp[i] = (e10[i]! - e10[i - 3]!) / (3.0 * atrVal);
    }

    const a55v = a55[i]!;
    const a260v = a260[i]!;
    const a10v = a10[i]!;
    if (Number.isFinite(a10v)) {
      r55[i] = a10v / Math.max(Number.isFinite(a55v) ? a55v : atrVal, atrVal);
      r260[i] =
        a10v /
        Math.max(
          Number.isFinite(a260v) ? a260v : Number.isFinite(a55v) ? a55v : atrVal,
          atrVal,
        );
    }

    if (Number.isFinite(e20[i]!)) {
      dist[i] = (closes[i]! - e20[i]!) / atrVal;
    }

    if (Number.isFinite(e10[i]!) && Number.isFinite(e20[i]!)) {
      const hasE50 = Number.isFinite(e50[i]!);
      bull[i] = e10[i]! > e20[i]! && (!req2050 || (hasE50 && e20[i]! > e50[i]!));
      bear[i] = e10[i]! < e20[i]! && (!req2050 || (hasE50 && e20[i]! < e50[i]!));
    }
  }

  return { bull, bear, slp, adx, er20, r55, r260, dist, atr14 };
}

interface PatBaseResult {
  dir: -1 | 0 | 1;
  bHi: number;
  bLo: number;
  ext: number;
  bTyp: 0 | 1 | 2 | 3;
}

function scanPatBaseAt(
  src: Bar[],
  stats: TfStats,
  idx: number,
  flipLen: number,
  minLen: number,
  maxLen: number,
  minLegAtr: number,
  maxBhAtr: number,
): PatBaseResult {
  const b = src[idx];
  if (!b) return { dir: 0, bHi: NaN, bLo: NaN, ext: 0, bTyp: 0 };
  const pAtr = stats.atr14[idx]!;
  const slp = stats.slp[idx]!;
  if (!Number.isFinite(pAtr) || !Number.isFinite(slp)) {
    return { dir: 0, bHi: NaN, bLo: NaN, ext: 0, bTyp: 0 };
  }
  const rng = b.high - b.low;
  const body = Math.abs(b.close - b.open);
  const cp = rng > 0 ? (b.close - b.low) / rng : 0.5;
  const boShape =
    rng >= 0.62 * pAtr &&
    rng <= 2.45 * pAtr &&
    body / Math.max(rng, 1e-8) >= 0.43;
  const bullOk =
    boShape &&
    b.close > b.open &&
    cp >= 0.56 &&
    stats.bull[idx]! &&
    slp >= 0.02 &&
    slp <= 0.7;
  const bearOk =
    boShape &&
    b.close < b.open &&
    1.0 - cp >= 0.56 &&
    stats.bear[idx]! &&
    -slp >= 0.02 &&
    -slp <= 0.7;

  if (!bullOk && !bearOk) {
    return { dir: 0, bHi: NaN, bLo: NaN, ext: 0, bTyp: 0 };
  }

  const candDir: 1 | -1 = bullOk ? 1 : -1;
  for (let ln = minLen; ln <= maxLen; ln++) {
    if (idx < ln + Math.max(flipLen, 7)) continue;
    let hi = -Infinity;
    let lo = Infinity;
    let ok = true;
    let sumBr = 0;
    for (let k = 1; k <= ln; k++) {
      const barK = src[idx - k]!;
      const br = barK.high - barK.low;
      sumBr += br;
      if (br > 1.35 * pAtr) ok = false;
      if (barK.high > hi) hi = barK.high;
      if (barK.low < lo) lo = barK.low;
    }
    const bh = hi - lo;
    if (
      ok &&
      bh >= 0.18 * pAtr &&
      bh <= maxBhAtr * pAtr &&
      sumBr / ln <= 1.05 * pAtr
    ) {
      if ((candDir === 1 && b.close > hi) || (candDir === -1 && b.close < lo)) {
        const s0 = idx - (ln + 1);
        let flipHi = src[s0]!.high;
        let flipLo = src[s0]!.low;
        for (let j = 0; j < flipLen; j++) {
          const barJ = src[s0 - j]!;
          if (barJ.high > flipHi) flipHi = barJ.high;
          if (barJ.low < flipLo) flipLo = barJ.low;
        }
        let preLo = src[s0]!.low;
        let preHi = src[s0]!.high;
        for (let j = 0; j <= 6; j++) {
          const barJ = src[s0 - j]!;
          if (barJ.low < preLo) preLo = barJ.low;
          if (barJ.high > preHi) preHi = barJ.high;
        }
        const leg = candDir === 1 ? hi - preLo : preHi - lo;
        if (leg >= minLegAtr * pAtr && leg <= 4.5 * pAtr) {
          if (
            (candDir === 1 && b.close > flipHi) ||
            (candDir === -1 && b.close < flipLo)
          ) {
            const ext = candDir === 1 ? b.high - hi : lo - b.low;
            const bTyp: 1 | 2 | 3 =
              bh <= 0.78 * pAtr ? 1 : bh <= 1.25 * pAtr ? 2 : 3;
            return { dir: candDir, bHi: hi, bLo: lo, ext, bTyp };
          }
        }
      }
    }
  }
  return { dir: 0, bHi: NaN, bLo: NaN, ext: 0, bTyp: 0 };
}

/**
 * Khakestar RBR/DBD v4.0 Quant Pro ("dbd") — Auto Optimal profile.
 * Supports 5m Reclaim-Shibo limit and 15m/1h/4h confirmed pullback limit
 * with close-confirmed 2-step trailing stop lock.
 */
export function runDbdEngine(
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

  const ltfAtrArr = atr(highs, lows, closes, 14);
  const ltfEma10 = ema(closes, 10);

  const is5m = tf === "5m";
  const is15m = tf === "15m";
  const is1h = tf === "1h";
  const is4h = tf === "4h";
  const useReclaim = is5m;

  // Auto Optimal TF routing
  const tfPat: KlineTf = is5m ? "15m" : is15m || is1h ? "1h" : "4h";
  const tfStr: KlineTf = is5m ? "1h" : is15m || is1h ? "4h" : "1d";
  const tfMac: KlineTf = is5m ? "4h" : is15m || is1h ? "1d" : "1w";

  const chartTfMs = TF_MS[tf];
  const patTfMs = TF_MS[tfPat];
  const strTfMs = TF_MS[tfStr];
  const macTfMs = TF_MS[tfMac];

  const effFlipLen = is1h ? 18 : is4h ? 15 : 16;
  const effDepAtr = is5m ? 0.95 : is15m ? 1.05 : is1h ? 1.0 : 0.88;
  const effDepth = is5m ? 0.35 : is15m ? 0.9 : is1h ? 0.8 : 0.6;
  const effSlAtr = 2.45;
  const effTpR = is5m ? 1.75 : is15m || is1h ? 1.8 : 1.75;

  const minPatAdx = 17.0;
  const fillPatAdx = is4h ? 14.0 : 15.0;
  const maxAdxEff = is5m ? 46.0 : 48.0;
  const detErMin = 0.22;
  const fillErMin = is4h ? 0.16 : 0.18;
  const minStrAdx = 18.0;
  const maxStrSlope = 0.6;
  const maxAtrR55 = 1.15;
  const minAtrR260 = 0.45;
  const minRiskPct = is5m || is15m ? 0.0045 : 0.0035;
  const knifeMax = is4h ? 0.42 : 0.4;
  const vel3Max = is4h ? 0.45 : 0.42;

  const step1TrigR = is4h ? 0.5 : 0.55;
  const step1LockR = is4h ? 0.3 : 0.35;
  const step2TrigR = is4h ? 1.0 : 1.1;
  const step2LockR = is4h ? 0.75 : 0.85;

  const pSrc =
    tfPat === tf ? bars : (htfMap?.[tfPat] ?? (tfPat !== tf ? htfBars : undefined) ?? []);
  const sSrc =
    htfMap?.[tfStr] ?? (tfStr !== tfPat ? htf2Bars ?? htfBars : undefined) ?? [];
  const mSrc = htfMap?.[tfMac] ?? [];

  const pStats = computeTfStats(pSrc, true);
  const sStats = computeTfStats(sSrc, true);
  const mStats = computeTfStats(mSrc, false);

  const pTimes = pSrc.map((b) => b.time);
  const sTimes = sSrc.map((b) => b.time);
  const mTimes = mSrc.map((b) => b.time);

  // State machine matching Pine variables
  let lastPatIdx = -1;
  let fDir: -1 | 0 | 1 = 0;
  let fBHi = NaN;
  let fBLo = NaN;
  let fAtr = NaN;
  let fExt = 0;
  let fRem = 0;
  let fTyp: 0 | 1 | 2 | 3 = 1;

  let zDir: -1 | 0 | 1 = 0;
  let zEnt = NaN;
  let zSl = NaN;
  let zTp = NaN;
  let zRisk = NaN;
  let zBHi = NaN;
  let zBLo = NaN;
  let zPatAtr = NaN;
  let zTyp: 0 | 1 | 2 | 3 = 1;
  let zConfBar = -1;
  let zExpBar = -1;
  let zArmBar = -1;
  let zMaxAway = 0;
  let zArmed = false;
  let zTapped = false;
  let zTapLo = Infinity;
  let zTapHi = -Infinity;

  // Simulated open position for strict Pine strategy.position_size parity
  let posDir: -1 | 0 | 1 = 0;
  let activeEnt = NaN;
  let activeSl = NaN;
  let activeTp = NaN;
  let activeRisk = NaN;
  let maxCloseR = 0;

  const signals: Signal[] = [];
  let lastBias: "LONG" | "SHORT" | "FLAT" = "FLAT";

  for (let i = 0; i < n; i++) {
    const bar = bars[i]!;
    const ltfAtr = ltfAtrArr[i]!;
    const e10Val = ltfEma10[i]!;

    // 1. Check active open position first (SL/TP fill on bar, then close-confirmed trail)
    if (posDir !== 0) {
      const hitSl = posDir === 1 ? bar.low <= activeSl : bar.high >= activeSl;
      const hitTp = posDir === 1 ? bar.high >= activeTp : bar.low <= activeTp;
      if (hitSl || hitTp) {
        posDir = 0;
        activeEnt = NaN;
        activeSl = NaN;
        activeTp = NaN;
        activeRisk = NaN;
        maxCloseR = 0;
      } else if (Number.isFinite(activeRisk) && activeRisk > 0) {
        const curCloseR =
          posDir === 1
            ? (bar.close - activeEnt) / activeRisk
            : (activeEnt - bar.close) / activeRisk;
        maxCloseR = Math.max(maxCloseR, curCloseR);
        if (maxCloseR >= step1TrigR) {
          const ns1 =
            posDir === 1
              ? activeEnt + step1LockR * activeRisk
              : activeEnt - step1LockR * activeRisk;
          if ((posDir === 1 && bar.close > ns1) || (posDir === -1 && bar.close < ns1)) {
            activeSl = posDir === 1 ? Math.max(activeSl, ns1) : Math.min(activeSl, ns1);
          }
        }
        if (maxCloseR >= step2TrigR) {
          const ns2 =
            posDir === 1
              ? activeEnt + step2LockR * activeRisk
              : activeEnt - step2LockR * activeRisk;
          if ((posDir === 1 && bar.close > ns2) || (posDir === -1 && bar.close < ns2)) {
            activeSl = posDir === 1 ? Math.max(activeSl, ns2) : Math.min(activeSl, ns2);
          }
        }
      }
    }

    // 2. If resting armed limit order existed from previous bar, test fill on bar[i]
    if (posDir === 0 && zDir !== 0 && zArmed) {
      const touched = zDir === 1 ? bar.low <= zEnt : bar.high >= zEnt;
      const preInv =
        zDir === 1
          ? bar.low <= zSl && bar.high < zEnt
          : bar.high >= zSl && bar.low > zEnt;
      if (touched && !preInv) {
        const fillPx = zDir === 1 ? Math.min(bar.open, zEnt) : Math.max(bar.open, zEnt);
        const sameBarSl = zDir === 1 ? bar.low <= zSl : bar.high >= zSl;
        const rsk = Math.abs(fillPx - zSl);
        const typTxt = zTyp === 1 ? "FTR" : zTyp === 2 ? "ETR" : "CTR";
        if (!sameBarSl && rsk > 0) {
          const calcTp =
            zDir === 1 ? fillPx + effTpR * rsk : fillPx - effTpR * rsk;
          if (i >= WARMUP) {
            signals.push({
              barIndex: i,
              barTime: bar.time,
              indicator: "dbd",
              side: zDir === 1 ? "long" : "short",
              entry: zEnt,
              sl: zSl,
              tp: zTp,
              rr: effTpR,
              atr: Number.isFinite(zPatAtr) ? zPatAtr : Number.isFinite(ltfAtr) ? ltfAtr : 0,
              reason: `${zDir === 1 ? "RBR" : "DBD"} ${typTxt} (${tf})`,
              beAtR: step1TrigR,
              beOffsetR: step1LockR,
              be2AtR: step2TrigR,
              be2OffsetR: step2LockR,
              beCloseOnly: true,
              replaceEveryBar: !useReclaim,
            });
          }
          posDir = zDir;
          activeEnt = fillPx;
          activeSl = zSl;
          activeTp = calcTp;
          activeRisk = rsk;
          maxCloseR = 0;
        }
        zDir = 0;
        zArmed = false;
        zTapped = false;
        continue;
      }
    }

    // Resolve closed HTF indices matching Pine [1] + lookahead_on at bar[i]
    const pIdx =
      tfPat === tf ? i - 1 : htfAtIndex(pTimes, bar.time, patTfMs);
    const sIdx =
      tfStr === tf ? i - 1 : htfAtIndex(sTimes, bar.time, strTfMs);
    const mIdx =
      tfMac === tf ? i - 1 : htfAtIndex(mTimes, bar.time, macTfMs);

    const pHas = pIdx >= 0;
    const sHas = sIdx >= 0;
    const mHas = mIdx >= 0;

    const pBull = pHas ? pStats.bull[pIdx]! : false;
    const pBear = pHas ? pStats.bear[pIdx]! : false;
    const pSlp = pHas ? pStats.slp[pIdx]! : NaN;
    const pAdx = pHas ? pStats.adx[pIdx]! : NaN;
    const pEr = pHas ? pStats.er20[pIdx]! : 0;
    const pR55 = pHas ? pStats.r55[pIdx]! : NaN;
    const pR260 = pHas ? pStats.r260[pIdx]! : NaN;
    const pDist = pHas ? pStats.dist[pIdx]! : NaN;
    const pAtr = pHas ? pStats.atr14[pIdx]! : NaN;
    const pH = pHas ? pSrc[pIdx]!.high : NaN;
    const pL = pHas ? pSrc[pIdx]!.low : NaN;

    const sBull = sHas ? sStats.bull[sIdx]! : false;
    const sBear = sHas ? sStats.bear[sIdx]! : false;
    const sSlp = sHas ? sStats.slp[sIdx]! : NaN;
    const sAdx = sHas ? sStats.adx[sIdx]! : NaN;
    const sR55 = sHas ? sStats.r55[sIdx]! : NaN;
    const sDist = sHas ? sStats.dist[sIdx]! : NaN;

    const mBull = mHas ? mStats.bull[mIdx]! : false;
    const mBear = mHas ? mStats.bear[mIdx]! : false;

    if (pBull && sBull && mBull) lastBias = "LONG";
    else if (pBear && sBear && mBear) lastBias = "SHORT";
    else lastBias = "FLAT";

    // 6. New Pattern Bar Event (Causal Zone Qualification)
    const isNewPatBar = pHas && pIdx !== lastPatIdx;
    if (isNewPatBar) {
      lastPatIdx = pIdx;
      const scan = scanPatBaseAt(
        pSrc,
        pStats,
        pIdx,
        effFlipLen,
        3,
        6,
        0.9,
        1.75,
      );
      let detDir: -1 | 0 | 1 = 0;
      let detBHi = NaN;
      let detBLo = NaN;
      let detExt = 0;
      let detTyp: 0 | 1 | 2 | 3 = 1;

      if (fDir !== 0) {
        if ((fDir === 1 && pL < fBLo) || (fDir === -1 && pH > fBHi)) {
          fDir = 0;
        } else {
          fExt = Math.max(fExt, fDir === 1 ? pH - fBHi : fBLo - pL);
          fRem -= 1;
          if (fExt >= effDepAtr * fAtr) {
            detDir = fDir;
            detBHi = fBHi;
            detBLo = fBLo;
            detExt = fExt;
            detTyp = fTyp;
            fDir = 0;
          } else if (fRem <= 0) {
            fDir = 0;
          }
        }
      }

      if (fDir === 0 && detDir === 0 && scan.dir !== 0) {
        const patGate =
          Number.isFinite(pAdx) &&
          pAdx >= minPatAdx &&
          pAdx <= maxAdxEff &&
          pR260 >= minAtrR260 &&
          pR260 <= 1.25 &&
          pR55 <= maxAtrR55 &&
          pEr >= detErMin &&
          Math.abs(pDist) <= (is15m ? 2.6 : 2.8);
        const strSlpDir = scan.dir === 1 ? sSlp : -sSlp;
        const strGate =
          sHas &&
          (scan.dir === 1 ? sBull : sBear) &&
          Number.isFinite(sAdx) &&
          sAdx >= minStrAdx &&
          sAdx <= maxAdxEff &&
          strSlpDir >= (is4h ? 0.018 : 0.025) &&
          strSlpDir <= maxStrSlope &&
          Math.abs(sDist) <= 3.2 &&
          sR55 <= 1.22;
        const macGate = mHas && (scan.dir === 1 ? mBull : mBear);

        if (patGate && strGate && macGate) {
          if (scan.ext >= effDepAtr * pAtr) {
            detDir = scan.dir;
            detBHi = scan.bHi;
            detBLo = scan.bLo;
            detExt = scan.ext;
            detTyp = scan.bTyp;
          } else {
            fDir = scan.dir;
            fBHi = scan.bHi;
            fBLo = scan.bLo;
            fAtr = pAtr;
            fExt = scan.ext;
            fRem = 4;
            fTyp = scan.bTyp;
          }
        }
      }

      if (detDir !== 0 && posDir === 0 && Number.isFinite(pAtr) && pAtr > 0) {
        const bhZone = detBHi - detBLo;
        const entP =
          detDir === 1 ? detBHi - effDepth * bhZone : detBLo + effDepth * bhZone;
        const slP =
          detDir === 1 ? detBLo - effSlAtr * pAtr : detBHi + effSlAtr * pAtr;
        const rskP = Math.abs(entP - slP);
        if (rskP > 0 && rskP / entP >= minRiskPct && rskP / entP <= 0.14) {
          const ttlBars = Math.max(8, Math.round((48.0 * patTfMs) / chartTfMs));
          zDir = detDir;
          zEnt = entP;
          zSl = slP;
          zRisk = rskP;
          zTp = detDir === 1 ? entP + effTpR * rskP : entP - effTpR * rskP;
          zBHi = detBHi;
          zBLo = detBLo;
          zPatAtr = pAtr;
          zTyp = detTyp;
          zConfBar = i;
          zExpBar = i + ttlBars;
          zArmBar = i;
          zMaxAway = detExt / rskP;
          zArmed = false;
          zTapped = false;
          zTapLo = Infinity;
          zTapHi = -Infinity;
        }
      }
    }

    // 7. Order Arming (Passive Limit or 5m Reclaim-Shibo Limit)
    if (posDir === 0 && zDir !== 0) {
      zMaxAway = Math.max(
        zMaxAway,
        zDir === 1 ? (bar.high - zEnt) / zRisk : (zEnt - bar.low) / zRisk,
      );
      const zInvalid =
        i > zExpBar ||
        (zDir === 1 && bar.low <= zSl) ||
        (zDir === -1 && bar.high >= zSl) ||
        zMaxAway >= 4.0 ||
        (zDir === 1 && bar.open - bar.close > zPatAtr && bar.close < zBLo) ||
        (zDir === -1 && bar.close - bar.open > zPatAtr && bar.close > zBHi);

      if (zInvalid) {
        zDir = 0;
        zArmed = false;
        zTapped = false;
      } else if (useReclaim) {
        if (i - zConfBar >= 2) {
          if (zDir === 1 && bar.low <= zBHi - 0.25 * (zBHi - zBLo)) {
            zTapped = true;
            zTapLo = Math.min(zTapLo, bar.low);
          } else if (zDir === -1 && bar.high >= zBLo + 0.25 * (zBHi - zBLo)) {
            zTapped = true;
            zTapHi = Math.max(zTapHi, bar.high);
          }
        }
        if (zTapped && !zArmed && i >= 1 && Number.isFinite(e10Val)) {
          const prev = bars[i - 1]!;
          const cRng = Math.max(bar.high - bar.low, 1e-8);
          const reclaimOk =
            (zDir === 1 &&
              bar.close > prev.high &&
              bar.close > bar.open &&
              (bar.close - bar.low) / cRng >= 0.55 &&
              bar.close > e10Val) ||
            (zDir === -1 &&
              bar.close < prev.low &&
              bar.close < bar.open &&
              (bar.high - bar.close) / cRng >= 0.55 &&
              bar.close < e10Val);
          if (reclaimOk) {
            const shEnt =
              zDir === 1
                ? bar.close - 0.35 * (bar.close - bar.low)
                : bar.close + 0.35 * (bar.high - bar.close);
            const newSl =
              zDir === 1
                ? Math.min(zTapLo, zBLo) - 0.95 * zPatAtr
                : Math.max(zTapHi, zBHi) + 0.95 * zPatAtr;
            const nRisk = Math.abs(shEnt - newSl);
            const okP =
              pEr >= fillErMin &&
              pR260 >= minAtrR260 &&
              pR260 <= 1.25 &&
              pAdx >= fillPatAdx &&
              pAdx <= maxAdxEff;
            const okS =
              sHas &&
              sAdx >= minStrAdx &&
              sAdx <= maxAdxEff &&
              (zDir === 1 ? sSlp : -sSlp) >= 0.02;
            const okM = mHas && (zDir === 1 ? mBull : mBear);
            if (okP && okS && okM && nRisk > 0 && nRisk / shEnt >= minRiskPct) {
              zEnt = shEnt;
              zSl = newSl;
              zRisk = nRisk;
              zTp = zDir === 1 ? shEnt + effTpR * nRisk : shEnt - effTpR * nRisk;
              zArmed = true;
              zArmBar = i;
            }
          }
        }
      } else if (i - zConfBar >= (is4h ? 2 : 3) && i >= 3 && Number.isFinite(ltfAtr) && ltfAtr > 0) {
        const k1 =
          (zDir === 1 && bar.open - bar.close > knifeMax * ltfAtr) ||
          (zDir === -1 && bar.close - bar.open > knifeMax * ltfAtr);
        const vel3 =
          zDir === 1
            ? (bars[i - 3]!.close - bar.close) / (3.0 * ltfAtr)
            : (bar.close - bars[i - 3]!.close) / (3.0 * ltfAtr);
        const patSlpReq = is4h ? 0.0 : 0.015;
        const strSlpReq = is4h ? 0.018 : 0.025;
        const okP =
          pEr >= fillErMin &&
          pR260 >= minAtrR260 &&
          pR260 <= 1.25 &&
          pAdx >= fillPatAdx &&
          pAdx <= maxAdxEff &&
          pR55 <= 1.15 &&
          (zDir === 1 ? pBull && pSlp >= patSlpReq : pBear && -pSlp >= patSlpReq);
        const okS =
          sHas &&
          sAdx >= minStrAdx &&
          sAdx <= maxAdxEff &&
          (zDir === 1 ? sBull && sSlp >= strSlpReq : sBear && -sSlp >= strSlpReq);
        const okM = mHas && (zDir === 1 ? mBull : mBear);
        const wasArmed = zArmed;
        zArmed = !k1 && vel3 <= vel3Max && okP && okS && okM;
        if (zArmed && !wasArmed) zArmBar = i;
      }
    }
  }

  const lastBar = bars[n - 1];
  const typTxt = zTyp === 1 ? "FTR" : zTyp === 2 ? "ETR" : "CTR";
  const armedSetup: ArmedSetup | null =
    posDir === 0 &&
    zDir !== 0 &&
    zArmed &&
    Number.isFinite(zEnt) &&
    Number.isFinite(zSl) &&
    Number.isFinite(zTp) &&
    zConfBar >= WARMUP &&
    bars[Math.max(0, zArmBar)]
      ? {
          indicator: "dbd",
          side: zDir === 1 ? "long" : "short",
          entry: zEnt,
          sl: zSl,
          tp: zTp,
          rr: effTpR,
          atr: Number.isFinite(zPatAtr) ? zPatAtr : ltfAtrArr[n - 1] ?? 0,
          armAge: Math.max(0, n - 1 - zConfBar),
          ftcWait: Math.max(8, zExpBar - zConfBar),
          armedBarIndex: Math.max(0, zArmBar),
          armedBarTime: bars[Math.max(0, zArmBar)]!.time,
          reason: `${zDir === 1 ? "RBR" : "DBD"} ${typTxt} (${tf})`,
          beAtR: step1TrigR,
          beOffsetR: step1LockR,
          be2AtR: step2TrigR,
          be2OffsetR: step2LockR,
          beCloseOnly: true,
          replaceEveryBar: !useReclaim,
        }
      : null;

  return {
    signals,
    lastAtr: ltfAtrArr[n - 1] ?? 0,
    lastClose: lastBar?.close ?? 0,
    lastBias,
    armed: armedSetup ? (armedSetup.side === "long" ? "LONG" : "SHORT") : null,
    armedSetup,
    armedSetups: armedSetup ? [armedSetup] : [],
  };
}
