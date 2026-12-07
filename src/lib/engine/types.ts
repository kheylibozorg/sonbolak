export type Timeframe = "5m" | "15m" | "1h" | "4h";
export type KlineTf =
  | Timeframe
  | "20m"
  | "30m"
  | "80m"
  | "2h"
  | "5h"
  | "16h"
  | "1d"
  | "3d"
  | "4d"
  | "1w";
export type Side = "long" | "short";
export type IndicatorName =
  | "fractal limit 1.15R"
  | "ketex 1"
  | "ketex 2"
  | "range"
  | "رنجعلی_سنجاقک"
  | "عن ورژن 6"
  | "عن ورژن 7";

export type VenueId = "paper" | "hyperliquid" | "lighter" | "aster" | "ourbit";
export type TradeMode = "paper" | "live";
export type SidesFilter = "Both" | "Long" | "Short";

export type Bar = {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
};

export type HtfMap = Partial<Record<KlineTf, Bar[]>>;

export const INDICATOR_LABEL: Record<IndicatorName, string> = {
  "fractal limit 1.15R": "fractal limit 1.15R",
  "ketex 1": "ketex 1",
  "ketex 2": "ketex 2",
  range: "range",
  "رنجعلی_سنجاقک": "رنجعلی_سنجاقک",
  "عن ورژن 6": "عن ورژن 6",
  "عن ورژن 7": "عن ورژن 7",
};

export function indicatorLabel(name: string): string {
  if (name in INDICATOR_LABEL) return INDICATOR_LABEL[name as IndicatorName];
  return name;
}

export type NativeExitRules = {
  /** Scaled exit TP1 price (e.g. ketex 1 +1.0R, ketex 2 +0.45/0.55R). */
  tp1?: number;
  /** Fraction of qty closed at TP1 (e.g. ketex 1 0.50, ketex 2 0.58/0.60). Remaining qty moves SL to BE. */
  tp1Frac?: number;
  /** R multiple trigger to move stop to entry + beOffsetR * risk. */
  beAtR?: number;
  /** Offset in R for BE stop placement. */
  beOffsetR?: number;
  /** Step-2 trailing trigger in R. */
  be2AtR?: number;
  /** Offset in R for step-2 trailing stop placement. */
  be2OffsetR?: number;
  /** Only evaluate BE/trail steps on closed chart-TF bars rather than intrabar 5m wicks. */
  beCloseOnly?: boolean;
  /** Dynamic BE fee buffer as fraction of entry price (e.g. 0.0008 = 0.08%, 0.0006 = 0.06%). */
  beOffsetPct?: number;
  /** Minimum R profit lock added on top of entry fee buffer when rebasing BE (e.g. 0.14 on compression v6/v7). */
  beFeeMinLockR?: number;
  /** Max bars held after fill before time-stop exit. */
  maxHoldBars?: number;
  /** Cancel resting limit if TP (or TP1 when splitBe) is reached before fill. */
  cancelOnTp?: boolean;
  /** Front-run invalidation R multiple before fill (e.g. compression v6/v7 2.0/2.3R). */
  frontRunR?: number;
  /** Pre-fill SL cancellation requires bar close past SL rather than intrabar wick (range). */
  slCloseConfirm?: boolean;
  /** Gap-open guard: if bar opens past limit and tags backwards, cancel rather than fill. */
  openGapGuard?: boolean;
  /** Stateless 1-bar cancel/replace behavior. */
  replaceEveryBar?: boolean;
};

export type Signal = NativeExitRules & {
  barIndex: number;
  barTime: number;
  indicator: IndicatorName;
  side: Side;
  entry: number;
  sl: number;
  tp: number;
  rr: number;
  atr: number;
  reason: string;
};

export type ArmedSetup = NativeExitRules & {
  indicator: IndicatorName;
  side: Side;
  entry: number;
  sl: number;
  tp: number;
  rr: number;
  atr: number;
  armAge: number;
  ftcWait: number;
  armedBarIndex: number;
  armedBarTime: number;
  reason: string;
};

export type EngineResult = {
  signals: Signal[];
  lastAtr: number;
  lastClose: number;
  lastBias: "LONG" | "SHORT" | "FLAT";
  armed: "LONG" | "SHORT" | null;
  armedSetup?: ArmedSetup | null;
  armedSetups?: ArmedSetup[];
};

export type RangeProfile = "auto" | "sniper" | "balanced";
export type Compression7Profile = "sniper90plus" | "sniper" | "balanced" | "aggressive";
export type EngineProfile = RangeProfile | Compression7Profile;

export type EngineRunOptions = {
  profile?: EngineProfile;
};

export const FEE_BPS = 4;
/** Longest custom ATR length is 264. Signals before this bar are noise. */
export const WARMUP = 266;

export const TF_MS: Record<KlineTf, number> = {
  "5m": 5 * 60 * 1000,
  "15m": 15 * 60 * 1000,
  "20m": 20 * 60 * 1000,
  "30m": 30 * 60 * 1000,
  "1h": 60 * 60 * 1000,
  "80m": 80 * 60 * 1000,
  "2h": 2 * 60 * 60 * 1000,
  "4h": 4 * 60 * 60 * 1000,
  "5h": 5 * 60 * 60 * 1000,
  "16h": 16 * 60 * 60 * 1000,
  "1d": 24 * 60 * 60 * 1000,
  "3d": 3 * 24 * 60 * 60 * 1000,
  "4d": 4 * 24 * 60 * 60 * 1000,
  "1w": 7 * 24 * 60 * 60 * 1000,
};

/** @deprecated alias — same map as TF_MS */
export const HTF_MS = TF_MS;

/** Pine htfOf() — 4x */
export const HTF_OF: Record<Timeframe, KlineTf> = {
  "5m": "15m",
  "15m": "1h",
  "1h": "4h",
  "4h": "1d",
};

/** Pine htf2Of() — 16x */
export const HTF2_OF: Record<Timeframe, KlineTf> = {
  "5m": "1h",
  "15m": "4h",
  "1h": "1d",
  "4h": "1w",
};

export const ALL_INDICATORS: IndicatorName[] = [
  "fractal limit 1.15R",
  "ketex 1",
  "ketex 2",
  "range",
  "رنجعلی_سنجاقک",
  "عن ورژن 6",
  "عن ورژن 7",
];

export const SCAN_RULE: Record<Timeframe, IndicatorName[]> = {
  "5m": [...ALL_INDICATORS],
  "15m": [...ALL_INDICATORS],
  "1h": [...ALL_INDICATORS],
  "4h": [...ALL_INDICATORS],
};
