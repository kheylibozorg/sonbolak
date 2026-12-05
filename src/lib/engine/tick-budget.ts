import { HTF2_OF, HTF_OF, TF_MS, type Timeframe } from "./types.ts";

export const MIN_SCAN_BUDGET_MS = 3_500;
export const SCAN_MIN_REMAINING_MS = 600;

export function computePreScanDeadline(opts: {
  t0: number;
  totalBudgetMs: number;
  hasDueTfs: boolean;
}): number {
  const budget = Math.max(1_500, opts.totalBudgetMs);
  if (!opts.hasDueTfs) {
    return opts.t0 + Math.max(1_500, budget - 800);
  }
  const reserve = Math.min(MIN_SCAN_BUDGET_MS, Math.floor(budget * 0.5));
  return opts.t0 + Math.max(1_500, budget - reserve);
}

export function canStartChartScan(opts: {
  now: number;
  deadline: number;
  hasDueTfs: boolean;
}): boolean {
  if (!opts.hasDueTfs) return false;
  return opts.now + SCAN_MIN_REMAINING_MS < opts.deadline;
}

export function remainingTimeoutMs(opts: {
  now: number;
  deadline: number;
  maxMs: number;
  minGuardMs?: number;
}): number {
  const guard = opts.minGuardMs ?? 200;
  const rem = opts.deadline - opts.now - guard;
  if (!Number.isFinite(rem) || rem <= 0) return 0;
  return Math.min(opts.maxMs, rem);
}

export function canLaunchScanWorker(opts: {
  tried: number;
  now: number;
  deadline: number;
  guardMs?: number;
}): boolean {
  if (opts.tried <= 0) return true;
  const guard = opts.guardMs ?? 450;
  return opts.now < opts.deadline - guard;
}

export function splitQueueKlineKeys(opts: {
  pendingOrders: Array<{ symbol: string; timeframe: string; indicator?: string }>;
  watchOrders: Array<{ symbol: string; timeframe: string; indicator?: string }>;
}): { pendingKeys: string[]; watchKeys: string[] } {
  const seen = new Set<string>();
  const pendingKeys: string[] = [];
  const watchKeys: string[] = [];

  function addOrderKeys(symbol: string, rawTf: string, target: string[], indicator?: string) {
    const tf: Timeframe = rawTf in TF_MS ? (rawTf as Timeframe) : "5m";
    const extraSet = new Set<string>();
    if (tf === "5m") {
      extraSet.add("4h");
      if (indicator === "ketex 1" || indicator === "ketex 2") {
        extraSet.add("1d");
      }
      if (indicator === "عن ورژن 6" || indicator === "عن ورژن 7") {
        extraSet.add("5h");
      }
    } else if (tf === "15m") {
      extraSet.add("1d");
      if (indicator === "عن ورژن 6" || indicator === "عن ورژن 7") {
        extraSet.add("16h");
      }
    } else if (tf === "1h") {
      if (indicator === "fractal limit 1.15R" || indicator === "عن ورژن 6" || indicator === "عن ورژن 7") {
        extraSet.add("16h");
        extraSet.add("3d");
      }
    } else if (tf === "4h") {
      if (indicator === "ketex 1" || indicator === "ketex 2") {
        extraSet.add("4d");
      }
      if (indicator === "عن ورژن 6" || indicator === "عن ورژن 7") {
        extraSet.add("16h");
        extraSet.add("3d");
      }
    }
    for (const k of [
      `${symbol}|${tf}`,
      `${symbol}|5m`,
      `${symbol}|${HTF_OF[tf]}`,
      `${symbol}|${HTF2_OF[tf]}`,
      ...Array.from(extraSet).map((etf) => `${symbol}|${etf}`),
    ]) {
      if (seen.has(k)) continue;
      seen.add(k);
      target.push(k);
    }
  }

  for (const o of opts.pendingOrders) {
    addOrderKeys(o.symbol, o.timeframe, pendingKeys, o.indicator);
  }
  for (const w of opts.watchOrders) {
    addOrderKeys(w.symbol, w.timeframe, watchKeys, w.indicator);
  }

  return { pendingKeys, watchKeys };
}

export function shouldReuseDbUniverse(opts: {
  force: boolean;
  storedVenue: string | null | undefined;
  bookVenue: string;
  rowCount: number;
  isFallback: boolean;
  latestUpdatedAtMs: number;
  nowMs: number;
  ttlMs: number;
}): boolean {
  if (opts.force) return false;
  if (!opts.storedVenue || opts.storedVenue !== opts.bookVenue) return false;
  if (opts.rowCount < 8 || opts.isFallback) return false;
  if (!Number.isFinite(opts.latestUpdatedAtMs) || opts.latestUpdatedAtMs <= 0) return false;
  const age = opts.nowMs - opts.latestUpdatedAtMs;
  return age >= -60_000 && age < opts.ttlMs;
}
