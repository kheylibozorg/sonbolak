import { runApex15Engine } from "./apex15.ts";
import { runApex1To1Engine } from "./apex1to1.ts";
import { runApex2Engine } from "./apex2.ts";
import { runCompression6Engine } from "./compression6.ts";
import { runCompression7Engine } from "./compression7.ts";
import { runDbdEngine } from "./dbd.ts";
import { runFractal115Engine } from "./fractal115.ts";
import { runKetex1Engine } from "./ketex1.ts";
import { runKetex2Engine } from "./ketex2.ts";
import { resample } from "./math.ts";
import { runRangeEngine } from "./range.ts";
import {
  SCAN_RULE,
  TF_MS,
  type ArmedSetup,
  type Bar,
  type EngineResult,
  type HtfMap,
  type IndicatorName,
  type KlineTf,
  type Signal,
  type Timeframe,
} from "./types.ts";

export function runIndicator(
  bars: Bar[],
  tf: Timeframe,
  name: IndicatorName,
  htfBars?: Bar[],
  htf2Bars?: Bar[],
  htfMap?: HtfMap,
): EngineResult {
  switch (name) {
    case "APEX_1.5R":
      return runApex15Engine(bars, tf, htfBars, htf2Bars, htfMap);
    case "APEX_2R":
      return runApex2Engine(bars, tf, htfBars, htf2Bars, htfMap);
    case "اپکس 1  به 1":
      return runApex1To1Engine(bars, tf, htfBars, htf2Bars, htfMap);
    case "dbd":
      return runDbdEngine(bars, tf, htfBars, htf2Bars, htfMap);
    case "fractal limit 1.15R":
      return runFractal115Engine(bars, tf, htfBars, htf2Bars, htfMap);
    case "ketex 1":
      return runKetex1Engine(bars, tf, htfBars, htf2Bars, htfMap);
    case "ketex 2":
      return runKetex2Engine(bars, tf, htfBars, htf2Bars, htfMap);
    case "range":
      return runRangeEngine(bars, tf, htfBars, htf2Bars, htfMap);
    case "عن ورژن 6":
      return runCompression6Engine(bars, tf, htfBars, htf2Bars, htfMap);
    case "عن ورژن 7":
      return runCompression7Engine(bars, tf, htfBars, htf2Bars, htfMap);
    default: {
      const exhaustive: never = name;
      throw new Error(`Unknown engine: ${String(exhaustive)}`);
    }
  }
}

/** Drop the still-forming candle. Never slice blindly — at exact close the last row is already closed. */
export function onlyClosedBars(bars: Bar[], tf: KlineTf, now = Date.now()): Bar[] {
  const ms = TF_MS[tf];
  return bars.filter((b) => Number.isFinite(b.time) && b.time + ms <= now + 2000);
}

/** Resample closed lower-timeframe bars into strictly closed target-timeframe buckets. */
export function resampleClosed(bars: Bar[], targetTf: KlineTf, now = Date.now()): Bar[] {
  return onlyClosedBars(resample(bars, TF_MS[targetTf]), targetTf, now);
}

export function scanBarClosed(
  bars: Bar[],
  tf: Timeframe,
  htfBars?: Bar[],
  lastN = 1,
  htf2Bars?: Bar[],
  names?: readonly IndicatorName[],
  htfMap?: HtfMap,
): Signal[] {
  const list = names === undefined ? SCAN_RULE[tf] : names;
  if (!bars.length || !list.length) return [];
  const n = Math.max(1, Math.min(8, lastN));
  const want = new Set(bars.slice(-n).map((b) => b.time));
  const found: Signal[] = [];
  for (const name of list) {
    try {
      const res = runIndicator(bars, tf, name, htfBars, htf2Bars, htfMap);
      for (const sig of res.signals) {
        if (!want.has(sig.barTime)) continue;
        found.push(sig);
      }
    } catch {
      /* isolate single engine failure so remaining engines continue scanning */
    }
  }
  return found;
}

export function scanArmedClosed(
  bars: Bar[],
  tf: Timeframe,
  htfBars?: Bar[],
  htf2Bars?: Bar[],
  names?: readonly IndicatorName[],
  htfMap?: HtfMap,
): ArmedSetup[] {
  const list = names === undefined ? SCAN_RULE[tf] : names;
  if (!bars.length || !list.length) return [];
  const found: ArmedSetup[] = [];
  for (const name of list) {
    try {
      const res = runIndicator(bars, tf, name, htfBars, htf2Bars, htfMap);
      if (res.armedSetups && res.armedSetups.length) {
        found.push(...res.armedSetups);
      } else if (res.armedSetup) {
        found.push(res.armedSetup);
      }
    } catch {
      /* isolate single engine failure so remaining engines continue scanning */
    }
  }
  return found;
}

export function allSignals(
  bars: Bar[],
  tf: Timeframe,
  name: IndicatorName,
  htfBars?: Bar[],
  htf2Bars?: Bar[],
  htfMap?: HtfMap,
) {
  return runIndicator(bars, tf, name, htfBars, htf2Bars, htfMap).signals;
}

export { resample };
export { TF_MS, HTF_MS, type ArmedSetup } from "./types.ts";
