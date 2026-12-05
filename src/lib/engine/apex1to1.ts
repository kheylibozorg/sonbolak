import { atr, customAtr, ema, htfAtIndex } from "./math.ts";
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
 * APEX Trigger PA v5 ("اپکس 1  به 1") — 1:1 port of APEX_Trigger_PA_v5_InstitutionalPro.txt
 * Auto Optimal profile per قانون استفاده.txt:
 *   5m  -> PullbackL1 @ 1.10R
 *   15m -> SweepCov / BaseSH @ 1.35R (no noisy PullbackL1)
 *   1h  -> SweepCov / BaseSH @ 1.35R
 *   4h  -> SweepCov / BaseSH / 2ndTest @ 1.25R
 */
export function runApex1To1Engine(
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

  const atr5 = atr(highs, lows, closes, 5);
  const atr14 = atr(highs, lows, closes, 14);
  const atr21 = atr(highs, lows, closes, 21);
  const atr66 = atr(highs, lows, closes, 66);
  const catr = customAtr(highs, lows, closes);
  const ema21 = ema(closes, 21);
  const ema55 = ema(closes, 55);
  const ema84 = ema(closes, 84);

  const is5m = tf === "5m";
  const is15m = tf === "15m";
  const isLtf = is5m || is15m;
  const is4h = tf === "4h";
  const is1h = tf === "1h";

  // Auto Optimal mode per قانون استفاده.txt
  const isSov = true;
  const effRr = is5m ? 1.1 : is15m ? 1.35 : is4h ? 1.25 : 1.35;
  const useRoomGate = true;
  const legLookback = 40;
  const sweepLen = 25;
  const bandAtr = 0.95;
  const awayAtr = 1.2;
  const minAgeBars = 4;

  // HTF hierarchy matching Pine lines 76-77:
  // 5m -> 1h / 4h, 15m -> 1h / 4h, 1h -> 4h / 1d, 4h -> 1d / 1w
  const htf1Key: KlineTf = is5m || is15m ? "1h" : is1h ? "4h" : "1d";
  const htf2Key: KlineTf = is5m || is15m ? "4h" : is1h ? "1d" : "1w";
  const h1Src = htfMap?.[htf1Key] ?? htfBars ?? [];
  const h2Src = htfMap?.[htf2Key] ?? htf2Bars ?? [];

  const buildHtfSnap = (src: Bar[]) => {
    const c = src.map((b) => b.close);
    const h = src.map((b) => b.high);
    const l = src.map((b) => b.low);
    const e21 = ema(c, 21);
    const e55 = ema(c, 55);
    const a14 = atr(h, l, c, 14);
    const ang = c.map((_, k) => {
      if (k < 10 || !Number.isFinite(e21[k]!) || !Number.isFinite(e21[k - 10]!) || !Number.isFinite(a14[k]!)) {
        return NaN;
      }
      return (Math.atan((e21[k]! - e21[k - 10]!) / Math.max(3 * a14[k]!, 1e-10)) * 180) / Math.PI;
    });
    return { times: src.map((b) => b.time), c, e21, e55, ang };
  };

  const h1 = buildHtfSnap(h1Src);
  const h2 = buildHtfSnap(h2Src);
  const chartTfMs = TF_MS[tf];
  const h1Ms = TF_MS[htf1Key];
  const h2Ms = TF_MS[htf2Key];

  const resPx: number[] = [];
  const resAtr: number[] = [];
  const resBar: number[] = [];
  const supPx: number[] = [];
  const supAtr: number[] = [];
  const supBar: number[] = [];
  const roomRes: number[] = [];
  const roomRAtr: number[] = [];
  const roomSup: number[] = [];
  const roomSAtr: number[] = [];

  const isRoomClear = (dir: 1 | -1, lim: number, tp: number) => {
    if (!useRoomGate) return true;
    if (dir === 1) {
      for (const px of roomRes) {
        if (px > lim && px < tp) return false;
      }
    } else {
      for (const px of roomSup) {
        if (px < lim && px > tp) return false;
      }
    }
    return true;
  };

  let state: number = 0;
  let ordDir: number = 0;
  let ordKind = "";
  let ordLimit = NaN;
  let ordSl = NaN;
  let ordTp = NaN;
  let ordArmBar = 0;
  let ordExp = 4;
  let ordAtr = 0;

  const signals: Signal[] = [];
  let lastBias: "LONG" | "SHORT" | "FLAT" = "FLAT";

  for (let i = 5; i < n; i++) {
    const cAtr = catr[i]!;
    const effAtr = Math.max(cAtr, atr14[i]!, atr21[i]!);
    const ltfAtr = Math.max(atr14[i]!, atr66[i]!);
    const baseAtr = isLtf ? ltfAtr : effAtr;
    if (!Number.isFinite(effAtr) || !Number.isFinite(ltfAtr) || baseAtr <= 0) continue;

    const vr5 = atr5[i]! / Math.max(atr66[i]!, 1e-10);
    const aprPct = (100 * atr14[i]!) / Math.max(closes[i]!, 1e-10);
    const dist84 = Math.abs(closes[i]! - ema84[i]!) / Math.max(baseAtr, 1e-10);

    const barCloseTime = bars[i]!.time + chartTfMs;
    const h1Idx = h1.times.length ? htfAtIndex(h1.times, barCloseTime, h1Ms) : -1;
    const h2Idx = h2.times.length ? htfAtIndex(h2.times, barCloseTime, h2Ms) : -1;

    const htf1C = h1Idx >= 0 ? h1.c[h1Idx]! : NaN;
    const htf1E = h1Idx >= 0 ? h1.e21[h1Idx]! : NaN;
    const htf1E55 = h1Idx >= 0 ? h1.e55[h1Idx]! : NaN;
    const htf1Ang = h1Idx >= 0 ? h1.ang[h1Idx]! : NaN;
    const htf2C = h2Idx >= 0 ? h2.c[h2Idx]! : NaN;
    const htf2E = h2Idx >= 0 ? h2.e21[h2Idx]! : NaN;

    const htf1Bull = Number.isFinite(htf1E) && htf1C >= htf1E;
    const htf1Bear = Number.isFinite(htf1E) && htf1C <= htf1E;
    const htf1StackBull = htf1Bull && Number.isFinite(htf1E55) && htf1E > htf1E55;
    const htf1StackBear = htf1Bear && Number.isFinite(htf1E55) && htf1E < htf1E55;
    const htf2Bull = Number.isFinite(htf2E) && htf2C >= htf2E;
    const htf2Bear = Number.isFinite(htf2E) && htf2C <= htf2E;

    lastBias = htf1Bull && htf2Bull ? "LONG" : htf1Bear && htf2Bear ? "SHORT" : "FLAT";

    // Purge broken room levels on 2 consecutive closes
    for (let k = roomRes.length - 1; k >= 0; k--) {
      const px = roomRes[k]!;
      const at = roomRAtr[k]!;
      if (closes[i]! > px + 0.65 * at && closes[i - 1]! > px + 0.65 * at) {
        roomRes.splice(k, 1);
        roomRAtr.splice(k, 1);
      }
    }
    for (let k = roomSup.length - 1; k >= 0; k--) {
      const px = roomSup[k]!;
      const at = roomSAtr[k]!;
      if (closes[i]! < px - 0.65 * at && closes[i - 1]! < px - 0.65 * at) {
        roomSup.splice(k, 1);
        roomSAtr.splice(k, 1);
      }
    }

    const rng = Math.max(highs[i]! - lows[i]!, 1e-10);
    const rng1 = Math.max(highs[i - 1]! - lows[i - 1]!, 1e-10);
    const bodyR = Math.abs(closes[i]! - opens[i]!) / rng;

    let hi40p = -Infinity;
    let lo40p = Infinity;
    for (let k = Math.max(0, i - legLookback); k <= i - 1; k++) {
      if (highs[k]! > hi40p) hi40p = highs[k]!;
      if (lows[k]! < lo40p) lo40p = lows[k]!;
    }
    let swHip = -Infinity;
    let swLop = Infinity;
    for (let k = Math.max(0, i - sweepLen - 1); k <= i - 2; k++) {
      if (highs[k]! > swHip) swHip = highs[k]!;
      if (lows[k]! < swLop) swLop = lows[k]!;
    }

    let hasBear2nd = false;
    let bear2ndExt = NaN;
    let bear2ndInn = NaN;
    let hasBull2nd = false;
    let bull2ndExt = NaN;
    let bull2ndInn = NaN;

    if (
      rng1 / Math.max(effAtr, 1e-10) >= 0.75 &&
      closes[i - 1]! > opens[i - 1]! &&
      closes[i]! < lows[i - 1]! &&
      closes[i]! <= lows[i]! + rng * 0.38 &&
      highs[i - 1]! - lo40p >= 1.3 * effAtr
    ) {
      const ext = highs[i - 1]!;
      const inn = Math.min(opens[i - 1]!, closes[i - 1]!);
      if (is4h) {
        for (let idx = resPx.length - 1; idx >= 0; idx--) {
          const px = resPx[idx]!;
          const at = resAtr[idx]!;
          const b = resBar[idx]!;
          const age = i - b;
          if (age >= minAgeBars && Math.abs(ext - px) <= bandAtr * Math.max(effAtr, at)) {
            const lk = Math.min(200, age);
            let mnLow = lows[i]!;
            let mxCls = closes[i]!;
            for (let m = 0; m <= lk; m++) {
              const p = i - m;
              if (p < 0) break;
              if (lows[p]! < mnLow) mnLow = lows[p]!;
              if (closes[p]! > mxCls) mxCls = closes[p]!;
            }
            if (px - mnLow >= awayAtr * at && mxCls <= px + 0.3 * at) {
              hasBear2nd = true;
              bear2ndExt = ext;
              bear2ndInn = inn;
              break;
            }
          }
        }
      }
      resPx.push(ext);
      resAtr.push(effAtr);
      resBar.push(i);
      roomRes.push(ext);
      roomRAtr.push(effAtr);
      if (resPx.length > 60) {
        resPx.shift();
        resAtr.shift();
        resBar.shift();
      }
      if (roomRes.length > 60) {
        roomRes.shift();
        roomRAtr.shift();
      }
    }

    if (
      rng1 / Math.max(effAtr, 1e-10) >= 0.75 &&
      closes[i - 1]! < opens[i - 1]! &&
      closes[i]! > highs[i - 1]! &&
      closes[i]! >= highs[i]! - rng * 0.38 &&
      hi40p - lows[i - 1]! >= 1.3 * effAtr
    ) {
      const ext = lows[i - 1]!;
      const inn = Math.max(opens[i - 1]!, closes[i - 1]!);
      if (is4h) {
        for (let idx = supPx.length - 1; idx >= 0; idx--) {
          const px = supPx[idx]!;
          const at = supAtr[idx]!;
          const b = supBar[idx]!;
          const age = i - b;
          if (age >= minAgeBars && Math.abs(ext - px) <= bandAtr * Math.max(effAtr, at)) {
            const lk = Math.min(200, age);
            let mxHigh = highs[i]!;
            let mnCls = closes[i]!;
            for (let m = 0; m <= lk; m++) {
              const p = i - m;
              if (p < 0) break;
              if (highs[p]! > mxHigh) mxHigh = highs[p]!;
              if (closes[p]! < mnCls) mnCls = closes[p]!;
            }
            if (mxHigh - px >= awayAtr * at && mnCls >= px - 0.3 * at) {
              hasBull2nd = true;
              bull2ndExt = ext;
              bull2ndInn = inn;
              break;
            }
          }
        }
      }
      supPx.push(ext);
      supAtr.push(effAtr);
      supBar.push(i);
      roomSup.push(ext);
      roomSAtr.push(effAtr);
      if (supPx.length > 60) {
        supPx.shift();
        supAtr.shift();
        supBar.shift();
      }
      if (roomSup.length > 60) {
        roomSup.shift();
        roomSAtr.shift();
      }
    }

    // Step 1 & Step 2
    if (state === 2) {
      const hitSl = ordDir === 1 ? lows[i]! <= ordSl : highs[i]! >= ordSl;
      const hitTp = ordDir === 1 ? highs[i]! >= ordTp : lows[i]! <= ordTp;
      if (hitSl || hitTp) {
        state = 0;
        ordDir = 0;
      }
    } else if (state === 1 && i > ordArmBar) {
      const hitSl = ordDir === 1 ? lows[i]! <= ordSl : highs[i]! >= ordSl;
      const hitLim = ordDir === 1 ? lows[i]! <= ordLimit : highs[i]! >= ordLimit;
      if (hitLim) {
        if (hitSl) {
          state = 0;
          ordDir = 0;
        } else {
          state = 2;
          if (i >= WARMUP) {
            signals.push({
              barIndex: i,
              barTime: bars[i]!.time,
              indicator: "اپکس 1  به 1",
              side: ordDir === 1 ? "long" : "short",
              entry: ordLimit,
              sl: ordSl,
              tp: ordTp,
              rr: effRr,
              atr: ordAtr,
              reason: `${ordKind} (${tf})`,
            });
          }
        }
      } else if (hitSl || i - ordArmBar >= ordExp) {
        state = 0;
        ordDir = 0;
      }
    }

    const tryArmOrder = (
      dir: 1 | -1,
      kind: string,
      lim: number,
      sl: number,
      exp: number,
      dispMin: number,
      roomReq: boolean,
    ) => {
      const sd = Math.abs(lim - sl);
      const tpPx = dir === 1 ? lim + effRr * sd : lim - effRr * sd;
      const disp =
        dir === 1
          ? (closes[i]! - lim) / Math.max(sd, 1e-10)
          : (lim - closes[i]!) / Math.max(sd, 1e-10);
      const rmOk = !roomReq || isRoomClear(dir, lim, tpPx);
      const ok = sd >= lim * 0.0025 && disp >= dispMin && rmOk;
      if (!ok) return false;
      state = 1;
      ordDir = dir;
      ordKind = kind;
      ordLimit = lim;
      ordSl = sl;
      ordTp = tpPx;
      ordArmBar = i;
      ordExp = exp;
      ordAtr = baseAtr;
      return true;
    };

    // Step 3: Arm on Confirmed Bar Close
    if (i >= WARMUP && state === 0) {
      if (is5m) {
        if (vr5 <= 1.22 && dist84 <= 3.0 && bodyR >= 0.55) {
          const pb2Down = closes[i - 1]! < opens[i - 1]! && closes[i - 2]! < opens[i - 2]!;
          const pb2Up = closes[i - 1]! > opens[i - 1]! && closes[i - 2]! > opens[i - 2]!;
          if (
            pb2Down &&
            htf1Bull &&
            htf2Bull &&
            ema21[i]! > ema55[i]! &&
            ema55[i]! > ema84[i]! &&
            lows[i - 1]! <= ema21[i]! &&
            closes[i]! > highs[i - 1]!
          ) {
            const ext = Math.min(lows[i]!, lows[i - 1]!, lows[i - 2]!);
            const lim = ext + 0.35 * (closes[i]! - ext);
            const sl = ext - 1.9 * ltfAtr;
            tryArmOrder(1, "PullbackL1", lim, sl, 4, 0.35, true);
          } else if (
            pb2Up &&
            htf1Bear &&
            htf2Bear &&
            ema21[i]! < ema55[i]! &&
            ema55[i]! < ema84[i]! &&
            highs[i - 1]! >= ema21[i]! &&
            closes[i]! < lows[i - 1]!
          ) {
            const ext = Math.max(highs[i]!, highs[i - 1]!, highs[i - 2]!);
            const lim = ext - 0.35 * (ext - closes[i]!);
            const sl = ext + 1.9 * ltfAtr;
            tryArmOrder(-1, "PullbackL1", lim, sl, 4, 0.35, true);
          }
        }
      } else if (is15m) {
        if (vr5 <= 1.15) {
          const bHi = Math.max(highs[i - 2]!, highs[i - 3]!, highs[i - 4]!, highs[i - 5]!);
          const bLo = Math.min(lows[i - 2]!, lows[i - 3]!, lows[i - 4]!, lows[i - 5]!);
          if (bHi - bLo <= 1.65 * effAtr && bHi > bLo) {
            if (
              highs[i - 1]! > bHi &&
              closes[i]! < bLo &&
              closes[i]! < opens[i]! &&
              htf1Bear &&
              ema21[i]! < ema55[i]!
            ) {
              const ext = Math.max(highs[i - 1]!, highs[i]!);
              const inn = Math.min(bLo, opens[i - 1]!, closes[i - 1]!);
              const lim = ext - 0.05 * (ext - inn);
              const sl = ext + 1.95 * effAtr;
              tryArmOrder(-1, "BaseSH", lim, sl, 4, 0.9, true);
            } else if (
              lows[i - 1]! < bLo &&
              closes[i]! > bHi &&
              closes[i]! > opens[i]! &&
              htf1Bull &&
              ema21[i]! > ema55[i]!
            ) {
              const ext = Math.min(lows[i - 1]!, lows[i]!);
              const inn = Math.max(bHi, opens[i - 1]!, closes[i - 1]!);
              const lim = ext + 0.05 * (inn - ext);
              const sl = ext - 1.95 * effAtr;
              tryArmOrder(1, "BaseSH", lim, sl, 4, 0.9, true);
            }
          }
          if (state === 0 && bodyR >= 0.5) {
            if (
              highs[i - 1]! > swHip &&
              closes[i]! < swHip &&
              closes[i]! < lows[i - 1]! &&
              closes[i]! < opens[i]! &&
              htf1StackBear &&
              ema21[i]! < ema55[i]!
            ) {
              const ext = Math.max(highs[i - 1]!, highs[i]!);
              const inn = Math.min(opens[i - 1]!, closes[i - 1]!);
              const lim = ext - 0.05 * (ext - inn);
              const sl = ext + 1.95 * effAtr;
              tryArmOrder(-1, "SweepCov", lim, sl, 4, 0.9, true);
            } else if (
              lows[i - 1]! < swLop &&
              closes[i]! > swLop &&
              closes[i]! > highs[i - 1]! &&
              closes[i]! > opens[i]! &&
              htf1StackBull &&
              ema21[i]! > ema55[i]!
            ) {
              const ext = Math.min(lows[i - 1]!, lows[i]!);
              const inn = Math.max(opens[i - 1]!, closes[i - 1]!);
              const lim = ext + 0.05 * (inn - ext);
              const sl = ext - 1.95 * effAtr;
              tryArmOrder(1, "SweepCov", lim, sl, 4, 0.9, true);
            }
          }
          if (state === 0 && !isSov && aprPct <= 0.3 && bodyR >= 0.55) {
            const pb2Down = closes[i - 1]! < opens[i - 1]! && closes[i - 2]! < opens[i - 2]!;
            const pb2Up = closes[i - 1]! > opens[i - 1]! && closes[i - 2]! > opens[i - 2]!;
            const angLong = htf1Ang >= 15.0 && htf1Ang <= 45.0;
            const angShrt = -htf1Ang >= 15.0 && -htf1Ang <= 45.0;
            if (
              pb2Down &&
              htf1Bull &&
              htf2Bull &&
              angLong &&
              ema21[i]! > ema55[i]! &&
              ema55[i]! > ema84[i]! &&
              lows[i - 1]! <= ema21[i]! &&
              closes[i]! > highs[i - 1]!
            ) {
              const ext = Math.min(lows[i]!, lows[i - 1]!, lows[i - 2]!);
              const lim = ext + 0.35 * (closes[i]! - ext);
              const sl = ext - 1.9 * ltfAtr;
              tryArmOrder(1, "PullbackL1", lim, sl, 4, 0.35, true);
            } else if (
              pb2Up &&
              htf1Bear &&
              htf2Bear &&
              angShrt &&
              ema21[i]! < ema55[i]! &&
              ema55[i]! < ema84[i]! &&
              highs[i - 1]! >= ema21[i]! &&
              closes[i]! < lows[i - 1]!
            ) {
              const ext = Math.max(highs[i]!, highs[i - 1]!, highs[i - 2]!);
              const lim = ext - 0.35 * (ext - closes[i]!);
              const sl = ext + 1.9 * ltfAtr;
              tryArmOrder(-1, "PullbackL1", lim, sl, 4, 0.35, true);
            }
          }
        }
      } else {
        // 1h / 4h
        if ((is4h || is1h) && bodyR >= 0.5 && (!is4h || vr5 <= 1.15)) {
          const swOff = is4h ? 0.15 : 0.0;
          const swDisp = is4h ? 0.55 : 0.75;
          const swRoom = is4h;
          if (
            lows[i - 1]! < swLop &&
            closes[i]! > swLop &&
            closes[i]! > highs[i - 1]! &&
            closes[i]! > opens[i]! &&
            htf1StackBull &&
            htf2Bull &&
            ema21[i]! > ema55[i]!
          ) {
            const ext = Math.min(lows[i - 1]!, lows[i]!);
            const inn = Math.max(opens[i - 1]!, closes[i - 1]!);
            const lim = ext + swOff * (inn - ext);
            const sl = ext - 1.75 * effAtr;
            tryArmOrder(1, "SweepCov", lim, sl, 4, swDisp, swRoom);
          } else if (
            highs[i - 1]! > swHip &&
            closes[i]! < swHip &&
            closes[i]! < lows[i - 1]! &&
            closes[i]! < opens[i]! &&
            htf1StackBear &&
            htf2Bear &&
            ema21[i]! < ema55[i]!
          ) {
            const ext = Math.max(highs[i - 1]!, highs[i]!);
            const inn = Math.min(opens[i - 1]!, closes[i - 1]!);
            const lim = ext - swOff * (ext - inn);
            const sl = ext + 1.75 * effAtr;
            tryArmOrder(-1, "SweepCov", lim, sl, 4, swDisp, swRoom);
          }
        }
        if (state === 0) {
          const slM = is4h ? 1.85 : 1.5;
          const dispM = is4h ? 0.9 : 1.0;
          const expB = 3;
          const regOk = is1h
            ? bodyR >= 0.55 && dist84 <= 3.5 && vr5 >= 1.0
            : aprPct <= 1.5;
          if (regOk) {
            const bHi = Math.max(highs[i - 2]!, highs[i - 3]!, highs[i - 4]!, highs[i - 5]!);
            const bLo = Math.min(lows[i - 2]!, lows[i - 3]!, lows[i - 4]!, lows[i - 5]!);
            if (bHi - bLo <= 1.5 * effAtr && bHi > bLo) {
              if (
                highs[i - 1]! > bHi &&
                closes[i]! < bLo &&
                closes[i]! < opens[i]! &&
                htf1Bear &&
                ema21[i]! < ema55[i]!
              ) {
                const ext = Math.max(highs[i - 1]!, highs[i]!);
                const inn = Math.min(bLo, opens[i - 1]!, closes[i - 1]!);
                const lim = ext + 0.1 * (ext - inn);
                const sl = ext + slM * effAtr;
                tryArmOrder(-1, "BaseSH", lim, sl, expB, dispM, true);
              } else if (
                lows[i - 1]! < bLo &&
                closes[i]! > bHi &&
                closes[i]! > opens[i]! &&
                htf1Bull &&
                ema21[i]! > ema55[i]!
              ) {
                const ext = Math.min(lows[i - 1]!, lows[i]!);
                const inn = Math.max(bHi, opens[i - 1]!, closes[i - 1]!);
                const lim = ext - 0.1 * (inn - ext);
                const sl = ext - slM * effAtr;
                tryArmOrder(1, "BaseSH", lim, sl, expB, dispM, true);
              }
            }
            if (state === 0 && is4h) {
              if (hasBear2nd && htf1Bear && ema21[i]! < ema55[i]!) {
                const lim = bear2ndExt + 0.1 * (bear2ndExt - bear2ndInn);
                const sl = bear2ndExt + slM * effAtr;
                tryArmOrder(-1, "2ndTest", lim, sl, expB, dispM, true);
              } else if (hasBull2nd && htf1Bull && ema21[i]! > ema55[i]!) {
                const lim = bull2ndExt - 0.1 * (bull2ndInn - bull2ndExt);
                const sl = bull2ndExt - slM * effAtr;
                tryArmOrder(1, "2ndTest", lim, sl, expB, dispM, true);
              }
            }
          }
        }
      }
    }
  }

  const lastBar = bars[n - 1];
  const armAge = state === 1 ? n - 1 - ordArmBar : 0;
  const armedSetup: ArmedSetup | null =
    state === 1 && ordDir !== 0 && ordArmBar >= WARMUP && bars[ordArmBar]
      ? {
          indicator: "اپکس 1  به 1",
          side: ordDir === 1 ? "long" : "short",
          entry: ordLimit,
          sl: ordSl,
          tp: ordTp,
          rr: effRr,
          atr: ordAtr || catr[n - 1] || 0,
          armAge,
          ftcWait: ordExp,
          armedBarIndex: ordArmBar,
          armedBarTime: bars[ordArmBar]!.time,
          reason: `${ordKind} (${tf})`,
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
