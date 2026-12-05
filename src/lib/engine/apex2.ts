import { customAtr, dmi, ema, htfAtIndex } from "./math.ts";
import {
  HTF2_OF,
  HTF_OF,
  TF_MS,
  WARMUP,
  type ArmedSetup,
  type Bar,
  type EngineResult,
  type HtfMap,
  type Signal,
  type Timeframe,
} from "./types.ts";

/**
 * APEX Limit Pro v5 ("APEX_2R") — 1:1 port of APEX_Limit_Pro_v5.txt
 * Auto-calibrated per-TF profile (5m Short 2.2R + 1.2R front-run, 15m/1h Long 2.0R, 4h Both 2.0R).
 */
export function runApex2Engine(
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

  const catr = customAtr(highs, lows, closes);
  const ema21 = ema(closes, 21);
  const ema84 = ema(closes, 84);
  const ema200 = ema(closes, 200);
  const { pdi, mdi, adx } = dmi(highs, lows, closes, 14, 14);

  const is5m = tf === "5m";
  const is15m = tf === "15m";
  const is1h = tf === "1h";

  const sides: "Both" | "Long" | "Short" = is5m ? "Short" : is15m || is1h ? "Long" : "Both";
  const rr = is5m ? 2.2 : 2.0;
  const ftcFrac = is5m || is15m || is1h ? 0.15 : 0.35;
  const slAtrMult = is15m ? 0.35 : 0.2;
  const minStopPct = is5m ? 0.15 : is15m || is1h ? 0.35 : 0.5;
  const minLegAtr = is5m || is15m || is1h ? 2.6 : 2.2;
  const bandAtr = is5m ? 0.75 : 0.85;
  const minAwayAtr = is5m ? 1.5 : 1.0;
  const minTests = is5m || is1h ? 2 : 1;
  const minRoomR = 1.8;
  const adxMin = is5m ? 0.0 : 18.0;
  const htfStack = is5m || is15m;
  const emaStack = is1h || (!is5m && !is15m);
  const requireDI = true;
  const cancelFR = is5m;
  const allowSC = !is15m;
  const allowC2 = !is15m;

  const legLookback = 40;
  const cooldownBars = 3;
  const ftcWaitBars = 12;

  const htf1Key = HTF_OF[tf];
  const htf2Key = HTF2_OF[tf];
  const h1Src = htfBars ?? htfMap?.[htf1Key] ?? [];
  const h2Src = htf2Bars ?? htfMap?.[htf2Key] ?? [];
  const h1Times = h1Src.map((b) => b.time);
  const h1Closes = h1Src.map((b) => b.close);
  const h1Ema21 = ema(h1Closes, 21);
  const h1Ema84 = ema(h1Closes, 84);
  const h2Times = h2Src.map((b) => b.time);
  const h2Closes = h2Src.map((b) => b.close);
  const h2Ema21 = ema(h2Closes, 21);
  const h2Ema84 = ema(h2Closes, 84);
  const chartTfMs = TF_MS[tf];
  const h1Ms = TF_MS[htf1Key];
  const h2Ms = TF_MS[htf2Key];

  const cTypeAt = (idx: number) => {
    const a = Math.max(catr[idx]!, 1e-10);
    if (!Number.isFinite(catr[idx]!)) return 0;
    const r = Math.max(highs[idx]! - lows[idx]!, 1e-10) / a;
    return r < 0.8 ? 0 : r <= 1.2 ? 1 : r <= 2.5 ? 2 : 3;
  };

  const lastThird = (idx: number, bearish: boolean) => {
    const r = Math.max(highs[idx]! - lows[idx]!, 1e-10);
    const third = r / 3;
    return bearish ? closes[idx]! <= lows[idx]! + third : closes[idx]! >= highs[idx]! - third;
  };

  const threeMasters = (fromIdx: number, toIdx: number, wantHigh: boolean) => {
    // Pine loops `for i = fromOff to toOff` (newest -> oldest).
    // Wait: in Pine `fromOff = orig`, `toOff = eOff`, where `orig >= eOff`.
    // In bar indices, origIdx <= eIdx, offset is barIdx - idx, so Pine walks offsets orig..eOff (oldest to newest? No! orig is larger offset = OLDER bar, eOff is smaller offset = NEWER bar!).
    let run = 0;
    let lastExt = wantHigh ? -1e20 : 1e20;
    let ok = false;
    for (let idx = fromIdx; idx <= toIdx; idx++) {
      if (idx < 0 || !Number.isFinite(catr[idx]!)) continue;
      const rngI = Math.max(highs[idx]! - lows[idx]!, 1e-10);
      const brI = Math.abs(closes[idx]! - opens[idx]!) / rngI;
      const shI =
        Math.max(
          highs[idx]! - Math.max(closes[idx]!, opens[idx]!),
          Math.min(closes[idx]!, opens[idx]!) - lows[idx]!,
        ) / rngI;
      const m = cTypeAt(idx) === 1 && (brI >= 0.8 || shI >= 0.8);
      const dirOk = wantHigh ? closes[idx]! > opens[idx]! : closes[idx]! < opens[idx]!;
      if (m && dirOk) {
        const ext = wantHigh ? highs[idx]! : lows[idx]!;
        if (wantHigh) {
          if (ext > lastExt) {
            run += 1;
            lastExt = ext;
          } else {
            run = 1;
            lastExt = Math.max(lastExt, ext);
          }
        } else {
          if (ext < lastExt) {
            run += 1;
            lastExt = ext;
          } else {
            run = 1;
            lastExt = Math.min(lastExt, ext);
          }
        }
        if (run >= 3) ok = true;
      } else {
        run = 0;
      }
    }
    return ok;
  };

  const originLowIdx = (eIdx: number, look: number) => {
    let mn = lows[eIdx]!;
    let best = eIdx;
    const start = Math.max(0, eIdx - look);
    for (let k = eIdx; k >= start; k--) {
      if (lows[k]! < mn) {
        mn = lows[k]!;
        best = k;
      }
    }
    return best;
  };

  const originHighIdx = (eIdx: number, look: number) => {
    let mx = highs[eIdx]!;
    let best = eIdx;
    const start = Math.max(0, eIdx - look);
    for (let k = eIdx; k >= start; k--) {
      if (highs[k]! > mx) {
        mx = highs[k]!;
        best = k;
      }
    }
    return best;
  };

  const moveOkUp = (eIdx: number) => {
    const orig = originLowIdx(eIdx, legLookback);
    return highs[eIdx]! - lows[orig]! >= minLegAtr * catr[eIdx]! || threeMasters(orig, eIdx, true);
  };

  const moveOkDn = (eIdx: number) => {
    const orig = originHighIdx(eIdx, legLookback);
    return highs[orig]! - lows[eIdx]! >= minLegAtr * catr[eIdx]! || threeMasters(orig, eIdx, false);
  };

  const coverHighAt = (barIdx: number, eOff: number) => {
    const eIdx = barIdx - eOff;
    if (eIdx < 0 || !Number.isFinite(catr[eIdx]!)) return { ok: false, extreme: 0, inner: 0 };
    const extreme = highs[eIdx]!;
    const inner = Math.min(opens[eIdx]!, closes[eIdx]!);
    const rngE = Math.max(highs[eIdx]! - lows[eIdx]!, 1e-10);
    const shE =
      Math.max(
        highs[eIdx]! - Math.max(closes[eIdx]!, opens[eIdx]!),
        Math.min(closes[eIdx]!, opens[eIdx]!) - lows[eIdx]!,
      ) / rngE;
    const master =
      cTypeAt(eIdx) === 1 &&
      closes[eIdx]! > opens[eIdx]! &&
      (Math.abs(closes[eIdx]! - opens[eIdx]!) / rngE >= 0.8 || shE >= 0.8);
    const longish = cTypeAt(eIdx) >= 2;
    const ln = master ? lows[eIdx]! : longish ? highs[eIdx]! - catr[eIdx]! : NaN;
    const ok = Number.isFinite(ln) && moveOkUp(eIdx) && closes[barIdx]! < ln && lastThird(barIdx, true);
    return { ok, extreme, inner };
  };

  const coverLowAt = (barIdx: number, eOff: number) => {
    const eIdx = barIdx - eOff;
    if (eIdx < 0 || !Number.isFinite(catr[eIdx]!)) return { ok: false, extreme: 0, inner: 0 };
    const extreme = lows[eIdx]!;
    const inner = Math.max(opens[eIdx]!, closes[eIdx]!);
    const rngE = Math.max(highs[eIdx]! - lows[eIdx]!, 1e-10);
    const shE =
      Math.max(
        highs[eIdx]! - Math.max(closes[eIdx]!, opens[eIdx]!),
        Math.min(closes[eIdx]!, opens[eIdx]!) - lows[eIdx]!,
      ) / rngE;
    const master =
      cTypeAt(eIdx) === 1 &&
      closes[eIdx]! < opens[eIdx]! &&
      (Math.abs(closes[eIdx]! - opens[eIdx]!) / rngE >= 0.8 || shE >= 0.8);
    const longish = cTypeAt(eIdx) >= 2;
    const ln = master ? highs[eIdx]! : longish ? lows[eIdx]! + catr[eIdx]! : NaN;
    const ok = Number.isFinite(ln) && moveOkDn(eIdx) && closes[barIdx]! > ln && lastThird(barIdx, false);
    return { ok, extreme, inner };
  };

  const resPx: number[] = [];
  const resAtr: number[] = [];
  const resBar: number[] = [];
  const supPx: number[] = [];
  const supAtr: number[] = [];
  const supBar: number[] = [];

  const lowestSince = (barIdx: number, len: number) => {
    let mn = lows[barIdx]!;
    const start = Math.max(0, barIdx - Math.max(0, len));
    for (let k = barIdx; k >= start; k--) if (lows[k]! < mn) mn = lows[k]!;
    return mn;
  };
  const highestSince = (barIdx: number, len: number) => {
    let mx = highs[barIdx]!;
    const start = Math.max(0, barIdx - Math.max(0, len));
    for (let k = barIdx; k >= start; k--) if (highs[k]! > mx) mx = highs[k]!;
    return mx;
  };
  const highestCloseSince = (barIdx: number, len: number) => {
    let mx = closes[barIdx]!;
    const start = Math.max(0, barIdx - Math.max(0, len));
    for (let k = barIdx; k >= start; k--) if (closes[k]! > mx) mx = closes[k]!;
    return mx;
  };
  const lowestCloseSince = (barIdx: number, len: number) => {
    let mn = closes[barIdx]!;
    const start = Math.max(0, barIdx - Math.max(0, len));
    for (let k = barIdx; k >= start; k--) if (closes[k]! < mn) mn = closes[k]!;
    return mn;
  };

  const roomR = (dir: 1 | -1, extreme: number, slDist: number) => {
    if (slDist <= 0) return 0;
    if (dir === 1) {
      let best = 1e20;
      for (const px of resPx) if (px > extreme && px < best) best = px;
      return best < 1e20 ? (best - extreme) / slDist : 99;
    }
    let best = -1e20;
    for (const px of supPx) if (px < extreme && px > best) best = px;
    return best > -1e20 ? (extreme - best) / slDist : 99;
  };

  let inTrade = false;
  let trDir: 0 | 1 | -1 = 0;
  let trSl = NaN;
  let trTp = NaN;
  let lastFill = -9999;

  let armFtc = NaN;
  let armSl = NaN;
  let armTp = NaN;
  let armDir: 0 | 1 | -1 = 0;
  let armAge = 0;
  let armBar = 0;
  let armReason = "";
  let armAtr = 0;

  const signals: Signal[] = [];
  let lastBias: "LONG" | "SHORT" | "FLAT" = "FLAT";

  for (let i = 0; i < n; i++) {
    const cAtr = catr[i]!;
    if (!Number.isFinite(cAtr) || cAtr <= 0 || i < 5) continue;

    let tradeClosedThisBar = false;
    if (inTrade) {
      const hitSl = trDir === 1 ? lows[i]! <= trSl : highs[i]! >= trSl;
      const hitTp = trDir === 1 ? highs[i]! >= trTp : lows[i]! <= trTp;
      if (hitSl || hitTp) {
        inTrade = false;
        trDir = 0;
        tradeClosedThisBar = true;
      }
    }

    let armedThisBar = false;

    const rng = Math.max(highs[i]! - lows[i]!, 1e-10);
    const upSh = highs[i]! - Math.max(closes[i]!, opens[i]!);
    const dnSh = Math.min(closes[i]!, opens[i]!) - lows[i]!;
    const ch1 = coverHighAt(i, 1);
    const ch2r = coverHighAt(i, 2);
    const cl1 = coverLowAt(i, 1);
    const cl2r = coverLowAt(i, 2);
    const cH2 = allowC2 && !ch1.ok && ch2r.ok;
    const cL2 = allowC2 && !cl1.ok && cl2r.ok;
    const scH =
      allowSC &&
      !ch1.ok &&
      !cH2 &&
      cTypeAt(i) >= 1 &&
      upSh / rng >= 0.55 &&
      closes[i]! <= opens[i]! &&
      lastThird(i, true) &&
      moveOkUp(i);
    const scL =
      allowSC &&
      !cl1.ok &&
      !cL2 &&
      cTypeAt(i) >= 1 &&
      dnSh / rng >= 0.55 &&
      closes[i]! >= opens[i]! &&
      lastThird(i, false) &&
      moveOkDn(i);

    let newHighPivot = ch1.ok || cH2 || scH;
    let newLowPivot = cl1.ok || cL2 || scL;
    const highExt = ch1.ok ? ch1.extreme : cH2 ? ch2r.extreme : highs[i]!;
    const highIn = ch1.ok ? ch1.inner : cH2 ? ch2r.inner : opens[i]!;
    const lowExt = cl1.ok ? cl1.extreme : cL2 ? cl2r.extreme : lows[i]!;
    const lowIn = cl1.ok ? cl1.inner : cL2 ? cl2r.inner : opens[i]!;

    if (newHighPivot && newLowPivot) {
      if (highExt - highIn >= lowIn - lowExt) newLowPivot = false;
      else newHighPivot = false;
    }

    let isReversalHigh = false;
    let isReversalLow = false;

    if (newHighPivot) {
      let firstAway = 0;
      let firstBroken = true;
      let firstA = 0;
      let got = false;
      let matches = 0;
      for (let j = resPx.length - 1; j >= 0; j--) {
        const px = resPx[j]!;
        const a = resAtr[j]!;
        const b = resBar[j]!;
        const age = i - b;
        if (Math.abs(highExt - px) <= bandAtr * Math.max(cAtr, a) && age >= 4) {
          matches += 1;
          if (!got) {
            const look = Math.min(300, age);
            firstAway = px - lowestSince(i, look);
            firstBroken = highestCloseSince(i, look) > px + 0.2 * a;
            firstA = a;
            got = true;
          }
        }
      }
      if (got && !firstBroken && firstAway >= minAwayAtr * firstA && matches >= minTests) {
        isReversalHigh = true;
      }
      resPx.push(highExt);
      resAtr.push(cAtr);
      resBar.push(i);
      if (resPx.length > 60) {
        resPx.shift();
        resAtr.shift();
        resBar.shift();
      }
    }

    if (newLowPivot) {
      let firstAway = 0;
      let firstBroken = true;
      let firstA = 0;
      let got = false;
      let matches = 0;
      for (let j = supPx.length - 1; j >= 0; j--) {
        const px = supPx[j]!;
        const a = supAtr[j]!;
        const b = supBar[j]!;
        const age = i - b;
        if (Math.abs(lowExt - px) <= bandAtr * Math.max(cAtr, a) && age >= 4) {
          matches += 1;
          if (!got) {
            const look = Math.min(300, age);
            firstAway = highestSince(i, look) - px;
            firstBroken = lowestCloseSince(i, look) < px - 0.2 * a;
            firstA = a;
            got = true;
          }
        }
      }
      if (got && !firstBroken && firstAway >= minAwayAtr * firstA && matches >= minTests) {
        isReversalLow = true;
      }
      supPx.push(lowExt);
      supAtr.push(cAtr);
      supBar.push(i);
      if (supPx.length > 60) {
        supPx.shift();
        supAtr.shift();
        supBar.shift();
      }
    }

    const barCloseTime = bars[i]!.time + chartTfMs;
    const h1Idx = h1Times.length ? htfAtIndex(h1Times, barCloseTime, h1Ms) : -1;
    const h2Idx = h2Times.length ? htfAtIndex(h2Times, barCloseTime, h2Ms) : -1;
    const hClose = h1Idx >= 0 ? h1Closes[h1Idx]! : NaN;
    const hEma21 = h1Idx >= 0 ? h1Ema21[h1Idx]! : NaN;
    const hEma84 = h1Idx >= 0 ? h1Ema84[h1Idx]! : NaN;
    const h2Close = h2Idx >= 0 ? h2Closes[h2Idx]! : NaN;
    const h2E21 = h2Idx >= 0 ? h2Ema21[h2Idx]! : NaN;
    const h2E84 = h2Idx >= 0 ? h2Ema84[h2Idx]! : NaN;

    const htfLongOk =
      (!Number.isFinite(hEma21) || hClose >= hEma21) &&
      (!Number.isFinite(h2E21) || h2Close >= h2E21);
    const htfShortOk =
      (!Number.isFinite(hEma21) || hClose <= hEma21) &&
      (!Number.isFinite(h2E21) || h2Close <= h2E21);
    const htfStLong =
      !htfStack ||
      ((!Number.isFinite(hEma84) || hEma21 > hEma84) &&
        (!Number.isFinite(h2E84) || h2E21 > h2E84));
    const htfStShort =
      !htfStack ||
      ((!Number.isFinite(hEma84) || hEma21 < hEma84) &&
        (!Number.isFinite(h2E84) || h2E21 < h2E84));
    const emaStLong =
      (!Number.isFinite(ema84[i]!) || closes[i]! >= ema84[i]!) &&
      (!emaStack ||
        (Number.isFinite(ema200[i]!) &&
          ema21[i]! > ema84[i]! &&
          closes[i]! > ema84[i]! &&
          closes[i]! > ema200[i]!));
    const emaStShort =
      (!Number.isFinite(ema84[i]!) || closes[i]! <= ema84[i]!) &&
      (!emaStack ||
        (Number.isFinite(ema200[i]!) &&
          ema21[i]! < ema84[i]! &&
          closes[i]! < ema84[i]! &&
          closes[i]! < ema200[i]!));
    const diLongOk = !requireDI || pdi[i]! > mdi[i]!;
    const diShortOk = !requireDI || mdi[i]! > pdi[i]!;
    const adxOk = adxMin <= 0 || adx[i]! >= adxMin;

    if (htfLongOk && htfStLong && emaStLong && sides !== "Short") lastBias = "LONG";
    else if (htfShortOk && htfStShort && emaStShort && sides !== "Long") lastBias = "SHORT";
    else lastBias = "FLAT";

    const calcLimitSetup = (dir: 1 | -1, extreme: number, inner: number) => {
      let sl = dir === 1 ? extreme - slAtrMult * cAtr : extreme + slAtrMult * cAtr;
      let ftc = extreme + (inner - extreme) * ftcFrac;
      ftc =
        dir === 1
          ? Math.max(ftc, extreme + 0.15 * cAtr)
          : Math.min(ftc, extreme - 0.15 * cAtr);
      let sd = Math.abs(ftc - sl);
      const minD = ftc * minStopPct * 0.01;
      if (sd < minD) {
        sd = minD;
        sl = dir === 1 ? ftc - sd : ftc + sd;
      }
      const tp = dir === 1 ? ftc + rr * sd : ftc - rr * sd;
      const rmOk = roomR(dir, extreme, sd) >= minRoomR;
      const cdOk = i - lastFill >= cooldownBars;
      return rmOk && cdOk ? { ftc, sl, tp } : null;
    };

    if (i >= WARMUP && !inTrade && !tradeClosedThisBar && !Number.isFinite(armFtc)) {
      if (
        isReversalLow &&
        sides !== "Short" &&
        htfLongOk &&
        htfStLong &&
        emaStLong &&
        diLongOk &&
        adxOk
      ) {
        const res = calcLimitSetup(1, lowExt, lowIn);
        if (res) {
          armFtc = res.ftc;
          armSl = res.sl;
          armTp = res.tp;
          armDir = 1;
          armAge = 0;
          armBar = i;
          armAtr = cAtr;
          armReason = `APEX 2R Reversal (${tf})`;
          armedThisBar = true;
        }
      } else if (
        isReversalHigh &&
        sides !== "Long" &&
        htfShortOk &&
        htfStShort &&
        emaStShort &&
        diShortOk &&
        adxOk
      ) {
        const res = calcLimitSetup(-1, highExt, highIn);
        if (res) {
          armFtc = res.ftc;
          armSl = res.sl;
          armTp = res.tp;
          armDir = -1;
          armAge = 0;
          armBar = i;
          armAtr = cAtr;
          armReason = `APEX 2R Reversal (${tf})`;
          armedThisBar = true;
        }
      }
    }

    if (Number.isFinite(armFtc) && !armedThisBar) {
      armAge += 1;
      const inv = armDir === 1 ? lows[i]! <= armSl : highs[i]! >= armSl;
      const tag = armDir === 1 ? lows[i]! <= armFtc : highs[i]! >= armFtc;
      const sdArm = Math.abs(armFtc - armSl);
      const frCancel =
        cancelFR &&
        (armDir === 1 ? highs[i]! >= armFtc + 1.2 * sdArm : lows[i]! <= armFtc - 1.2 * sdArm);
      if (inv) {
        armFtc = NaN;
        armDir = 0;
      } else if (tag) {
        inTrade = true;
        trDir = armDir;
        trSl = armSl;
        trTp = armTp;
        lastFill = i;
        if (i >= WARMUP) {
          signals.push({
            barIndex: i,
            barTime: bars[i]!.time,
            indicator: "APEX_2R",
            side: armDir === 1 ? "long" : "short",
            entry: armFtc,
            sl: armSl,
            tp: armTp,
            rr,
            atr: armAtr,
            reason: armReason,
            frontRunR: cancelFR ? 1.2 : undefined,
          });
        }
        armFtc = NaN;
        armDir = 0;
      } else if (frCancel || armAge >= ftcWaitBars) {
        armFtc = NaN;
        armDir = 0;
      }
    }
  }

  const lastBar = bars[n - 1];
  const armedSetup: ArmedSetup | null =
    Number.isFinite(armFtc) && armDir !== 0 && armBar >= WARMUP && bars[armBar]
      ? {
          indicator: "APEX_2R",
          side: armDir === 1 ? "long" : "short",
          entry: armFtc,
          sl: armSl,
          tp: armTp,
          rr,
          atr: armAtr || catr[n - 1] || 0,
          armAge,
          ftcWait: ftcWaitBars,
          armedBarIndex: armBar,
          armedBarTime: bars[armBar]!.time,
          reason: armReason,
          frontRunR: cancelFR ? 1.2 : undefined,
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
