import { atr, customAtr, ema, htfAtIndex, macd, rsi } from "./math.ts";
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
 * TRex MTF Sniper v4 ("ketex 1") — 1:1 port of trex_mtf__ketex_pro_v4.txt.
 * Dual-TP (1.0R 50% partial -> BE + 0.08% fee -> 2.0R) with Pre-Arrival 2nd-Test FTC watch
 * and confirmed retrace limit placement.
 */
export function runKetex1Engine(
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
  const atr14 = atr(highs, lows, closes, 14);
  const ema21 = ema(closes, 21);
  const ema84 = ema(closes, 84);
  const ema200 = ema(closes, 200);

  // Target & TF resolution
  const splitBe = true;
  const rr = 2.0;
  const tp1R = 1.0;
  const tp1Weight = 0.5;
  const retracePct = 0.72;
  const limWaitBars = 11;
  const feeBeMult = 0.0008; // 0.08%
  const legLookback = 40;
  const minAwayAtr = 1.0;
  const is1h = tf === "1h";
  const minRoomMult = is1h ? 1.0 : 1.7;
  const ftcWait = 9;
  const cooldownBars = 18;
  const minDeepFtc = 0.04;
  const maxDeepFtc = 0.65;
  const useDualHtf = !is1h;
  const useHtf2Ema55 = true;
  const useDailyOnLtf = true;
  const useHtf1Macd = false;
  const useEmaStack = true;
  const maxHtf1Rsi = 82.0;
  const maxAtrRatio = 1.85;
  const maxE84Dist = 9.0;
  const closeLocMin = 0.55;
  const htfStopFloor = 0.45;

  const isLtf = tf === "5m" || tf === "15m";
  const is4h = tf === "4h";
  const minLegAtr = isLtf ? 2.35 : 2.1;
  const bandAtr = isLtf ? 0.8 : 0.98;
  const slMult = isLtf ? 1.25 : 0.95;
  const autoMinStop = !is1h;
  const manualMinRisk = 0.00075; // 0.075% manual min SL distance (within 0.05% - 0.10%)
  const minRisk = autoMinStop ? (isLtf ? 0.004 : 0.0032) : manualMinRisk; // Crypto calibration

  const htf1Key: KlineTf =
    tf === "5m" ? "20m" : tf === "15m" ? "1h" : tf === "1h" ? "4h" : "1d";
  const htf2Key: KlineTf =
    tf === "5m" ? "80m" : tf === "15m" ? "4h" : tf === "1h" ? "1d" : "4d";

  const chartTfMs = TF_MS[tf];
  const h1Ms = TF_MS[htf1Key];
  const h2Ms = TF_MS[htf2Key];
  const dMs = TF_MS["1d"];

  const h1Src = htfMap?.[htf1Key] ?? htfBars ?? [];
  const h2Src = htfMap?.[htf2Key] ?? htf2Bars ?? [];
  const dSrc = htfMap?.["1d"] ?? (htf2Key === "1d" ? h2Src : htf1Key === "1d" ? h1Src : []);

  const h1Times = h1Src.map((b) => b.time);
  const h1Closes = h1Src.map((b) => b.close);
  const h1Highs = h1Src.map((b) => b.high);
  const h1Lows = h1Src.map((b) => b.low);
  const h1Ema = ema(h1Closes, 21);
  const h1AtrArr = atr(h1Highs, h1Lows, h1Closes, 14);
  const h1RsiArr = rsi(h1Closes, 14);
  const h1MacdArr = macd(h1Closes, 12, 26, 9).hist;

  const h2Times = h2Src.map((b) => b.time);
  const h2Closes = h2Src.map((b) => b.close);
  const h2Ema = ema(h2Closes, 21);
  const h2Ema55 = ema(h2Closes, 55);

  const dTimes = dSrc.map((b) => b.time);
  const dCloses = dSrc.map((b) => b.close);
  const dEma21 = ema(dCloses, 21);
  const dEma55 = ema(dCloses, 55);

  const cTypAt = (idx: number) => {
    const a = catr[idx]!;
    if (!Number.isFinite(a) || a <= 0) return 0;
    const r = Math.max(highs[idx]! - lows[idx]!, 1e-10) / a;
    return r < 0.8 ? 0 : r <= 1.2 ? 1 : r <= 2.5 ? 2 : 3;
  };

  const coverHighAt = (barIdx: number, eOff: number) => {
    const eIdx = barIdx - eOff;
    if (eIdx < 0) return { ok: false, extreme: NaN, inner: NaN };
    const extreme = highs[eIdx]!;
    const inner = Math.min(opens[eIdx]!, closes[eIdx]!);
    const eAtr = catr[eIdx]!;
    let ok = false;
    if (Number.isFinite(eAtr) && eAtr > 0) {
      const rngE = Math.max(highs[eIdx]! - lows[eIdx]!, 1e-10);
      const brE = Math.abs(closes[eIdx]! - opens[eIdx]!) / rngE;
      const shE =
        Math.max(
          highs[eIdx]! - Math.max(closes[eIdx]!, opens[eIdx]!),
          Math.min(closes[eIdx]!, opens[eIdx]!) - lows[eIdx]!,
        ) / rngE;
      const ct = cTypAt(eIdx);
      const master = ct === 1 && closes[eIdx]! > opens[eIdx]! && (brE >= 0.8 || shE >= 0.8);
      const longish = ct >= 2;
      const line = master ? lows[eIdx]! : longish ? highs[eIdx]! - eAtr : NaN;
      if (Number.isFinite(line)) {
        let origL = lows[eIdx]!;
        const start = Math.max(0, eIdx - legLookback);
        for (let k = eIdx; k >= start; k--) {
          if (lows[k]! < origL) origL = lows[k]!;
        }
        const rngNow = Math.max(highs[barIdx]! - lows[barIdx]!, 1e-10);
        if (
          highs[eIdx]! - origL >= minLegAtr * eAtr &&
          closes[barIdx]! < line &&
          closes[barIdx]! <= lows[barIdx]! + rngNow / 3.0
        ) {
          ok = true;
        }
      }
    }
    return { ok, extreme, inner };
  };

  const coverLowAt = (barIdx: number, eOff: number) => {
    const eIdx = barIdx - eOff;
    if (eIdx < 0) return { ok: false, extreme: NaN, inner: NaN };
    const extreme = lows[eIdx]!;
    const inner = Math.max(opens[eIdx]!, closes[eIdx]!);
    const eAtr = catr[eIdx]!;
    let ok = false;
    if (Number.isFinite(eAtr) && eAtr > 0) {
      const rngE = Math.max(highs[eIdx]! - lows[eIdx]!, 1e-10);
      const brE = Math.abs(closes[eIdx]! - opens[eIdx]!) / rngE;
      const shE =
        Math.max(
          highs[eIdx]! - Math.max(closes[eIdx]!, opens[eIdx]!),
          Math.min(closes[eIdx]!, opens[eIdx]!) - lows[eIdx]!,
        ) / rngE;
      const ct = cTypAt(eIdx);
      const master = ct === 1 && closes[eIdx]! < opens[eIdx]! && (brE >= 0.8 || shE >= 0.8);
      const longish = ct >= 2;
      const line = master ? highs[eIdx]! : longish ? lows[eIdx]! + eAtr : NaN;
      if (Number.isFinite(line)) {
        let origH = highs[eIdx]!;
        const start = Math.max(0, eIdx - legLookback);
        for (let k = eIdx; k >= start; k--) {
          if (highs[k]! > origH) origH = highs[k]!;
        }
        const rngNow = Math.max(highs[barIdx]! - lows[barIdx]!, 1e-10);
        if (
          origH - lows[eIdx]! >= minLegAtr * eAtr &&
          closes[barIdx]! > line &&
          closes[barIdx]! >= highs[barIdx]! - rngNow / 3.0
        ) {
          ok = true;
        }
      }
    }
    return { ok, extreme, inner };
  };

  const resPx: number[] = [];
  const resAtr: number[] = [];
  const resBar: number[] = [];
  const supPx: number[] = [];
  const supAtr: number[] = [];
  const supBar: number[] = [];

  const roomR = (dir: 1 | -1, ext: number, slDist: number) => {
    if (slDist <= 0) return 0;
    if (dir === 1) {
      let best = Infinity;
      for (const px of resPx) {
        if (px > ext && px < best) best = px;
      }
      return best < Infinity ? (best - ext) / slDist : 99;
    }
    let best = -Infinity;
    for (const px of supPx) {
      if (px < ext && px > best) best = px;
    }
    return best > -Infinity ? (ext - best) / slDist : 99;
  };

  const lowestWindow = (endIdx: number, len: number) => {
    let mn = lows[endIdx]!;
    const start = Math.max(0, endIdx - len);
    for (let k = endIdx; k >= start; k--) {
      if (lows[k]! < mn) mn = lows[k]!;
    }
    return mn;
  };
  const highestWindow = (endIdx: number, len: number) => {
    let mx = highs[endIdx]!;
    const start = Math.max(0, endIdx - len);
    for (let k = endIdx; k >= start; k--) {
      if (highs[k]! > mx) mx = highs[k]!;
    }
    return mx;
  };
  const highestCloseWindow = (endIdx: number, len: number) => {
    let mx = closes[endIdx]!;
    const start = Math.max(0, endIdx - len);
    for (let k = endIdx; k >= start; k--) {
      if (closes[k]! > mx) mx = closes[k]!;
    }
    return mx;
  };
  const lowestCloseWindow = (endIdx: number, len: number) => {
    let mn = closes[endIdx]!;
    const start = Math.max(0, endIdx - len);
    for (let k = endIdx; k >= start; k--) {
      if (closes[k]! < mn) mn = closes[k]!;
    }
    return mn;
  };

  // Position & order states
  let openDir: -1 | 0 | 1 = 0;
  let openEntry = NaN;
  let openSl = NaN;
  let openTp1 = NaN;
  let openTp2 = NaN;
  let openTp1Hit = false;
  let lastFill = -9999;

  let pendDir: -1 | 0 | 1 = 0;
  let pendLim = NaN;
  let pendSl = NaN;
  let pendTp1 = NaN;
  let pendTp2 = NaN;
  let pendAge = 0;
  let pendBar = 0;
  let pendAtr = 0;
  let pendReason = "";

  let armFtc = NaN;
  let armSl = NaN;
  let armDir: -1 | 0 | 1 = 0;
  let armAge = 0;

  const signals: Signal[] = [];
  let lastBias: "LONG" | "SHORT" | "FLAT" = "FLAT";

  for (let i = 0; i < n; i++) {
    const cAtr = catr[i]!;
    const ready = i > 270 && Number.isFinite(cAtr) && cAtr > 0;
    const bar = bars[i]!;
    const rng = Math.max(bar.high - bar.low, 1e-10);

    // 4. Cover anatomy
    let newH = false;
    let newL = false;
    let highExt = NaN;
    let highIn = NaN;
    let lowExt = NaN;
    let lowIn = NaN;
    if (ready) {
      const ch1 = coverHighAt(i, 1);
      const ch2 = coverHighAt(i, 2);
      const cl1 = coverLowAt(i, 1);
      const cl2 = coverLowAt(i, 2);
      newH = ch1.ok || (ch2.ok && !ch1.ok);
      newL = cl1.ok || (cl2.ok && !cl1.ok);
      highExt = ch1.ok ? ch1.extreme : ch2.extreme;
      highIn = ch1.ok ? ch1.inner : ch2.inner;
      lowExt = cl1.ok ? cl1.extreme : cl2.extreme;
      lowIn = cl1.ok ? cl1.inner : cl2.inner;
      if (newH && newL) {
        if (highExt - highIn >= lowIn - lowExt) newL = false;
        else newH = false;
      }
    }

    // 5. Untested Reversal Pivots
    let isRevH = false;
    let isRevL = false;
    let prevH = NaN;
    let prevL = NaN;

    if (newH) {
      for (let idx = resPx.length - 1; idx >= 0; idx--) {
        const px = resPx[idx]!;
        const pa = resAtr[idx]!;
        const pb = resBar[idx]!;
        if (Math.abs(highExt - px) <= bandAtr * Math.max(cAtr, pa) && i - pb >= 4) {
          const look = Math.min(300, i - pb);
          const lowMin = lowestWindow(i, look);
          const closeMax = highestCloseWindow(i, look);
          if (px - lowMin >= minAwayAtr * pa && closeMax <= px + 0.2 * pa) {
            isRevH = true;
            prevH = px;
          }
          break;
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

    if (newL) {
      for (let idx = supPx.length - 1; idx >= 0; idx--) {
        const px = supPx[idx]!;
        const pa = supAtr[idx]!;
        const pb = supBar[idx]!;
        if (Math.abs(lowExt - px) <= bandAtr * Math.max(cAtr, pa) && i - pb >= 4) {
          const look = Math.min(300, i - pb);
          const highMax = highestWindow(i, look);
          const closeMin = lowestCloseWindow(i, look);
          if (highMax - px >= minAwayAtr * pa && closeMin >= px - 0.2 * pa) {
            isRevL = true;
            prevL = px;
          }
          break;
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

    // 6. Track Open Position (Dual-TP Split-BE)
    if (openDir === 1) {
      if (bar.low <= openSl) {
        openDir = 0;
      } else {
        if (splitBe && !openTp1Hit && bar.high >= openTp1) {
          openTp1Hit = true;
          openSl = openEntry * (1.0 + feeBeMult);
        }
        if (bar.high >= openTp2) {
          openDir = 0;
        }
      }
    } else if (openDir === -1) {
      if (bar.high >= openSl) {
        openDir = 0;
      } else {
        if (splitBe && !openTp1Hit && bar.low <= openTp1) {
          openTp1Hit = true;
          openSl = openEntry * (1.0 - feeBeMult);
        }
        if (bar.low <= openTp2) {
          openDir = 0;
        }
      }
    }

    // 7. Pending Limit Order Lifecycle
    if (pendDir !== 0 && openDir === 0) {
      pendAge += 1;
      const cancelTarget = splitBe ? pendTp1 : pendTp2;
      const tpBefore =
        pendDir === 1
          ? bar.high >= cancelTarget && bar.low > pendLim
          : bar.low <= cancelTarget && bar.high < pendLim;
      const slBefore =
        pendDir === 1
          ? bar.low <= pendSl && bar.high < pendLim
          : bar.high >= pendSl && bar.low > pendLim;
      if (tpBefore || slBefore) {
        pendDir = 0;
      } else {
        const filled = pendDir === 1 ? bar.low <= pendLim : bar.high >= pendLim;
        if (filled) {
          lastFill = i;
          const fillPx =
            pendDir === 1 ? Math.min(bar.open, pendLim) : Math.max(bar.open, pendLim);
          const slDist = pendDir === 1 ? fillPx - pendSl : pendSl - fillPx;
          const sameBarSl =
            (pendDir === 1 ? bar.low <= pendSl : bar.high >= pendSl) || slDist <= 0;
          if (!sameBarSl) {
            openDir = pendDir;
            openEntry = fillPx;
            openSl = pendSl;
            openTp1 =
              pendDir === 1 ? fillPx + tp1R * slDist : fillPx - tp1R * slDist;
            openTp2 =
              pendDir === 1 ? fillPx + rr * slDist : fillPx - rr * slDist;
            openTp1Hit = false;
            if (i >= WARMUP) {
              signals.push({
                barIndex: i,
                barTime: bar.time,
                indicator: "ketex 1",
                side: pendDir === 1 ? "long" : "short",
                entry: pendLim,
                sl: pendSl,
                tp: pendTp2,
                rr,
                atr: pendAtr,
                reason: pendReason,
                tp1: pendTp1,
                tp1Frac: tp1Weight,
                beAtR: tp1R,
                beOffsetR: 0,
                beOffsetPct: feeBeMult,
                cancelOnTp: true,
              });
            }
          }
          pendDir = 0;
        } else if (pendAge >= limWaitBars) {
          pendDir = 0;
        }
      }
    }

    // 8. MTF Alignment Gates & FTC Arming
    const barCloseTime = bar.time + chartTfMs;
    const h1Idx = h1Times.length ? htfAtIndex(h1Times, barCloseTime, h1Ms) : -1;
    const h2Idx = h2Times.length ? htfAtIndex(h2Times, barCloseTime, h2Ms) : -1;
    const dIdx = dTimes.length ? htfAtIndex(dTimes, barCloseTime, dMs) : -1;

    const h1Close = h1Idx >= 0 ? h1Closes[h1Idx]! : NaN;
    const h1E = h1Idx >= 0 ? h1Ema[h1Idx]! : NaN;
    const h1EPrev = h1Idx >= 1 ? h1Ema[h1Idx - 1]! : NaN;
    const h1Atr = h1Idx >= 0 ? h1AtrArr[h1Idx]! : NaN;
    const h1Rsi = h1Idx >= 0 ? h1RsiArr[h1Idx]! : NaN;
    const h1Macd = h1Idx >= 0 ? h1MacdArr[h1Idx]! : NaN;

    const h2Close = h2Idx >= 0 ? h2Closes[h2Idx]! : NaN;
    const h2E = h2Idx >= 0 ? h2Ema[h2Idx]! : NaN;
    const h2EPrev = h2Idx >= 1 ? h2Ema[h2Idx - 1]! : NaN;
    const h2E55 = h2Idx >= 0 ? h2Ema55[h2Idx]! : NaN;

    const dClose = dIdx >= 0 ? dCloses[dIdx]! : NaN;
    const dE21 = dIdx >= 0 ? dEma21[dIdx]! : NaN;
    const dE55 = dIdx >= 0 ? dEma55[dIdx]! : NaN;

    const h1L =
      !Number.isFinite(h1E) ||
      !Number.isFinite(h1EPrev) ||
      (h1Close >= h1E && h1E >= h1EPrev);
    const h1S =
      !Number.isFinite(h1E) ||
      !Number.isFinite(h1EPrev) ||
      (h1Close <= h1E && h1E <= h1EPrev);
    const useE55 = useHtf2Ema55 && !is4h;
    const h2L =
      !useDualHtf ||
      !Number.isFinite(h2E) ||
      !Number.isFinite(h2EPrev) ||
      (h2Close >= h2E &&
        h2E >= h2EPrev &&
        (!useE55 || !Number.isFinite(h2E55) || h2Close >= h2E55));
    const h2S =
      !useDualHtf ||
      !Number.isFinite(h2E) ||
      !Number.isFinite(h2EPrev) ||
      (h2Close <= h2E &&
        h2E <= h2EPrev &&
        (!useE55 || !Number.isFinite(h2E55) || h2Close <= h2E55));

    const macroL =
      !isLtf ||
      !useDailyOnLtf ||
      !Number.isFinite(dE55) ||
      !Number.isFinite(dE21) ||
      !(dClose < dE21 && dClose < dE55);
    const macroS =
      !isLtf ||
      !useDailyOnLtf ||
      !Number.isFinite(dE55) ||
      !Number.isFinite(dE21) ||
      !(dClose > dE21 && dClose > dE55);

    if (h1L && h2L && macroL) lastBias = "LONG";
    else if (h1S && h2S && macroS) lastBias = "SHORT";
    else lastBias = "FLAT";

    const htfFloor = isLtf
      ? htfStopFloor * (Number.isFinite(h1Atr) ? h1Atr : cAtr * 2.0)
      : 0.0;

    if (isRevH && h1S && h2S && macroS && ready) {
      const refExt = Math.max(highExt, prevH);
      const sl = refExt + Math.max(slMult * cAtr, htfFloor);
      const ftc = Math.min(0.5 * (highExt + highIn), highExt - 0.2 * cAtr);
      if (roomR(-1, highExt, Math.abs(ftc - sl)) >= minRoomMult && i - lastFill >= cooldownBars) {
        armFtc = ftc;
        armSl = sl;
        armDir = -1;
        armAge = 0;
      }
    }

    if (isRevL && h1L && h2L && macroL && ready) {
      const refExt = Math.min(lowExt, prevL);
      const sl = refExt - Math.max(slMult * cAtr, htfFloor);
      const ftc = Math.max(0.5 * (lowExt + lowIn), lowExt + 0.2 * cAtr);
      if (roomR(1, lowExt, Math.abs(ftc - sl)) >= minRoomMult && i - lastFill >= cooldownBars) {
        armFtc = ftc;
        armSl = sl;
        armDir = 1;
        armAge = 0;
      }
    }

    // 9. FTC Rejection Confirmation -> Place Explicit Limit Order
    if (Number.isFinite(armFtc) && armDir !== 0 && ready) {
      armAge += 1;
      const invalidated = armDir === 1 ? bar.low <= armSl : bar.high >= armSl;
      const tagged = armDir === 1 ? bar.low <= armFtc : bar.high >= armFtc;
      if (invalidated) {
        armFtc = NaN;
        armDir = 0;
      } else if (tagged) {
        const regL =
          !useEmaStack ||
          (bar.close >= ema84[i]! &&
            bar.close >= ema200[i]! &&
            ema21[i]! >= ema84[i]!);
        const regS =
          !useEmaStack ||
          (bar.close <= ema84[i]! &&
            bar.close <= ema200[i]! &&
            ema21[i]! <= ema84[i]!);
        const barL = bar.close > bar.open && (bar.close - bar.low) / rng >= closeLocMin;
        const barS = bar.close < bar.open && (bar.high - bar.close) / rng >= closeLocMin;
        const deep =
          armDir === 1
            ? (armFtc - bar.low) / Math.max(armFtc - armSl, 1e-10)
            : (bar.high - armFtc) / Math.max(armSl - armFtc, 1e-10);
        const depthOk = deep >= minDeepFtc && deep <= maxDeepFtc;
        const atrRatio = cAtr > 0 && Number.isFinite(atr14[i]!) ? atr14[i]! / cAtr : 1.0;
        const e84Dist =
          cAtr > 0 && Number.isFinite(ema84[i]!) ? Math.abs(bar.close - ema84[i]!) / cAtr : 0.0;
        const volOk = atrRatio <= maxAtrRatio && e84Dist <= maxE84Dist;
        const rsiOkL = !Number.isFinite(h1Rsi) || h1Rsi <= maxHtf1Rsi;
        const rsiOkS = !Number.isFinite(h1Rsi) || h1Rsi >= 100.0 - maxHtf1Rsi;
        const macdOkL = !useHtf1Macd || !Number.isFinite(h1Macd) || h1Macd > 0;
        const macdOkS = !useHtf1Macd || !Number.isFinite(h1Macd) || h1Macd < 0;

        if (
          armDir === 1 &&
          bar.close > armFtc &&
          regL &&
          barL &&
          depthOk &&
          volOk &&
          rsiOkL &&
          macdOkL &&
          openDir === 0 &&
          pendDir === 0
        ) {
          const lim = bar.close - retracePct * (bar.close - armFtc);
          const slDist = lim - armSl;
          if (slDist / bar.close >= minRisk) {
            pendDir = 1;
            pendLim = lim;
            pendSl = armSl;
            pendTp1 = lim + tp1R * slDist;
            pendTp2 = lim + rr * slDist;
            pendAge = 0;
            pendBar = i;
            pendAtr = cAtr;
            pendReason = `2nd-Test FTC Rej (${tf})`;
          }
        } else if (
          armDir === -1 &&
          bar.close < armFtc &&
          regS &&
          barS &&
          depthOk &&
          volOk &&
          rsiOkS &&
          macdOkS &&
          openDir === 0 &&
          pendDir === 0
        ) {
          const lim = bar.close + retracePct * (armFtc - bar.close);
          const slDist = armSl - lim;
          if (slDist / bar.close >= minRisk) {
            pendDir = -1;
            pendLim = lim;
            pendSl = armSl;
            pendTp1 = lim - tp1R * slDist;
            pendTp2 = lim - rr * slDist;
            pendAge = 0;
            pendBar = i;
            pendAtr = cAtr;
            pendReason = `2nd-Test FTC Rej (${tf})`;
          }
        }
        armFtc = NaN;
        armDir = 0;
      } else if (armAge >= ftcWait) {
        armFtc = NaN;
        armDir = 0;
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
          indicator: "ketex 1",
          side: pendDir === 1 ? "long" : "short",
          entry: pendLim,
          sl: pendSl,
          tp: pendTp2,
          rr,
          atr: pendAtr || catr[n - 1] || 0,
          armAge: pendAge,
          ftcWait: limWaitBars,
          armedBarIndex: pendBar,
          armedBarTime: bars[pendBar]!.time,
          reason: pendReason,
          tp1: pendTp1,
          tp1Frac: tp1Weight,
          beAtR: tp1R,
          beOffsetR: 0,
          beOffsetPct: feeBeMult,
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
