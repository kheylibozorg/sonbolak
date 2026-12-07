import {
  atr,
  chop,
  customAtr,
  dmi,
  ema,
  highest,
  highestbars,
  htfAtIndex,
  lowest,
  lowestbars,
} from "./math.ts";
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
 * T-REX Range Sweep Limit v2 ("رنجعلی_سنجاقک") — verbatim 1:1 port of range 2 .txt
 * + راهنمای استفاده .txt Adaptive Pivot + Range Architecture (سبک سعید خاکستر).
 *
 * MTF Structure (4x Fractal, Zero Lookahead): 5m <- 15m | 15m <- 1h | 1h <- 4h | 4h <- 1d
 * Adaptive Pivot Profile: Strict on 5m & 1h (40% opp pivot, minAge=2, armLoc=0.52)
 *                         Balanced on 15m & 4h (35% opp pivot, minAge=1, armLoc=0.45)
 * Adaptive Take-Profit RR & Time Exit: 5m=2.5R (96b) | 15m=2.0R (48b) | 1h=2.0R (36b) | 4h=2.5R (24b)
 */
export function runRanjaliSanjaghakEngine(
  bars: Bar[],
  tf: Timeframe,
  htfBars?: Bar[],
  _htf2Bars?: Bar[],
  htfMap?: HtfMap,
): EngineResult {
  const n = bars.length;
  const highs = bars.map((b) => b.high);
  const lows = bars.map((b) => b.low);
  const closes = bars.map((b) => b.close);

  const fCatr = (h: number[], l: number[], c: number[]) => {
    const raw = customAtr(h, l, c);
    const fallback = atr(h, l, c, 14);
    return c.map((_, i) => (Number.isFinite(raw[i]!) ? raw[i]! : fallback[i]!));
  };

  const catr = fCatr(highs, lows, closes);
  const atr14 = atr(highs, lows, closes, 14);
  const atr100 = atr(highs, lows, closes, 100);
  const ema21 = ema(closes, 21);
  const ema84 = ema(closes, 84);
  const { adx } = dmi(highs, lows, closes, 14, 14);
  const chop14 = chop(highs, lows, closes, 14);

  // Timeframe & Adaptive Pivot + RR Profile
  const is5 = tf === "5m";
  const is15 = tf === "15m";
  const is1h = tf === "1h";

  const htfTf: KlineTf = is5 ? "15m" : is15 ? "1h" : is1h ? "4h" : "1d";
  const minStopPct = is5 ? 0.0025 : is15 ? 0.0028 : 0.0032;
  const minTpPct = is5 ? 0.003 : is15 ? 0.004 : 0.005;
  const rr = is5 ? 2.5 : is15 ? 2.0 : is1h ? 2.0 : 2.5;
  const maxHoldBars = is5 ? 96 : is15 ? 48 : is1h ? 36 : 24;

  // Auto adaptive pivot profile: Strict on 5m/1H, Balanced on 15m/4H/1D
  const effPivot = is5 || is1h ? "Strict" : "Balanced";
  const minAge = effPivot === "Strict" ? 2 : 1;
  const oppPivFrac = effPivot === "Strict" ? 0.4 : 0.35;
  const armLocMin = effPivot === "Strict" ? 0.52 : 0.45;

  // Entry & Limit Order constants
  const sweepAtr = 0.36;
  const slAtrMult = 0.75;
  const ftcWait = 14;
  const cooldownBars = 2;

  // Range & MTF Compression constants
  const boxLen = 16;
  const minCompress = 3;
  const unlockBars = 12;
  const adxMax = 26.0;
  const chopMin = 38.0;
  const squeezeMax = 1.08;
  const emaSepMax = 2.0;
  const htfAdxMax = 28.0;
  const htfChopMin = 38.0;
  const htfEmaSepMax = 2.0;
  const breakAtr = 0.14;

  // Range Geometry & Kill constants
  const edgePct = 0.2;
  const awayPct = 0.28;
  const entryMaxPct = 0.34;
  const maxPokeAtr = 0.55;
  const bufFrac = 0.03;
  const maxSlFrac = 0.45;
  const maxTpBoxFrac = 0.85;
  const minRangeAtr = 0.9;
  const maxRangeAtr = 6.0;
  const adxKill = 33.0;

  // Zero-lookahead HTF preparation
  const chartTfMs = TF_MS[tf];
  const h1Ms = TF_MS[htfTf];
  const h1Src = htfMap?.[htfTf] ?? htfBars ?? [];
  const h1Times = h1Src.map((b) => b.time);
  const h1Highs = h1Src.map((b) => b.high);
  const h1Lows = h1Src.map((b) => b.low);
  const h1Closes = h1Src.map((b) => b.close);
  const h1Catr = fCatr(h1Highs, h1Lows, h1Closes);
  const h1Ema21 = ema(h1Closes, 21);
  const h1Ema84 = ema(h1Closes, 84);
  const h1Adx = dmi(h1Highs, h1Lows, h1Closes, 14, 14).adx;
  const h1Chop = chop(h1Highs, h1Lows, h1Closes, 14);

  // Rolling box lookups (on high[1..boxLen], low[1..boxLen])
  const boxHiArr = highest(highs, boxLen);
  const boxLoArr = lowest(lows, boxLen);
  const hiBarsArr = highestbars(highs, boxLen);
  const loBarsArr = lowestbars(lows, boxLen);

  let compressRun = 0;
  let unlockRun = 0;
  let locked = false;
  let lockHi = NaN;
  let lockLo = NaN;
  let loTouches = 0;
  let hiTouches = 0;
  let leftLo = false;
  let leftHi = false;
  let sawOppForLo = false;
  let sawOppForHi = false;
  let lastFill = -9999;

  let armFtc = NaN;
  let armSl = NaN;
  let armTp = NaN;
  let armDir: -1 | 0 | 1 = 0;
  let armAge = 0;
  let armStart = 0;
  let armAtr = 0;

  const signals: Signal[] = [];
  let lastBias: "LONG" | "SHORT" | "FLAT" = "FLAT";

  for (let i = 0; i < n; i++) {
    const bar = bars[i]!;
    const cAtr = catr[i]!;
    const barCloseTime = bar.time + chartTfMs;

    const h1Idx = h1Times.length ? htfAtIndex(h1Times, barCloseTime, h1Ms) : -1;
    let htfOk = false;
    if (h1Idx >= 0) {
      const a = h1Adx[h1Idx]!;
      const c = h1Chop[h1Idx]!;
      const hc = h1Catr[h1Idx]!;
      const he21 = h1Ema21[h1Idx]!;
      const he84 = h1Ema84[h1Idx]!;
      const sep =
        Number.isFinite(hc) && hc > 0 && Number.isFinite(he21) && Number.isFinite(he84)
          ? Math.abs(he21 - he84) / hc
          : 0;
      htfOk =
        (!Number.isFinite(a) || a <= htfAdxMax) &&
        (!Number.isFinite(c) || c >= htfChopMin) &&
        sep <= htfEmaSepMax;
      if (Number.isFinite(he21) && Number.isFinite(he84)) {
        lastBias = he21 > he84 ? "LONG" : he21 < he84 ? "SHORT" : "FLAT";
      }
    }

    // Causal 3-bar swing pivots (bars[1] confirmed only upon bar close)
    const pivHi3 = i >= 2 && highs[i - 1]! >= highs[i - 2]! && highs[i - 1]! >= bar.high;
    const pivLo3 = i >= 2 && lows[i - 1]! <= lows[i - 2]! && lows[i - 1]! <= bar.low;

    const boxHi = i >= 1 ? boxHiArr[i - 1]! : NaN;
    const boxLo = i >= 1 ? boxLoArr[i - 1]! : NaN;
    const hiAge = i >= 1 ? Math.abs(hiBarsArr[i - 1]!) : 0;
    const loAge = i >= 1 ? Math.abs(loBarsArr[i - 1]!) : 0;
    const boxHt = boxHi - boxLo;

    const emaSep =
      Number.isFinite(cAtr) && cAtr > 0 && Number.isFinite(ema21[i]!) && Number.isFinite(ema84[i]!)
        ? Math.abs(ema21[i]! - ema84[i]!) / cAtr
        : 99.0;
    const atrRatio = atr14[i]! / Math.max(atr100[i]!, 1e-12);

    let compressing = false;
    if (htfOk && Number.isFinite(cAtr) && cAtr > 0 && Number.isFinite(boxHt) && boxHt > 0) {
      const ha = boxHt / cAtr;
      const adxOk = !Number.isFinite(adx[i]!) || adx[i]! <= adxMax;
      const sqOk = !Number.isFinite(atrRatio) || atrRatio <= squeezeMax;
      const chopOk = !Number.isFinite(chop14[i]!) || chop14[i]! >= chopMin;
      const emaOk = emaSep <= emaSepMax;
      const ageOk = hiAge >= minAge && loAge >= minAge;
      const widthOk = ha >= minRangeAtr && ha <= maxRangeAtr;
      compressing = adxOk && sqOk && chopOk && emaOk && ageOk && widthOk;
    }

    compressRun = compressing ? compressRun + 1 : 0;
    unlockRun = compressing ? 0 : unlockRun + 1;

    let justLocked = false;
    if (!locked && compressRun >= minCompress && Number.isFinite(boxHi) && Number.isFinite(boxLo)) {
      locked = true;
      lockHi = boxHi;
      lockLo = boxLo;
      loTouches = 1;
      hiTouches = 1;
      const ht0 = lockHi - lockLo;
      leftLo = bar.close >= lockLo + awayPct * ht0;
      leftHi = bar.close <= lockHi - awayPct * ht0;
      sawOppForLo = false;
      sawOppForHi = false;
      armFtc = NaN;
      armSl = NaN;
      armTp = NaN;
      armDir = 0;
      justLocked = true;
    }

    let height = lockHi - lockLo;
    const broke =
      locked &&
      Number.isFinite(cAtr) &&
      (bar.close > lockHi + breakAtr * cAtr || bar.close < lockLo - breakAtr * cAtr);
    const adxDead = locked && Number.isFinite(adx[i]!) && adx[i]! >= adxKill;

    if (
      locked &&
      (broke ||
        adxDead ||
        unlockRun >= unlockBars ||
        !htfOk ||
        !Number.isFinite(height) ||
        height <= 0)
    ) {
      locked = false;
      lockHi = NaN;
      lockLo = NaN;
      armFtc = NaN;
      armSl = NaN;
      armTp = NaN;
      armDir = 0;
      loTouches = 0;
      hiTouches = 0;
      leftLo = false;
      leftHi = false;
      sawOppForLo = false;
      sawOppForHi = false;
      height = NaN;
    }

    // Track opposing internal pivot inside locked range before Touch #2
    if (locked && !justLocked && Number.isFinite(height) && height > 0) {
      if (pivHi3 && highs[i - 1]! >= lockLo + oppPivFrac * height) sawOppForLo = true;
      if (pivLo3 && lows[i - 1]! <= lockHi - oppPivFrac * height) sawOppForHi = true;
    }

    // 1) Check Pending Resting Limit Order Fill
    if (locked && !justLocked && armDir !== 0 && Number.isFinite(armFtc)) {
      armAge += 1;
      const tagged = armDir === 1 ? bar.low <= armFtc : bar.high >= armFtc;
      const invalidated = armDir === 1 ? bar.close < armSl : bar.close > armSl;
      if (armAge > ftcWait) {
        armFtc = NaN;
        armDir = 0;
      } else if (tagged) {
        if (i - lastFill >= cooldownBars) {
          const entry =
            armDir === 1 && bar.open < armFtc
              ? bar.open
              : armDir === -1 && bar.open > armFtc
                ? bar.open
                : armFtc;
          const risk = Math.abs(entry - armSl);
          if (risk > 0) {
            const tp = armDir === 1 ? entry + rr * risk : entry - rr * risk;
            if (armDir === 1) {
              leftLo = false;
              sawOppForLo = false;
            } else {
              leftHi = false;
              sawOppForHi = false;
            }
            lastFill = i;
            const validGeom =
              armDir === 1 ? armSl < entry && entry < tp : tp < entry && entry < armSl;
            if (i >= WARMUP && validGeom) {
              signals.push({
                barIndex: i,
                barTime: bar.time,
                indicator: "رنجعلی_سنجاقک",
                side: armDir === 1 ? "long" : "short",
                entry,
                sl: armSl,
                tp,
                rr,
                atr: armAtr,
                reason: `Ranjali Sanjaghak ${effPivot} (${tf})`,
                maxHoldBars,
                slCloseConfirm: true,
              });
            }
          }
        }
        armFtc = NaN;
        armSl = NaN;
        armTp = NaN;
        armDir = 0;
      } else if (invalidated) {
        armFtc = NaN;
        armSl = NaN;
        armTp = NaN;
        armDir = 0;
      }
    }

    // 2) Project Pre-Arrival Limit Order at Touch #2 (with Pivot Gate)
    const rng = Math.max(bar.high - bar.low, 1e-10);
    const closeLocL = (bar.close - bar.low) / rng;
    const closeLocS = (bar.high - bar.close) / rng;

    if (
      locked &&
      !justLocked &&
      armDir === 0 &&
      i - lastFill >= cooldownBars &&
      Number.isFinite(cAtr) &&
      cAtr > 0 &&
      height > 0
    ) {
      const nearLo = bar.low <= lockLo + edgePct * height;
      const nearHi = bar.high >= lockHi - edgePct * height;
      const pokeOkLo = bar.low < lockLo ? lockLo - bar.low <= maxPokeAtr * cAtr : true;
      const pokeOkHi = bar.high > lockHi ? bar.high - lockHi <= maxPokeAtr * cAtr : true;

      if (nearLo) loTouches += 1;
      else if (bar.close >= lockLo + awayPct * height) leftLo = true;
      if (nearHi) hiTouches += 1;
      else if (bar.close <= lockHi - awayPct * height) leftHi = true;

      const pivOkL = oppPivFrac <= 0 || sawOppForLo;
      const pivOkS = oppPivFrac <= 0 || sawOppForHi;

      let goL =
        pivOkL &&
        leftLo &&
        nearLo &&
        pokeOkLo &&
        loTouches >= 2 &&
        bar.close >= lockLo &&
        bar.close - lockLo <= entryMaxPct * height &&
        closeLocL >= armLocMin;
      let goS =
        pivOkS &&
        leftHi &&
        nearHi &&
        pokeOkHi &&
        hiTouches >= 2 &&
        bar.close <= lockHi &&
        lockHi - bar.close <= entryMaxPct * height &&
        closeLocS >= armLocMin;

      if (goL && goS) {
        if (bar.close - lockLo <= lockHi - bar.close) goS = false;
        else goL = false;
      }

      const armSide: -1 | 0 | 1 = goL ? 1 : goS ? -1 : 0;
      if (armSide !== 0) {
        const ftc =
          armSide === 1
            ? Math.min(bar.low, lockLo) - sweepAtr * cAtr
            : Math.max(bar.high, lockHi) + sweepAtr * cAtr;
        const minSl = minStopPct * ftc;
        let slDist = Math.max(slAtrMult * cAtr, minSl, (minTpPct * ftc) / rr);
        const room =
          armSide === 1
            ? lockHi - bufFrac * height - ftc
            : ftc - (lockLo + bufFrac * height);
        if (room > 0) {
          if (slDist > room / rr) slDist = room / rr;
          const tpDist = rr * slDist;
          const slOk = slDist >= minSl && slDist <= maxSlFrac * height;
          const tpOk = tpDist / ftc + 1e-12 >= minTpPct;
          const tpBoxOk = tpDist / height <= maxTpBoxFrac + 1e-12;
          if (slOk && tpOk && tpBoxOk) {
            armFtc = ftc;
            armSl = armSide === 1 ? ftc - slDist : ftc + slDist;
            armTp = armSide === 1 ? ftc + tpDist : ftc - tpDist;
            armDir = armSide;
            armAge = 0;
            armStart = i;
            armAtr = cAtr;
          }
        }
      }
    }
  }

  const lastBar = bars[n - 1];
  const armedSetup: ArmedSetup | null =
    locked &&
    armDir !== 0 &&
    Number.isFinite(armFtc) &&
    armStart >= WARMUP &&
    bars[armStart]
      ? {
          indicator: "رنجعلی_سنجاقک",
          side: armDir === 1 ? "long" : "short",
          entry: armFtc,
          sl: armSl,
          tp: armTp,
          rr,
          atr: armAtr || catr[n - 1] || 0,
          armAge,
          ftcWait,
          armedBarIndex: armStart,
          armedBarTime: bars[armStart]!.time,
          reason: `Ranjali Sanjaghak ${effPivot} (${tf})`,
          maxHoldBars,
          slCloseConfirm: true,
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
