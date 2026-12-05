import { atr, customAtr, dmi, ema, htfAtIndex } from "./math.ts";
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
 * TRex APEX Limit v2 ("APEX_1.5R") — 1:1 port of TRex_APEX_Limit_R1.5_v2.txt
 * Auto-calibrated TF profiles for 5m / 15m / 1h / 4h.
 */
export function runApex15Engine(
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
  const atr3 = atr(highs, lows, closes, 3);
  const atr7 = atr(highs, lows, closes, 7);
  const atr21 = atr(highs, lows, closes, 21);
  const a21atr = closes.map((_, i) => (atr3[i]! * 21 + atr7[i]! * 7 + atr21[i]! * 3) / 31);

  const ema21 = ema(closes, 21);
  const ema84 = ema(closes, 84);
  const ema200 = ema(closes, 200);
  const { pdi, mdi } = dmi(highs, lows, closes, 14, 14);

  // Auto-calibrated TF profiles
  const is5m = tf === "5m";
  const is15m = tf === "15m";
  const is1h = tf === "1h";

  const useHtf = true;
  const useHtf2 = is15m || (!is5m && !is1h); // 15m & 4h
  const useEma84 = !is5m;
  const emaStack = is15m || (!is5m && !is1h); // 15m & 4h
  const requireDI = is15m;
  const a21Cap = !is5m && !is15m && !is1h ? 1.15 : 0.0;
  const sweepMode: "swept_wick" | "tested" = is5m || is1h ? "swept_wick" : "tested";
  const minLegAtr = 1.8;
  const ftcFrac = is5m || is15m ? 0.0 : is1h ? 0.5 : 0.25;
  const ftcMinAtr = 0.05;
  const slAtrMult = is5m ? 0.5 : is15m ? 1.2 : is1h ? 0.8 : 0.6;
  const minStopPct = is5m ? 0.7 : is15m ? 0.45 : is1h ? 1.0 : 0.5;
  const widenStop = is5m;
  const ftcWait = is1h ? 12 : 6;
  const minRoomR = is5m || is15m || is1h ? 1.8 : 1.5;

  const rr = 1.5;
  const cooldownBars = 2;
  const legLookback = 40;
  const coverMax = 2;
  const needThird = true;
  const useLongbar = true;
  const allowLongShdw = true;
  const longShdwMin = 0.5;
  const minTests = 1;
  const minAwayAtr = 1.5;
  const bandAtr = 0.85;

  // HTF preparation
  const htf1Key = HTF_OF[tf];
  const htf2Key = HTF2_OF[tf];
  const h1Src = htfBars ?? htfMap?.[htf1Key] ?? [];
  const h2Src = htf2Bars ?? htfMap?.[htf2Key] ?? [];
  const h1Times = h1Src.map((b) => b.time);
  const h1Closes = h1Src.map((b) => b.close);
  const h1Ema21 = ema(h1Closes, 21);
  const h2Times = h2Src.map((b) => b.time);
  const h2Closes = h2Src.map((b) => b.close);
  const h2Ema21 = ema(h2Closes, 21);
  const chartTfMs = TF_MS[tf];
  const h1Ms = TF_MS[htf1Key];
  const h2Ms = TF_MS[htf2Key];

  const cTypeAt = (idx: number) => {
    const a = catr[idx]!;
    if (!Number.isFinite(a) || a <= 0) return 0;
    const r = Math.max(highs[idx]! - lows[idx]!, 1e-10) / a;
    return r < 0.8 ? 0 : r <= 1.2 ? 1 : r <= 2.5 ? 2 : 3;
  };

  const lastThird = (idx: number, bearish: boolean) => {
    const r = Math.max(highs[idx]! - lows[idx]!, 1e-10);
    const third = r / 3;
    return bearish ? closes[idx]! <= lows[idx]! + third : closes[idx]! >= highs[idx]! - third;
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
    return highs[eIdx]! - lows[orig]! >= minLegAtr * catr[eIdx]!;
  };

  const moveOkDn = (eIdx: number) => {
    const orig = originHighIdx(eIdx, legLookback);
    return highs[orig]! - lows[eIdx]! >= minLegAtr * catr[eIdx]!;
  };

  const coverHighAt = (barIdx: number, eOff: number) => {
    const eIdx = barIdx - eOff;
    if (eIdx < 0) return { ok: false, extreme: 0, inner: 0 };
    const extreme = highs[eIdx]!;
    const inner = Math.min(opens[eIdx]!, closes[eIdx]!);
    const cType = cTypeAt(eIdx);
    const isBullC1 = cType === 1 && closes[eIdx]! > opens[eIdx]!;
    const longish = useLongbar && cType >= 2;
    const line = isBullC1 ? lows[eIdx]! : longish ? highs[eIdx]! - catr[eIdx]! : NaN;
    const ok =
      Number.isFinite(line) &&
      (isBullC1 || longish) &&
      closes[barIdx]! < line &&
      moveOkUp(eIdx);
    return { ok, extreme, inner };
  };

  const coverLowAt = (barIdx: number, eOff: number) => {
    const eIdx = barIdx - eOff;
    if (eIdx < 0) return { ok: false, extreme: 0, inner: 0 };
    const extreme = lows[eIdx]!;
    const inner = Math.max(opens[eIdx]!, closes[eIdx]!);
    const cType = cTypeAt(eIdx);
    const isBearC1 = cType === 1 && closes[eIdx]! < opens[eIdx]!;
    const longish = useLongbar && cType >= 2;
    const line = isBearC1 ? highs[eIdx]! : longish ? lows[eIdx]! + catr[eIdx]! : NaN;
    const ok =
      Number.isFinite(line) &&
      (isBearC1 || longish) &&
      closes[barIdx]! > line &&
      moveOkDn(eIdx);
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
    for (let k = barIdx; k >= start; k--) {
      if (lows[k]! < mn) mn = lows[k]!;
    }
    return mn;
  };
  const highestSince = (barIdx: number, len: number) => {
    let mx = highs[barIdx]!;
    const start = Math.max(0, barIdx - Math.max(0, len));
    for (let k = barIdx; k >= start; k--) {
      if (highs[k]! > mx) mx = highs[k]!;
    }
    return mx;
  };
  const highestCloseSince = (barIdx: number, len: number) => {
    let mx = closes[barIdx]!;
    const start = Math.max(0, barIdx - Math.max(0, len));
    for (let k = barIdx; k >= start; k--) {
      if (closes[k]! > mx) mx = closes[k]!;
    }
    return mx;
  };
  const lowestCloseSince = (barIdx: number, len: number) => {
    let mn = closes[barIdx]!;
    const start = Math.max(0, barIdx - Math.max(0, len));
    for (let k = barIdx; k >= start; k--) {
      if (closes[k]! < mn) mn = closes[k]!;
    }
    return mn;
  };

  const roomR = (dir: 1 | -1, extreme: number, slDist: number) => {
    if (slDist <= 0) return 0;
    if (dir === 1) {
      let best = Infinity;
      for (const px of resPx) {
        if (px > extreme && px < best) best = px;
      }
      return best < Infinity ? (best - extreme) / slDist : 99;
    }
    let best = -Infinity;
    for (const px of supPx) {
      if (px < extreme && px > best) best = px;
    }
    return best > -Infinity ? (extreme - best) / slDist : 99;
  };

  let posDir: 0 | 1 | -1 = 0;
  let posSl = NaN;
  let posTp = NaN;
  let armFtc = NaN;
  let armSl = NaN;
  let armTp = NaN;
  let armDir: 0 | 1 | -1 = 0;
  let armAge = 0;
  let armBar = 0;
  let armReason = "";
  let armAtr = 0;
  let lastFill = -9999;

  const signals: Signal[] = [];
  let lastBias: "LONG" | "SHORT" | "FLAT" = "FLAT";

  for (let i = 0; i < n; i++) {
    const cAtr = catr[i]!;
    if (!Number.isFinite(cAtr) || cAtr <= 0 || i < 5) continue;

    // Step 1: Manage Active Simulated Position
    if (posDir !== 0) {
      const hitSl = posDir === 1 ? lows[i]! <= posSl : highs[i]! >= posSl;
      const hitTp = posDir === 1 ? highs[i]! >= posTp : lows[i]! <= posTp;
      if (hitSl || hitTp) {
        posDir = 0;
        posSl = NaN;
        posTp = NaN;
        lastFill = i;
      }
    }

    // Step 2: Check Existing Resting Limit Order BEFORE Arming New Signals
    if (Number.isFinite(armFtc) && posDir === 0) {
      armAge += 1;
      const inv = armDir === 1 ? lows[i]! <= armSl : highs[i]! >= armSl;
      const ranTp =
        armDir === 1
          ? highs[i]! >= armTp && lows[i]! > armFtc
          : lows[i]! <= armTp && highs[i]! < armFtc;
      const tag = armDir === 1 ? lows[i]! <= armFtc : highs[i]! >= armFtc;
      if (inv && !tag) {
        armFtc = NaN;
        armDir = 0;
      } else if (ranTp && !tag) {
        armFtc = NaN;
        armDir = 0;
      } else if (tag) {
        if (inv) {
          lastFill = i;
        } else {
          posDir = armDir;
          posSl = armSl;
          posTp = armTp;
          lastFill = i;
          if (i >= WARMUP) {
            signals.push({
              barIndex: i,
              barTime: bars[i]!.time,
              indicator: "APEX_1.5R",
              side: armDir === 1 ? "long" : "short",
              entry: armFtc,
              sl: armSl,
              tp: armTp,
              rr,
              atr: armAtr,
              reason: armReason,
              cancelOnTp: true,
            });
          }
        }
        armFtc = NaN;
        armDir = 0;
      } else if (armAge >= ftcWait) {
        armFtc = NaN;
        armDir = 0;
      }
    }

    // Step 3: Detect New Reversal Pivot & Check Limit Arming Gates on Bar Close
    const rng = Math.max(highs[i]! - lows[i]!, 1e-10);
    const ch1 = coverHighAt(i, 1);
    const ch2 = coverHighAt(i, 2);
    const cl1 = coverLowAt(i, 1);
    const cl2 = coverLowAt(i, 2);
    const upW = highs[i]! - Math.max(opens[i]!, closes[i]!);
    const dnW = Math.min(opens[i]!, closes[i]!) - lows[i]!;
    const lsH =
      allowLongShdw &&
      rng >= 0.8 * cAtr &&
      upW / rng >= longShdwMin &&
      lastThird(i, true) &&
      moveOkUp(i);
    const lsL =
      allowLongShdw &&
      rng >= 0.8 * cAtr &&
      dnW / rng >= longShdwMin &&
      lastThird(i, false) &&
      moveOkDn(i);

    const useCh2 = coverMax >= 2 && ch2.ok && !ch1.ok;
    const useCl2 = coverMax >= 2 && cl2.ok && !cl1.ok;
    const newHighPivot = ch1.ok || useCh2 || lsH;
    const newLowPivot = cl1.ok || useCl2 || lsL;
    const highExt = ch1.ok ? ch1.extreme : useCh2 ? ch2.extreme : highs[i]!;
    const highIn = ch1.ok ? ch1.inner : useCh2 ? ch2.inner : Math.max(opens[i]!, closes[i]!);
    const lowExt = cl1.ok ? cl1.extreme : useCl2 ? cl2.extreme : lows[i]!;
    const lowIn = cl1.ok ? cl1.inner : useCl2 ? cl2.inner : Math.min(opens[i]!, closes[i]!);

    let isRevHigh = false;
    let isRevLow = false;

    if (newHighPivot) {
      let firstAway = 0;
      let firstBroken = true;
      let sweptWick = false;
      let firstA = 0;
      let matches = 0;
      let got = false;
      for (let j = resPx.length - 1; j >= 0; j--) {
        const px = resPx[j]!;
        const pa = resAtr[j]!;
        const pb = resBar[j]!;
        const age = i - pb;
        if (Math.abs(highExt - px) <= bandAtr * Math.max(cAtr, pa) && age >= 4) {
          matches += 1;
          if (!got) {
            const look = Math.min(300, age);
            firstAway = px - lowestSince(i, look);
            firstBroken = highestCloseSince(i, look) > px + 0.2 * pa;
            sweptWick = !firstBroken && highExt > px && closes[i]! <= px;
            firstA = pa;
            got = true;
          }
        }
      }
      if (got && firstAway >= minAwayAtr * firstA && !firstBroken && matches >= minTests) {
        if (sweepMode === "tested" || (sweepMode === "swept_wick" && sweptWick)) {
          isRevHigh = true;
        }
      }
      resPx.push(highExt);
      resAtr.push(cAtr);
      resBar.push(i);
      if (resPx.length > 40) {
        resPx.shift();
        resAtr.shift();
        resBar.shift();
      }
    }

    if (newLowPivot) {
      let firstAway = 0;
      let firstBroken = true;
      let sweptWick = false;
      let firstA = 0;
      let matches = 0;
      let got = false;
      for (let j = supPx.length - 1; j >= 0; j--) {
        const px = supPx[j]!;
        const pa = supAtr[j]!;
        const pb = supBar[j]!;
        const age = i - pb;
        if (Math.abs(lowExt - px) <= bandAtr * Math.max(cAtr, pa) && age >= 4) {
          matches += 1;
          if (!got) {
            const look = Math.min(300, age);
            firstAway = highestSince(i, look) - px;
            firstBroken = lowestCloseSince(i, look) < px - 0.2 * pa;
            sweptWick = !firstBroken && lowExt < px && closes[i]! >= px;
            firstA = pa;
            got = true;
          }
        }
      }
      if (got && firstAway >= minAwayAtr * firstA && !firstBroken && matches >= minTests) {
        if (sweepMode === "tested" || (sweepMode === "swept_wick" && sweptWick)) {
          isRevLow = true;
        }
      }
      supPx.push(lowExt);
      supAtr.push(cAtr);
      supBar.push(i);
      if (supPx.length > 40) {
        supPx.shift();
        supAtr.shift();
        supBar.shift();
      }
    }

    const barCloseTime = bars[i]!.time + chartTfMs;
    const h1Idx = h1Times.length ? htfAtIndex(h1Times, barCloseTime, h1Ms) : -1;
    const h2Idx = h2Times.length ? htfAtIndex(h2Times, barCloseTime, h2Ms) : -1;
    const htfClose = h1Idx >= 0 ? h1Closes[h1Idx]! : NaN;
    const htfEma = h1Idx >= 0 ? h1Ema21[h1Idx]! : NaN;
    const htf2Close = h2Idx >= 0 ? h2Closes[h2Idx]! : NaN;
    const htf2Ema = h2Idx >= 0 ? h2Ema21[h2Idx]! : NaN;

    const htfLongOk = !useHtf || !Number.isFinite(htfEma) || htfClose >= htfEma * 0.997;
    const htfShortOk = !useHtf || !Number.isFinite(htfEma) || htfClose <= htfEma * 1.003;
    const htf2LongOk = !useHtf2 || !Number.isFinite(htf2Ema) || htf2Close >= htf2Ema;
    const htf2ShortOk = !useHtf2 || !Number.isFinite(htf2Ema) || htf2Close <= htf2Ema;
    const regimeLong = !useEma84 || !Number.isFinite(ema84[i]!) || closes[i]! >= ema84[i]!;
    const regimeShort = !useEma84 || !Number.isFinite(ema84[i]!) || closes[i]! <= ema84[i]!;
    const stackUp =
      !emaStack ||
      (Number.isFinite(ema200[i]!) &&
        ema21[i]! > ema84[i]! &&
        closes[i]! > ema84[i]! &&
        closes[i]! > ema200[i]!);
    const stackDown =
      !emaStack ||
      (Number.isFinite(ema200[i]!) &&
        ema21[i]! < ema84[i]! &&
        closes[i]! < ema84[i]! &&
        closes[i]! < ema200[i]!);
    const diLong = !requireDI || pdi[i]! > mdi[i]!;
    const diShort = !requireDI || mdi[i]! > pdi[i]!;
    const a21Ok =
      a21Cap <= 0 ||
      (Number.isFinite(a21atr[i]!) && cAtr > 0 && a21atr[i]! <= a21Cap * cAtr);

    if (ema21[i]! > ema84[i]! && (!useHtf || !Number.isFinite(htfEma) || htfClose > htfEma)) {
      lastBias = "LONG";
    } else if (ema21[i]! < ema84[i]! && (!useHtf || !Number.isFinite(htfEma) || htfClose < htfEma)) {
      lastBias = "SHORT";
    } else {
      lastBias = "FLAT";
    }

    const tryArm = (dir: 1 | -1, extreme: number, inner: number) => {
      const thirdOk = !needThird || lastThird(i, dir === -1);
      if (
        !thirdOk ||
        Number.isFinite(armFtc) ||
        posDir !== 0 ||
        !a21Ok ||
        i - lastFill < cooldownBars
      ) {
        return null;
      }
      const slBuf = slAtrMult * cAtr;
      let sl = dir === 1 ? extreme - slBuf : extreme + slBuf;
      let ftc =
        dir === 1
          ? extreme + ftcFrac * (inner - extreme)
          : extreme - ftcFrac * (extreme - inner);
      ftc =
        dir === 1
          ? Math.max(ftc, extreme + ftcMinAtr * cAtr)
          : Math.min(ftc, extreme - ftcMinAtr * cAtr);
      if (dir === 1 && ftc >= closes[i]!) ftc = closes[i]! - 0.1 * cAtr;
      if (dir === -1 && ftc <= closes[i]!) ftc = closes[i]! + 0.1 * cAtr;
      const geomOk = dir === 1 ? ftc > sl : ftc < sl;
      if (!geomOk) return null;
      let slDist = Math.abs(ftc - sl);
      const minDist = ftc * minStopPct * 0.01;
      if (slDist < minDist) {
        if (widenStop) {
          slDist = minDist;
          sl = dir === 1 ? ftc - slDist : ftc + slDist;
        } else {
          return null;
        }
      }
      const rm = roomR(dir, extreme, slDist);
      if (rm < minRoomR) return null;
      const tp = dir === 1 ? ftc + rr * slDist : ftc - rr * slDist;
      return { ftc, sl, tp };
    };

    if (i >= WARMUP) {
      if (isRevHigh && htfShortOk && htf2ShortOk && regimeShort && stackDown && diShort) {
        const res = tryArm(-1, highExt, highIn);
        if (res) {
          armFtc = res.ftc;
          armSl = res.sl;
          armTp = res.tp;
          armDir = -1;
          armAge = 0;
          armBar = i;
          armAtr = cAtr;
          armReason = `${sweepMode === "swept_wick" ? "Sweep" : "2nd-Test"} Cover (${tf})`;
        }
      }
      if (isRevLow && htfLongOk && htf2LongOk && regimeLong && stackUp && diLong) {
        const res = tryArm(1, lowExt, lowIn);
        if (res) {
          armFtc = res.ftc;
          armSl = res.sl;
          armTp = res.tp;
          armDir = 1;
          armAge = 0;
          armBar = i;
          armAtr = cAtr;
          armReason = `${sweepMode === "swept_wick" ? "Sweep" : "2nd-Test"} Cover (${tf})`;
        }
      }
    }
  }

  const lastBar = bars[n - 1];
  const armedSetup: ArmedSetup | null =
    Number.isFinite(armFtc) && armDir !== 0 && armBar >= WARMUP && bars[armBar]
      ? {
          indicator: "APEX_1.5R",
          side: armDir === 1 ? "long" : "short",
          entry: armFtc,
          sl: armSl,
          tp: armTp,
          rr,
          atr: armAtr || catr[n - 1] || 0,
          armAge,
          ftcWait,
          armedBarIndex: armBar,
          armedBarTime: bars[armBar]!.time,
          reason: armReason,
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
