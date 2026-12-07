import { fetchKlinesCached } from "@/lib/market/klines";
import { asterCooldownRemainingMs, isAsterWeightNearLimit } from "@/lib/market/aster-rate";
import { FALLBACK_UNIVERSE, fetchUniverse, fetchVenueUniverse, filterByMinCap, minCapUsd, looksLikeFallbackUniverse } from "@/lib/market/universe";
import { fetchVenueLastPrice } from "@/lib/market/venues";
import { onlyClosedBars, resampleClosed, runIndicator, scanArmedClosed, type ArmedSetup } from "@/lib/engine/run";
import {
  getEngineProfile,
  isEngineCapAllowed,
  isEngineOn,
  isSideOn,
  parseEngineCaps,
  parseEngineGates,
  parseEngineProfiles,
  parseMarginMode,
  parseSideGates,
  parseTfSideGates,
  scanNames,
} from "@/lib/engine/engine-gates";
import {
  PAPER_MAKER_BPS,
  PAPER_MIN_NOTIONAL_USD,
  PAPER_TAKER_BPS,
  applyPaperSlippage,
  estimatePaperFee,
  estimatePaperFundingUsd,
  exitPathBars,
  origStopPx,
  paperAvailableUsd,
  paperCrossCollateralUsd,
  paperPositionUpl,
  paperSlippageBps,
  pathExcursion,
  rebaseStopsFromFill,
  resolveLimitFill5mTime,
  closeFromVenueTrades,
  sizePosition,
  walkPath,
  netClosePnl,
  netPnlR,
  liveFillReverted,
} from "@/lib/engine/paper";
import { capitalPctForLeverage, DEFAULT_CAPITAL_PCT, parseCapitalBase, parseLevSizeTiers } from "@/lib/engine/lev-size";
import {
  barFillKey,
  fillCoin,
  heldCoins as coinsHeld,
  concurrentOpenCount,
  clampMaxPositions,
  leverageOverCap,
  marginOverBudget,
  countHtfOpen,
  clampHtfMaxPositions,
  isHtfTf,
} from "@/lib/engine/fill-gates";
import {
  canQueueLimitOrder,
  evaluatePendingLimit,
  isValidLimitGeometry,
} from "@/lib/engine/limit-queue";
import {
  MAX_WATCH_QUEUE_SIZE,
  approachDistanceAtr,
  clampMaxLimitQueue,
  pickSwapVictim,
  rankQueueCandidates,
  resolveSmartLimitTtlBars,
  shouldStageInWatchQueue,
  type ActivePendingOrderView,
} from "@/lib/engine/smart-queue";
import {
  canLaunchScanWorker,
  canStartChartScan,
  computePreScanDeadline,
  remainingTimeoutMs,
  shouldReuseDbUniverse,
  splitQueueKlineKeys,
} from "@/lib/engine/tick-budget";
import { selectExcessToClose } from "@/lib/engine/excess-trim";
import { atr as calcAtr, computeBeOffsetR } from "@/lib/engine/math";
import {
  canFlattenAtBreakevenProfit,
  classifyVenueExitReason,
  findConflictingOpenPositionIds,
  hasMatchingLiveOpenPosition,
  isProtectionMatched,
  matchVenuePositionToDesk,
  resolveProtectionPlan,
  shouldAdoptInsteadOfCancel,
  shouldRollbackRestingLimit,
  syncLiveStopsWithVenueEntry,
} from "@/lib/engine/live-reconcile";
import {
  FEE_BPS,
  HTF2_OF,
  HTF_OF,
  TF_MS,
  WARMUP,
  type Bar,
  type EngineProfile,
  type HtfMap,
  type IndicatorName,
  type KlineTf,
  type Timeframe,
  type VenueId,
} from "@/lib/engine/types";
import {
  dueTimeframes,
  interleaveSlices,
  latestClosedOpen,
  nextTfCursor,
  parseCursors,
  prefixCompleted,
  type TfCursor,
} from "@/lib/engine/scan-schedule";
import { bookVenue, chartHostLabel, coinOf, getAdapter, resolveMaxLeverage, sameCoin, venueSymbol } from "@/lib/exchanges/registry";
import { venueMaxLeverage, loadPublicLeverageMaps } from "@/lib/exchanges/leverage";
import { capLeverage, normalizeLeverageRange, stackedUserLevCap } from "@/lib/exchanges/lev-cap";
import type { ExchangeAccount, ExchangeAdapter, PlaceOrderResult, PositionSnapshot, ProtectionSnapshot, VenueOpenOrder } from "@/lib/exchanges/types";
import { readVenueWallet, usedMarginUsd, attachAvailable } from "@/lib/exchanges/wallet";
import {
  alreadyFilled,
  acquireTickLock,
  bumpEquity,
  cancelLimitOrder,
  closePosition,
  demoteLimitOrderToWatch,
  dropOrphanFill,
  getPositionById,
  getSettings,
  hasLimitOrderForBar,
  heartbeatTickLock,
  insertLimitOrder,
  insertPosition,
  insertSignal,
  latestUniverseUpdatedAt,
  listAnalyzeLimitOrders,
  listBarFills,
  listOpenPositions,
  listOrphanFills,
  listPendingLimitOrders,
  listSignals,
  listUniverse,
  listWatchLimitOrders,
  logScan,
  markLimitOrderFilled,
  markPositionBeMoved,
  markPositionBe2Moved,
  markPositionTp1Hit,
  promoteWatchLimitOrder,
  publicSettings,
  rememberOrphanFill,
  releaseTickLock,
  replaceUniverse,
  setEquity,
  setScanCursor,
  setUniverseVenue,
  snapshotEquity,
  touchTick,
  trimWatchQueueExcess,
  updateLimitOrderDistance,
  updatePendingLimitOrderSetup,
  updatePositionEntryAndStops,
  updatePositionSignalReason,
  upsertWatchLimitOrder,
  markScanProgress,
  type LimitOrderRow,
  type PositionRow,
  type SettingsRow,
} from "./desk.server";
import { notifySignalsTelegram } from "./telegram.server";
import type { TelegramSignal } from "@/lib/telegram";

const SCAN_BARS = 800;
const RESAMPLE_5M_BARS = 1500;
const HTF_SCAN_BARS = 500;
const MIN_BARS = WARMUP + 12;
const SCAN_CONCURRENCY = 4;
const MAX_BATCH = 250;
const UNIVERSE_TTL_MS = 30 * 60_000;
const LOCK_HEARTBEAT_MS = 5_000;

function toEpochMs(raw: unknown): number {
  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isFinite(ms) ? ms : 0;
  }
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : 0;
  if (typeof raw === "string") {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : 0;
  }
  return 0;
}

/**
 * Fixed-bar limit engines whose Pine state machines stay armed until SL-engulfed,
 * TP-without-RTP (when cancelOnTp/frontRunR applies), fill, or TTL expiry —
 * they must never be cancelled mid-flight with "pattern failed" due to transient
 * HTF/bar diffs or internal simulated fills.
 */
function isFixedBarLimitEngine(indicator: string): boolean {
  return indicator === "ketex 1" || indicator === "ketex 2";
}

function hasRequiredHtfBars(
  indicator: string,
  tf: Timeframe,
  barsMap: Map<string, ReturnType<typeof onlyClosedBars>>,
  symbol: string,
): boolean {
  const len = (ktf: KlineTf) => barsMap.get(`${symbol}|${ktf}`)?.length ?? 0;
  if (indicator === "fractal limit 1.15R") {
    if (tf === "5m") {
      return len("5m") >= 240 || (len("30m") > 20 && len("2h") > 20);
    }
    if (tf === "15m") {
      return len("1h") > 20 && len("4h") > 20;
    }
    if (tf === "1h") {
      return len("4h") > 20 && len("1d") > 60;
    }
    return len("1d") > 20 && len("1w") > 10;
  }
  if (indicator === "ketex 1") {
    if (tf === "5m") {
      return (len("5m") >= 240 || (len("20m") > 20 && len("80m") > 20)) && len("1d") > 20;
    }
    if (tf === "15m") {
      return len("1h") > 20 && len("4h") > 20 && len("1d") > 20;
    }
    if (tf === "1h") {
      return len("4h") > 20 && len("1d") > 20;
    }
    return len("1d") > 60;
  }
  if (indicator === "ketex 2") {
    if (tf === "5m") {
      return len("15m") > 20 && len("1h") > 20 && len("1d") > 20;
    }
    if (tf === "15m") {
      return len("1h") > 20 && len("4h") > 20 && len("1d") > 20;
    }
    if (tf === "1h") {
      return len("4h") > 20 && len("1d") > 20;
    }
    return len("1d") > 60;
  }
  if (indicator === "range" || indicator === "رنجعلی_سنجاقک") {
    return len(HTF_OF[tf]) > 20;
  }
  if (indicator === "عن ورژن 6" || indicator === "عن ورژن 7") {
    if (tf === "5m") {
      return (len("5m") >= 240 || (len("20m") > 20 && len("80m") > 20)) && (len("1h") > 20 || len("5h") > 20);
    }
    if (tf === "15m") {
      return len("1h") > 20 && (len("4h") > 20 || len("16h") > 20);
    }
    if (tf === "1h") {
      return (len("4h") > 20 || len("16h") > 20) && (len("1d") > 20 || len("3d") > 20);
    }
    return (len("4h") > 20 || len("16h") > 20) && (len("1d") > 20 || len("3d") > 20) && len("1w") > 10;
  }
  return true;
}

function buildHtfMapFromGetter(
  symbol: string,
  getter: (sym: string, ktf: KlineTf) => Bar[],
  nowMs = Date.now(),
): HtfMap {
  const map: HtfMap = {};
  for (const ktf of ["5m", "15m", "1h", "4h", "5h", "16h", "1d", "1w"] as KlineTf[]) {
    const arr = getter(symbol, ktf);
    if (arr.length > 0) map[ktf] = arr;
  }
  const m5 = map["5m"];
  if (m5 && m5.length > 0) {
    for (const rtf of ["20m", "30m", "80m", "2h"] as const) {
      const explicit = getter(symbol, rtf);
      const resampled = explicit.length > 0 ? explicit : resampleClosed(m5, rtf, nowMs);
      if (resampled.length > 0) map[rtf] = resampled;
    }
  }
  const h1 = map["1h"];
  if (h1 && h1.length > 0 && !map["5h"]?.length) {
    const resampled = resampleClosed(h1, "5h", nowMs);
    if (resampled.length > 0) map["5h"] = resampled;
  }
  const h4 = map["4h"];
  if (h4 && h4.length > 0 && !map["16h"]?.length) {
    const resampled = resampleClosed(h4, "16h", nowMs);
    if (resampled.length > 0) map["16h"] = resampled;
  }
  const d1 = map["1d"];
  if (d1 && d1.length > 0) {
    for (const rtf of ["3d", "4d"] as const) {
      const explicit = getter(symbol, rtf);
      const resampled = explicit.length > 0 ? explicit : resampleClosed(d1, rtf, nowMs);
      if (resampled.length > 0) map[rtf] = resampled;
    }
  }
  return map;
}

function rebaseOptionalPrice(px: number | null | undefined, fromEntry: number, toEntry: number): number | null {
  const n = Number(px);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (!(fromEntry > 0) || !(toEntry > 0) || Math.abs(toEntry - fromEntry) < 1e-12) return n;
  return n + (toEntry - fromEntry);
}

export function tickBudgetMs() {
  const override = Number(process.env.TICK_BUDGET_MS);
  if (Number.isFinite(override) && override >= 3_000) return Math.min(55_000, override);
  if (process.env.VERCEL) {
    const cap = Number(process.env.VERCEL_MAX_DURATION);
    if (Number.isFinite(cap) && cap >= 15) return Math.min(55_000, cap * 1000 - 2_000);
    return 8_000;
  }
  return 45_000;
}

type StampedAsset = Awaited<ReturnType<typeof fetchVenueUniverse>>[number];
let universeCache: { at: number; venue: VenueId; assets: StampedAsset[] } | null = null;

export function clearUniverseCache() {
  universeCache = null;
}

export function hasLiveKeys(s: SettingsRow, venue: VenueId) {
  if (venue === "hyperliquid") {
    const w = (s.hyperliquid_wallet_address ?? "").trim();
    return Boolean(s.hyperliquid_private_key) && /^0x[0-9a-fA-F]{40}$/.test(w);
  }
  if (venue === "lighter") return Boolean(s.lighter_api_private_key && s.lighter_account_index != null);
  if (venue === "aster") {
    const pk = (s.aster_api_secret ?? "").trim();
    if (/^(0x)?[0-9a-fA-F]{64}$/.test(pk)) return true;
    return Boolean(s.aster_api_key && s.aster_api_secret);
  }
  if (venue === "ourbit") return Boolean(s.ourbit_api_key && s.ourbit_api_secret);
  return false;
}

export function accountFrom(s: SettingsRow, venue: VenueId): ExchangeAccount {
  if (venue === "aster") {
    return {
      venue,
      apiKey: s.aster_api_key ?? undefined,
      apiSecret: s.aster_api_secret ?? undefined,
      walletAddress: s.aster_api_key ?? undefined,
      privateKey: s.aster_api_secret ?? undefined,
    };
  }
  if (venue === "ourbit") {
    return { venue, apiKey: s.ourbit_api_key ?? undefined, apiSecret: s.ourbit_api_secret ?? undefined };
  }
  if (venue === "hyperliquid") {
    return {
      venue,
      privateKey: s.hyperliquid_private_key ?? undefined,
      walletAddress: s.hyperliquid_wallet_address ?? undefined,
    };
  }
  return {
    venue: "lighter",
    apiKey: s.lighter_api_key ?? undefined,
    privateKey: s.lighter_api_private_key ?? undefined,
    accountIndex: s.lighter_account_index ?? undefined,
    apiKeyIndex: s.lighter_api_key_index ?? 2,
  };
}

const ORPHAN_MARK = "UNPROTECTED flatten failed";

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout")), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

/** Overlay live venue balance / fill onto the desk payload. Style unchanged. */
export async function overlayLiveSnapshot<
  T extends { mode: string; venue: string; liveEnabled: boolean; equityUsd: number; availableUsd?: number },
>(settings: T, open: PositionRow[], settingsRow?: SettingsRow | null): Promise<{ settings: T; open: PositionRow[] }> {
  const venue = bookVenue(settings.venue);
  if (settings.mode !== "live" || venue === "paper") {
    if (!open.length) return { settings: attachAvailable(settings, open), open };
    const syms = [...new Set(open.map((p) => p.symbol))];
    const marks = new Map<string, number>();
    await mapPool(syms, 4, async (sym) => {
      try {
        const bars = await withTimeout(fetchKlinesCached(sym, "5m", 6, venue), 2500);
        const closed = onlyClosedBars(bars, "5m");
        const last = closed.length ? closed[closed.length - 1] : bars[bars.length - 1];
        const px = Number(last?.close);
        if (Number.isFinite(px) && px > 0) marks.set(sym, px);
      } catch {
        /* keep entry price */
      }
    });
    let totalUpl = 0;
    const mapped = open.map((p) => {
      const mark = marks.get(p.symbol);
      if (mark == null) return p;
      const side = p.side === "short" ? ("short" as const) : ("long" as const);
      const upl = paperPositionUpl(side, Number(p.entry), Number(p.qty), mark);
      totalUpl += upl;
      return { ...p, pnl_usd: upl };
    });
    const used = usedMarginUsd(mapped);
    return {
      settings: {
        ...settings,
        availableUsd: paperAvailableUsd(settings.equityUsd, used, totalUpl),
      },
      open: mapped,
    };
  }
  const row = settingsRow ?? (await getSettings().catch(() => null));
  if (!row || !hasLiveKeys(row, venue)) return { settings: attachAvailable(settings, open), open };
  const adapter = getAdapter(venue);
  if (!adapter) return { settings: attachAvailable(settings, open), open };
  const acc = accountFrom(row, venue);
  let next = settings;
  const [walletSettled, posSettled] = await Promise.allSettled([
    withTimeout(readVenueWallet(adapter, acc), 5000),
    withTimeout(adapter.fetchPositions(acc), 5000),
  ]);
  const w = walletSettled.status === "fulfilled" ? walletSettled.value : null;
  if (w) {
    next = { ...next, equityUsd: w.equity, availableUsd: w.available };
    await setEquity(w.equity).catch(() => undefined);
  } else {
    next = attachAvailable(next, open);
  }
  try {
    if (posSettled.status !== "fulfilled") throw posSettled.reason;
    const vpos = posSettled.value;
    let currentOpen = open;
    const hasMissingOnDesk = vpos.some(
      (vp) => vp.qty > 0 && vp.entry > 0 && !hasMatchingLiveOpenPosition(vp, currentOpen, venue),
    );
    if (hasMissingOnDesk) {
      try {
        const res = await withTimeout(
          reconcileLiveVenuePositions({
            adapter,
            acc,
            venue,
            venueBook: vpos,
            equity: next.equityUsd,
            quick: true,
          }),
          7000,
        );
        if (res.adopted > 0 || res.closedConflicting > 0) {
          currentOpen = await listOpenPositions();
        }
      } catch {
        /* next tick completes full reconciliation */
      }
    }
    if (!currentOpen.length) return { settings: next, open: currentOpen };
    const mapped = currentOpen.map((p) => {
      const side = p.side === "short" ? ("short" as const) : ("long" as const);
      const hit = vpos.find(
        (x) =>
          x.side === side &&
          (sameCoin(x.symbol, p.symbol) || sameCoin(x.symbol, venueSymbol(venue, p.symbol))),
      );
      if (!hit) return p;
      if (p.be_moved || p.tp1_hit) {
        return {
          ...p,
          qty: hit.qty > 0 ? hit.qty : p.qty,
          leverage: hit.leverage > 0 ? hit.leverage : p.leverage,
          pnl_usd: Number.isFinite(hit.upl) ? hit.upl : p.pnl_usd,
        };
      }
      const synced = syncLiveStopsWithVenueEntry({
        side,
        prevEntry: Number(p.entry),
        liveEntry: hit.entry > 0 ? hit.entry : Number(p.entry),
        sl: Number(p.sl),
        origSl: p.orig_sl,
        tp: Number(p.tp),
        atr: p.atr_at_entry,
        rr: p.rr_planned,
      });
      if (synced.changed) {
        updatePositionEntryAndStops(p.id, synced.entry, synced.sl, synced.tp).catch(() => undefined);
      }
      return {
        ...p,
        entry: synced.entry,
        sl: synced.sl,
        orig_sl: synced.sl,
        tp: synced.tp,
        qty: hit.qty > 0 ? hit.qty : p.qty,
        leverage: hit.leverage > 0 ? hit.leverage : p.leverage,
        pnl_usd: Number.isFinite(hit.upl) ? hit.upl : p.pnl_usd,
      };
    });
    return { settings: next, open: mapped };
  } catch {
    return { settings: next, open };
  }
}

async function resolveLiveExit(
  adapter: ExchangeAdapter,
  acc: ExchangeAccount,
  venue: VenueId,
  pos: {
    symbol: string;
    side: string;
    entry: number | string;
    sl: number | string;
    orig_sl?: number | null;
    qty: number | string;
    risk_usd: number | string;
    fees_usd: number | string;
    tp1_hit?: number | null;
    realized_tp1_pnl?: number | null;
    realized_tp1_fees?: number | null;
    opened_at: string;
  },
  fallbackPx: number,
) {
  const side = pos.side as "long" | "short";
  const entry = Number(pos.entry);
  const origPx = origStopPx({
    side,
    entry,
    sl: Number(pos.sl),
    origSl: pos.orig_sl,
    qty: Number(pos.qty),
    risk: Number(pos.risk_usd),
  });
  const slDist = Math.abs(entry - origPx);
  let exit = fallbackPx;
  let pnl: number | null = null;
  let fees: number | null = null;
  let fromVenueTrades = false;
  if (adapter.fetchTrades) {
    try {
      const openedAt = new Date(pos.opened_at).getTime();
      const trades = await adapter.fetchTrades(acc, {
        symbol: venueSymbol(venue, pos.symbol),
        startTime: Math.max(0, openedAt - 15_000),
      });
      const hit = closeFromVenueTrades({ side, entry, trades, openedAt });
      if (hit) {
        exit = hit.exit;
        pnl = hit.pnl;
        fees = hit.fees;
        fromVenueTrades = true;
      }
    } catch {
      /* paper fallback */
    }
  }
  const tp1Pnl = pos.tp1_hit ? Number(pos.realized_tp1_pnl || 0) : 0;
  const tp1Fees = pos.tp1_hit ? Number(pos.realized_tp1_fees || 0) : 0;
  if (pnl == null) {
    const settled = netClosePnl({
      side,
      entry,
      exit,
      qty: Number(pos.qty),
      riskUsd: Number(pos.risk_usd),
      openFee: Number(pos.fees_usd),
    });
    pnl = settled.pnl + tp1Pnl;
    if (fees == null) fees = settled.fees + tp1Fees;
  }
  if (fees == null) {
    const settled = netClosePnl({
      side,
      entry,
      exit,
      qty: Number(pos.qty),
      riskUsd: Number(pos.risk_usd),
      openFee: Number(pos.fees_usd),
    });
    fees = settled.fees + tp1Fees;
  }
  const priceR = slDist > 0 ? (side === "long" ? exit - entry : entry - exit) / slDist : 0;
  const pnlR = netPnlR(pnl, Number(pos.risk_usd), priceR);
  return { exit, pnl, pnlR, fees, fromVenueTrades };
}

async function confirmLiveFill(
  adapter: ExchangeAdapter,
  acc: ExchangeAccount,
  symbol: string,
  sl: number,
  tp: number,
  orderId?: string,
  meta?: { side?: "long" | "short"; qty?: number },
): Promise<PlaceOrderResult> {
  let last: ProtectionSnapshot = { onVenue: false, hasSl: false, hasTp: false, unknown: true };
  let triedRepair = false;
  for (let i = 0; i < 5; i++) {
    try {
      last = await adapter.fetchProtection(acc, { symbol, sl, tp });
      if (!last.unknown && last.onVenue && last.hasSl && last.hasTp) {
        return { ok: true, orderId, message: "fill confirmed · SL/TP on venue" };
      }
      if (!last.unknown && !last.onVenue) break;
      if (!triedRepair && (last.unknown || (last.onVenue && (!last.hasSl || !last.hasTp)))) {
        triedRepair = true;
        let repairSide = meta?.side;
        let repairQty = meta?.qty ?? 0;
        if (!repairSide || !(repairQty > 0)) {
          try {
            const book = await adapter.fetchPositions(acc);
            const hit = book.find((p) => sameCoin(p.symbol, symbol));
            if (hit) {
              repairSide = repairSide ?? hit.side;
              if (!(repairQty > 0) && hit.qty > 0) repairQty = hit.qty;
            }
          } catch {
            /* use hint if present */
          }
        }
        if (repairSide && repairQty > 0 && sl > 0 && tp > 0) {
          await adapter.updateStop(acc, { symbol, side: repairSide, sl, tp, qty: repairQty }).catch(() => undefined);
          await sleep(500);
          continue;
        }
      }
    } catch {
      last = { onVenue: false, hasSl: false, hasTp: false, unknown: true };
    }
    if (i < 4) await sleep(500);
  }
  if (last.unknown) {
    // Do not flatten or stamp ORPHAN_MARK when stop-read timed out/errored; tick audit checks & repairs stops next cycle.
    return { ok: true, orderId, message: "fill open · stop audit queued" };
  }
  if (!last.onVenue) {
    return { ok: false, orderId, message: "live fill not on venue" };
  }
  const why = `live fill missing ${[!last.hasSl && "SL", !last.hasTp && "TP"].filter(Boolean).join("+")}`;
  // Never blindly market-flatten right at fill at a guaranteed fee/slippage loss.
  // Keep the position tracked with ORPHAN_MARK so subsequent ticks repair SL/TP
  // or flatten only once price reaches breakeven + fees + slippage profit.
  return { ok: false, liveOpen: true, orderId, message: `${why} — awaiting stop repair or BE+profit exit` };
}

async function computeRecentAtr(
  symbol: string,
  venue: VenueId,
  cached?: Awaited<ReturnType<typeof fetchKlinesCached>>,
): Promise<number | null> {
  try {
    const raw = cached?.length ? cached : await withTimeout(fetchKlinesCached(symbol, "5m", 48, venue), 2500);
    const bars = onlyClosedBars(raw, "5m");
    if (bars.length < 16) return null;
    const vals = calcAtr(
      bars.map((b) => b.high),
      bars.map((b) => b.low),
      bars.map((b) => b.close),
      14,
    );
    for (let i = vals.length - 1; i >= 0; i--) {
      const v = vals[i];
      if (v != null && Number.isFinite(v) && v > 0) return v;
    }
    return null;
  } catch {
    return null;
  }
}

async function closeConflictingOpenRows(
  symbol: string,
  openRows: PositionRow[],
  venue: VenueId,
): Promise<{ closedCount: number; remaining: PositionRow[] }> {
  const conflictIds = findConflictingOpenPositionIds({ symbol }, openRows, venue);
  if (!conflictIds.length) return { closedCount: 0, remaining: openRows };
  let closedCount = 0;
  const closedSet = new Set<number>();
  for (const id of conflictIds) {
    const row = openRows.find((r) => r.id === id);
    if (!row) continue;
    try {
      await closePosition(id, Number(row.entry), "mode switch", 0, 0);
      closedSet.add(id);
      closedCount += 1;
    } catch {
      /* ignore individual close errors */
    }
  }
  return {
    closedCount,
    remaining: openRows.filter((r) => !closedSet.has(r.id)),
  };
}

async function insertLivePositionGuaranteed(
  p: Parameters<typeof insertPosition>[0],
  openRows: PositionRow[],
  venue: VenueId,
): Promise<{ id: number; closedConflicting: number }> {
  const { closedCount, remaining } = await closeConflictingOpenRows(p.symbol, openRows, venue);
  let id = await insertPosition(p);
  if (!id && p.barTime) {
    // Retry without barTime in case positions_dedupe_idx collided with an earlier bar fill.
    id = await insertPosition({ ...p, barTime: undefined });
  }
  if (!id) {
    // Also close any open row whose coin matches even if symbol string format differed.
    const coin = coinOf(p.symbol);
    for (const row of remaining) {
      if (coinOf(row.symbol) === coin && (row.mode !== "live" || bookVenue(row.venue) !== venue)) {
        await closePosition(row.id, Number(row.entry), "mode switch", 0, 0).catch(() => undefined);
      }
    }
    id = await insertPosition({ ...p, barTime: undefined });
  }
  return { id, closedConflicting: closedCount };
}

async function reconcileLiveVenuePositions(opts: {
  adapter: ExchangeAdapter;
  acc: ExchangeAccount;
  venue: VenueId;
  venueBook: PositionSnapshot[];
  lastBars?: Map<string, Awaited<ReturnType<typeof fetchKlinesCached>>>;
  equity?: number;
  limitOrdersHint?: LimitOrderRow[];
  quick?: boolean;
}): Promise<{
  adopted: number;
  protectedFixed: number;
  closedConflicting: number;
  adoptedOrders: LimitOrderRow[];
}> {
  let openRows = await listOpenPositions();
  const unmatched = opts.venueBook.filter(
    (vp) => vp.qty > 0 && vp.entry > 0 && !hasMatchingLiveOpenPosition(vp, openRows, opts.venue),
  );
  if (!unmatched.length) {
    return { adopted: 0, protectedFixed: 0, closedConflicting: 0, adoptedOrders: [] };
  }
  const [orphans, limitOrders, signals] = await Promise.all([
    listOrphanFills().catch(() => []),
    opts.limitOrdersHint ? Promise.resolve(opts.limitOrdersHint) : listAnalyzeLimitOrders(200).catch(() => []),
    listSignals(200).catch(() => []),
  ]);

  let adopted = 0;
  let protectedFixed = 0;
  let closedConflicting = 0;
  const adoptedOrders: LimitOrderRow[] = [];

  for (const vp of unmatched) {
    const recovered = matchVenuePositionToDesk({
      venuePos: vp,
      orphans,
      limitOrders,
      signals,
    });
    const coin = coinOf(vp.symbol);
    const canonSymbol = recovered?.symbol || (coin ? `${coin}USDT` : vp.symbol);
    const vs = venueSymbol(opts.venue, canonSymbol);
    const slHint = recovered?.sl ?? 0;
    const tpHint = recovered?.tp ?? 0;

    let prot: ProtectionSnapshot = { onVenue: true, hasSl: false, hasTp: false, unknown: true };
    try {
      prot = await withTimeout(opts.adapter.fetchProtection(opts.acc, { symbol: vs, sl: slHint, tp: tpHint }), 4000);
    } catch {
      prot = { onVenue: true, hasSl: false, hasTp: false, unknown: true };
    }

    let atrVal: number | null = recovered?.atr ?? null;
    if (atrVal == null && (prot.unknown || !prot.hasSl || !prot.hasTp)) {
      const cached = opts.lastBars?.get(canonSymbol);
      if (!opts.quick || cached?.length) {
        atrVal = await computeRecentAtr(canonSymbol, opts.venue, cached);
      }
    }

    const plan = resolveProtectionPlan({
      side: vp.side,
      entry: vp.entry,
      atr: atrVal,
      recovered,
      protection: prot,
    });

    if (plan.needsUpdate) {
      try {
        const moved = await withTimeout(
          opts.adapter.updateStop(opts.acc, {
            symbol: vs,
            side: vp.side,
            sl: plan.sl,
            tp: plan.tp,
            qty: vp.qty,
          }),
          5000,
        );
        if (moved.ok) protectedFixed += 1;
        prot = await withTimeout(
          opts.adapter.fetchProtection(opts.acc, { symbol: vs, sl: plan.sl, tp: plan.tp }),
          4000,
        ).catch(() => prot);
      } catch {
        /* still insert into panel and let tick protection audit retry */
      }
    }

    const lev = Math.max(1, Math.round(vp.leverage || recovered?.leverage || 1));
    const notional = vp.qty * vp.entry;
    const margin = notional / lev;
    const risk = vp.qty * Math.abs(vp.entry - plan.sl);
    const fees = (notional * FEE_BPS) / 10000;
    const tf = recovered?.timeframe || "5m";
    const indicator = recovered?.indicator || "VENUE";
    const rrPlanned =
      Math.abs(vp.entry - plan.sl) > 0
        ? Math.abs(plan.tp - vp.entry) / Math.abs(vp.entry - plan.sl)
        : 1.5;
    const stillUnprotected = !prot.unknown && prot.onVenue && (!prot.hasSl || !prot.hasTp);
    const reasonText = [recovered?.reason || "venue sync", stillUnprotected ? ORPHAN_MARK : ""]
      .filter(Boolean)
      .join(" · ");

    const rebasedTp1 =
      recovered?.tp1 != null && recovered.tp1 > 0
        ? rebaseOptionalPrice(recovered.tp1, recovered.paperEntry, vp.entry)
        : null;
    const { id, closedConflicting: cc } = await insertLivePositionGuaranteed(
      {
        mode: "live",
        venue: opts.venue,
        symbol: canonSymbol,
        timeframe: tf,
        indicator,
        side: vp.side,
        entry: vp.entry,
        sl: plan.sl,
        tp: plan.tp,
        qty: vp.qty,
        leverage: lev,
        notional,
        risk,
        fees,
        orderId: recovered?.orderId,
        barTime: recovered?.barTime ?? undefined,
        origSl: plan.sl,
        atr: atrVal ?? undefined,
        equityAtOpen: opts.equity,
        rrPlanned,
        margin,
        signalReason: reasonText,
        tp1: rebasedTp1,
        tp1Frac: recovered?.tp1Frac ?? null,
        beAtR: recovered?.beAtR ?? null,
        beOffsetR: recovered?.beOffsetR ?? null,
        be2AtR: recovered?.be2AtR ?? null,
        be2OffsetR: recovered?.be2OffsetR ?? null,
        beCloseOnly: Boolean(recovered?.beCloseOnly),
        beOffsetPct: recovered?.beOffsetPct ?? null,
        beFeeMinLockR: recovered?.beFeeMinLockR ?? null,
        maxHoldBars: recovered?.maxHoldBars ?? null,
      },
      openRows,
      opts.venue,
    );
    closedConflicting += cc;

    if (id) {
      openRows = await listOpenPositions();
      adopted += 1;
      if (recovered?.source === "orphan") {
        await dropOrphanFill(recovered.symbol).catch(() => undefined);
      }
      if (recovered?.limitOrderId) {
        const matchedRow = limitOrders.find((r) => r.id === recovered.limitOrderId);
        if (matchedRow) adoptedOrders.push(matchedRow);
        if (recovered.limitOrderStatus === "pending" || recovered.limitOrderStatus === "watch") {
          await markLimitOrderFilled(recovered.limitOrderId, {
            exchangeOrderId: recovered.orderId ?? null,
          }).catch(() => undefined);
        }
      }
    } else {
      await rememberOrphanFill({
        venue: opts.venue,
        symbol: canonSymbol,
        side: vp.side,
        qty: vp.qty,
        entry: vp.entry,
        sl: plan.sl,
        tp: plan.tp,
        leverage: lev,
        notional,
        risk,
        fees,
        timeframe: tf,
        indicator,
        barTime: recovered?.barTime ?? undefined,
        orderId: recovered?.orderId,
        origSl: plan.sl,
        tp1: rebasedTp1,
        tp1Frac: recovered?.tp1Frac ?? null,
        beAtR: recovered?.beAtR ?? null,
        beOffsetR: recovered?.beOffsetR ?? null,
        be2AtR: recovered?.be2AtR ?? null,
        be2OffsetR: recovered?.be2OffsetR ?? null,
        beCloseOnly: Boolean(recovered?.beCloseOnly),
        beOffsetPct: recovered?.beOffsetPct ?? null,
        beFeeMinLockR: recovered?.beFeeMinLockR ?? null,
        maxHoldBars: recovered?.maxHoldBars ?? null,
        reason: reasonText,
      }).catch(() => undefined);
    }
  }

  return { adopted, protectedFixed, closedConflicting, adoptedOrders };
}

function isOrphanPosition(pos: { signal_reason?: string | null }) {
  return typeof pos.signal_reason === "string" && pos.signal_reason.includes(ORPHAN_MARK);
}

async function mapPool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  let i = 0;
  async function worker() {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx]!);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return out;
}

function resolveBatch(raw: number, universeLen: number) {
  if (!universeLen) return 0;
  if (!Number.isFinite(raw) || raw <= 0) return Math.min(MAX_BATCH, universeLen);
  return Math.min(MAX_BATCH, universeLen, Math.max(1, Math.round(raw)));
}

export async function refreshUniverse(minMcap: number, venue: VenueId = "paper", force = false) {
  const floor = minCapUsd(minMcap);
  const book = bookVenue(venue);
  if (
    !force &&
    universeCache &&
    universeCache.venue === book &&
    Date.now() - universeCache.at < UNIVERSE_TTL_MS &&
    universeCache.assets.length
  ) {
    return filterByMinCap(universeCache.assets, floor, (a) => a.marketCapUsd);
  }
  if (!force) {
    try {
      const [existing, stored, latestAt] = await Promise.all([
        listUniverse(),
        getSettings(),
        latestUniverseUpdatedAt(),
      ]);
      const storedVenue = stored?.universe_venue ? bookVenue(stored.universe_venue) : null;
      const hydrated: StampedAsset[] = existing.map((a) => ({
        symbol: a.symbol,
        base: a.base,
        name: a.name,
        marketCapUsd: Number(a.market_cap_usd),
        volume24hUsd: Number(a.volume_24h_usd),
        maxLeverage: Number(a.max_leverage),
        venueSymbol: a.venue_symbol ?? a.symbol,
      }));
      if (
        shouldReuseDbUniverse({
          force,
          storedVenue,
          bookVenue: book,
          rowCount: hydrated.length,
          isFallback: looksLikeFallbackUniverse(hydrated),
          latestUpdatedAtMs: latestAt,
          nowMs: Date.now(),
          ttlMs: UNIVERSE_TTL_MS,
        })
      ) {
        universeCache = { at: latestAt, venue: book, assets: hydrated };
        return filterByMinCap(hydrated, floor, (a) => a.marketCapUsd);
      }
    } catch {
      /* fall through to live universe fetch */
    }
  }
  let listed: StampedAsset[] = [];
  let listedErr: Error | null = null;
  try {
    listed = await fetchVenueUniverse(book, force);
  } catch (e) {
    listedErr = e instanceof Error ? e : new Error(`${book} listed markets empty`);
    listed = [];
  }
  if (!listed.length && universeCache && universeCache.venue === book && universeCache.assets.length) {
    return filterByMinCap(universeCache.assets, floor, (a) => a.marketCapUsd);
  }
  if (!listed.length) {
    const existing = await listUniverse().catch(() => []);
    const stored = await getSettings().catch(() => null);
    const storedVenue = stored?.universe_venue ? bookVenue(stored.universe_venue) : null;
    if (existing.length && storedVenue === book) {
      return filterByMinCap(
        existing.map((a) => ({
          symbol: a.symbol,
          base: a.base,
          name: a.name,
          marketCapUsd: Number(a.market_cap_usd),
          volume24hUsd: Number(a.volume_24h_usd),
          maxLeverage: Number(a.max_leverage),
          venueSymbol: a.venue_symbol ?? a.symbol,
        })),
        floor,
        (a) => a.marketCapUsd,
      );
    }
    if (book === "paper") {
      try {
        listed = await fetchUniverse(0);
      } catch {
        listed = [];
      }
      if (!listed.length) listed = FALLBACK_UNIVERSE.slice();
    } else if (!listed.length) {
      throw listedErr ?? new Error(`${book} listed markets empty`);
    }
  }
  try {
    await loadPublicLeverageMaps();
  } catch {
    /* stamp with defaults */
  }
  const stamped = await Promise.all(
    listed.map(async (a) => ({
      ...a,
      maxLeverage: a.maxLeverage > 0 ? capLeverage(a.maxLeverage) : await venueMaxLeverage(book, a.symbol),
    })),
  );
  await replaceUniverse(stamped);
  if (looksLikeFallbackUniverse(stamped)) {
    universeCache = null;
    await setUniverseVenue("");
  } else {
    await setUniverseVenue(book);
    universeCache = { at: Date.now(), venue: book, assets: stamped };
  }
  return filterByMinCap(stamped, floor, (a) => a.marketCapUsd);
}

export async function restampUniverseLeverage(venue: VenueId) {
  const rows = await listUniverse();
  if (!rows.length) return [];
  const stamped = await Promise.all(
    rows.map(async (a) => ({
      symbol: a.symbol,
      base: a.base,
      name: a.name,
      marketCapUsd: Number(a.market_cap_usd),
      volume24hUsd: Number(a.volume_24h_usd),
      maxLeverage: await venueMaxLeverage(venue, a.symbol),
      venueSymbol: a.venue_symbol ?? a.symbol,
    })),
  );
  await replaceUniverse(stamped);
  await setUniverseVenue(venue);
  return stamped;
}

export async function runTick(opts?: { forceUniverse?: boolean; batch?: number; source?: string }) {
  const t0 = Date.now();
  const source = opts?.source ?? "manual";
  const lock = await acquireTickLock();
  if (!lock) {
    return {
      ok: true,
      skipped: true,
      reason: "tick already running",
      public: publicSettings(await getSettings()),
    };
  }
  const hb = setInterval(() => {
    void heartbeatTickLock(lock);
  }, LOCK_HEARTBEAT_MS);
  hb.unref?.();
  try {
    return await runTickBody({ ...opts, source, t0, lock });
  } finally {
    clearInterval(hb);
    await releaseTickLock(lock);
  }
}

async function runTickBody(opts: { forceUniverse?: boolean; batch?: number; source: string; t0: number; lock: string }) {
  const t0 = opts.t0;
  const settings = await getSettings();
  if (!settings.bot_enabled) {
    await touchTick(opts.source);
    return { ok: true, skipped: true, reason: "bot off", public: publicSettings(await getSettings()) };
  }

  const venue = bookVenue(settings.venue);
  const minMcap = minCapUsd(settings.min_market_cap_usd);

  let universe: Array<{
    symbol: string;
    base: string;
    name: string;
    market_cap_usd: number;
    volume_24h_usd: number;
    max_leverage: number;
  }>;
  try {
    const fresh = await refreshUniverse(minMcap, venue, Boolean(opts?.forceUniverse));
    universe = fresh.map((a) => ({
      symbol: a.symbol,
      base: a.base,
      name: a.name,
      market_cap_usd: a.marketCapUsd,
      volume_24h_usd: a.volume24hUsd,
      max_leverage: a.maxLeverage,
    }));
  } catch {
    if (universeCache && universeCache.venue === venue && universeCache.assets.length) {
      universe = filterByMinCap(universeCache.assets, minMcap, (a) => a.marketCapUsd).map((a) => ({
        symbol: a.symbol,
        base: a.base,
        name: a.name,
        market_cap_usd: a.marketCapUsd,
        volume_24h_usd: a.volume24hUsd,
        max_leverage: a.maxLeverage,
      }));
    } else {
      const stored = await getSettings().catch(() => null);
      const existing = await listUniverse().catch(() => []);
      if (existing.length && bookVenue(stored?.universe_venue ?? "") === venue) {
        universe = filterByMinCap(existing, minMcap, (a) => Number(a.market_cap_usd));
      } else {
        universe = [];
      }
    }
  }

  const open = await listOpenPositions();
  let closed = 0;
  let opened = 0;
  let signals = 0;
  let scanned = 0;

  const openSyms = [...new Set(open.map((p) => p.symbol))];
  const lastBars = new Map<string, Awaited<ReturnType<typeof fetchKlinesCached>>>();
  const openChartBarsMap = new Map<string, Awaited<ReturnType<typeof fetchKlinesCached>>>();
  const needDeepOpen5m = open.some(
    (p) => Date.now() - toEpochMs(p.opened_at) > 6 * 3_600_000 || Boolean(p.be_close_only),
  );
  await mapPool(openSyms, 4, async (sym) => {
    try {
      const bars = await withTimeout(fetchKlinesCached(sym, "5m", needDeepOpen5m ? RESAMPLE_5M_BARS : 96, venue), 3500);
      lastBars.set(sym, bars);
    } catch {
      /* skip */
    }
  });
  const openCloseOnlyPairs = [
    ...new Set(
      open
        .filter((p) => Boolean(p.be_close_only) && p.timeframe && p.timeframe !== "5m")
        .map((p) => `${p.symbol}|${p.timeframe}`),
    ),
  ];
  if (openCloseOnlyPairs.length) {
    await mapPool(openCloseOnlyPairs, 4, async (pair) => {
      const [sym, rawTf] = pair.split("|") as [string, KlineTf];
      try {
        const bars = await withTimeout(fetchKlinesCached(sym, rawTf, 200, venue), 3000);
        openChartBarsMap.set(pair, bars);
      } catch {
        /* skip */
      }
    });
  }

  const marginMode = parseMarginMode(settings.margin_mode);

  function closedMarkPrice(sym: string): number | null {
    const raw = lastBars.get(sym);
    if (!raw?.length) return null;
    const bars5 = onlyClosedBars(raw, "5m");
    const last = bars5.length ? bars5[bars5.length - 1] : raw[raw.length - 1];
    const px = Number(last?.close);
    return Number.isFinite(px) && px > 0 ? px : null;
  }

  function openPaperStats(rows: PositionRow[]) {
    return rows
      .filter((p) => p.mode !== "live")
      .map((p) => {
        const entry = Number(p.entry);
        const qty = Number(p.qty);
        const notionalUsd = Number(p.notional_usd) || qty * entry;
        const mark = closedMarkPrice(p.symbol) ?? entry;
        const side = p.side === "short" ? ("short" as const) : ("long" as const);
        return {
          id: p.id,
          notionalUsd,
          upl: paperPositionUpl(side, entry, qty, mark),
        };
      });
  }

  const openPaperItemsAtStart = openPaperStats(open);
  const startPaperUpl = openPaperItemsAtStart.reduce((a, x) => a + x.upl, 0);

  let equity = Number(settings.equity_usd);
  let usedMargin = usedMarginUsd(open);
  let available = paperAvailableUsd(equity, usedMargin, startPaperUpl);
  const wantLive = settings.mode === "live" && venue !== "paper";
  const live =
    wantLive &&
    Boolean(settings.live_enabled) &&
    hasLiveKeys(settings, venue);
  const liveBlock = wantLive && !live
    ? !hasLiveKeys(settings, venue)
      ? `${venue} keys incomplete — live blocked, not opening paper`
      : `live not armed — not opening paper`
    : "";
  const acc = accountFrom(settings, venue === "paper" ? "lighter" : venue);
  const adapter = live ? getAdapter(venue) : null;
  let liveBalReady = !live;
  let liveBookReady = !live;
  if (live && adapter) {
    try {
      const w = await withTimeout(readVenueWallet(adapter, acc), 4000);
      if (w) {
        equity = w.equity;
        available = w.available;
        liveBalReady = true;
        await setEquity(equity);
      }
    } catch {
      liveBalReady = false;
    }
    if (!liveBalReady) {
      equity = 0;
      available = 0;
    }
    try {
      const pending = await listOrphanFills();
      for (const o of pending) {
        const vs = venueSymbol(venue, o.symbol);
        const oSide = o.side === "short" ? ("short" as const) : ("long" as const);
        await withTimeout(
          adapter.updateStop(acc, { symbol: vs, side: oSide, sl: o.sl, tp: o.tp, qty: o.qty }),
          3500,
        ).catch(() => undefined);
        let inserted = false;
        try {
          const id = await insertPosition({
            mode: "live",
            venue,
            symbol: o.symbol,
            timeframe: o.timeframe || "5m",
            indicator: o.indicator || "ORPHAN",
            side: o.side,
            entry: o.entry,
            sl: o.sl,
            tp: o.tp,
            qty: o.qty,
            leverage: o.leverage,
            notional: o.notional,
            risk: o.risk,
            fees: o.fees,
            orderId: o.orderId,
            barTime: o.barTime,
            origSl: o.origSl ?? o.sl,
            signalReason: `${o.reason ?? ""} · ${ORPHAN_MARK}`,
            margin: o.notional / Math.max(1, o.leverage),
            tp1: o.tp1 ?? null,
            tp1Frac: o.tp1Frac ?? null,
            beAtR: o.beAtR ?? null,
            beOffsetR: o.beOffsetR ?? null,
            be2AtR: o.be2AtR ?? null,
            be2OffsetR: o.be2OffsetR ?? null,
            beCloseOnly: Boolean(o.beCloseOnly),
            beOffsetPct: o.beOffsetPct ?? null,
            beFeeMinLockR: o.beFeeMinLockR ?? null,
            maxHoldBars: o.maxHoldBars ?? null,
          });
          if (id) {
            await dropOrphanFill(o.symbol);
            inserted = true;
          }
        } catch {
          /* keep the JSON breadcrumb */
        }
        if (!inserted) {
          try {
            const px = await withTimeout(fetchVenueLastPrice(venue, o.symbol), 3000);
            const holdMs = o.at > 0 ? Math.max(0, Date.now() - o.at) : 0;
            const check = canFlattenAtBreakevenProfit({
              side: oSide,
              entry: Number(o.entry),
              qty: Number(o.qty),
              markPrice: px,
              riskUsd: Number(o.risk),
              openFeeUsd: Number(o.fees),
              notionalUsd: Number(o.notional),
              holdMs,
              closeFeeBps: Math.max(PAPER_TAKER_BPS, FEE_BPS),
            });
            if (check.ok) {
              const res = await adapter.closePosition(acc, vs);
              if (res.ok || res.message === "flat") {
                await dropOrphanFill(o.symbol);
              }
            }
          } catch {
            /* retry next tick */
          }
        }
      }
    } catch {
      /* orphan column may be missing until migrate */
    }
  }

  let venueBook: PositionSnapshot[] | null = null;
  if (live && adapter) {
    try {
      venueBook = await withTimeout(adapter.fetchPositions(acc), 4000);
      liveBookReady = true;
    } catch {
      liveBookReady = false;
    }
  }

  let liveClosedInLoop = 0;
  let reconAdopted = 0;
  let liveOrderPlacedThisTick = false;

  const liveAuditTargets: Array<{
    pos: PositionRow;
    vs: string;
    side: "long" | "short";
    entry: number;
    sl: number;
    tp: number;
    qty: number;
  }> = [];

  for (const pos of open) {
    if (pos.mode === "live") {
      if (!live || !adapter) continue;
      if (pos.venue && pos.venue !== "paper" && bookVenue(pos.venue) !== venue) continue;
    }
    if (live && adapter && pos.mode === "live" && isOrphanPosition(pos)) {
      const vs = venueSymbol(venue, pos.symbol);
      const side = pos.side === "short" ? ("short" as const) : ("long" as const);
      let protCheck: ProtectionSnapshot = { onVenue: true, hasSl: false, hasTp: false, unknown: true };
      try {
        protCheck = await withTimeout(
          adapter.fetchProtection(acc, { symbol: vs, sl: Number(pos.sl), tp: Number(pos.tp) }),
          3000,
        );
      } catch {
        protCheck = { onVenue: true, hasSl: false, hasTp: false, unknown: true };
      }
      if (!protCheck.unknown && protCheck.onVenue && (!protCheck.hasSl || !protCheck.hasTp)) {
        await withTimeout(
          adapter.updateStop(acc, {
            symbol: vs,
            side,
            sl: Number(pos.sl),
            tp: Number(pos.tp),
            qty: Number(pos.qty),
          }),
          3500,
        ).catch(() => undefined);
        await sleep(250);
        try {
          protCheck = await withTimeout(
            adapter.fetchProtection(acc, { symbol: vs, sl: Number(pos.sl), tp: Number(pos.tp) }),
            3000,
          );
        } catch {
          protCheck = { onVenue: true, hasSl: false, hasTp: false, unknown: true };
        }
      }
      if (!protCheck.unknown && protCheck.onVenue && protCheck.hasSl && protCheck.hasTp) {
        const cleanedReason = String(pos.signal_reason ?? "")
          .replace(new RegExp(`\\s*·?\\s*${ORPHAN_MARK}`, "g"), "")
          .replace(/^\s*·\s*|\s*·\s*$/g, "")
          .trim();
        await updatePositionSignalReason(pos.id, cleanedReason || null).catch(() => undefined);
      } else if (!protCheck.unknown && protCheck.onVenue && (!protCheck.hasSl || !protCheck.hasTp)) {
        try {
          const px = await withTimeout(fetchVenueLastPrice(venue, pos.symbol), 3000);
          const vHit = venueBook?.find(
            (vp) => vp.qty > 0 && vp.side === side && (sameCoin(vp.symbol, pos.symbol) || sameCoin(vp.symbol, vs)),
          );
          const openTs = toEpochMs(pos.opened_at);
          const holdMs = openTs > 0 ? Math.max(0, Date.now() - openTs) : 0;
          const beCheck = canFlattenAtBreakevenProfit({
            side,
            entry: vHit && vHit.entry > 0 ? vHit.entry : Number(pos.entry),
            qty: vHit && vHit.qty > 0 ? vHit.qty : Number(pos.qty),
            markPrice: px,
            riskUsd: Number(pos.risk_usd),
            openFeeUsd: Number(pos.fees_usd),
            notionalUsd: Number(pos.notional_usd),
            atr: pos.atr_at_entry ?? null,
            holdMs,
            closeFeeBps: Math.max(PAPER_TAKER_BPS, FEE_BPS),
            liveUpl: vHit?.upl ?? null,
          });
          if (beCheck.ok) {
            const res = await adapter.closePosition(acc, vs);
            if (res.ok || res.message === "flat") {
              const resolved = await resolveLiveExit(adapter, acc, venue, pos, px);
              await closePosition(pos.id, resolved.exit, "flatten retry", resolved.pnl, resolved.pnlR, {
                holdMs,
                beMoved: false,
                feesUsd: resolved.fees,
              });
              closed += 1;
              liveClosedInLoop += 1;
              continue;
            }
          }
        } catch {
          /* never close at a loss if mark price read fails; retry next tick */
        }
      }
    }
    let syncedEntry = Number(pos.entry);
    let syncedSl = Number(pos.sl);
    let syncedTp = Number(pos.tp);
    if (live && adapter && pos.mode === "live") {
      const vs = venueSymbol(venue, pos.symbol);
      const side = pos.side === "short" ? ("short" as const) : ("long" as const);
      const vHit = venueBook?.find(
        (p) => p.qty > 0 && p.side === side && (sameCoin(p.symbol, pos.symbol) || sameCoin(p.symbol, vs)),
      );
      if (!pos.be_moved && !pos.tp1_hit) {
        const synced = syncLiveStopsWithVenueEntry({
          side,
          prevEntry: Number(pos.entry),
          liveEntry: vHit && vHit.entry > 0 ? vHit.entry : Number(pos.entry),
          sl: Number(pos.sl),
          origSl: pos.orig_sl,
          tp: Number(pos.tp),
          atr: pos.atr_at_entry,
          rr: pos.rr_planned,
        });
        syncedEntry = synced.entry;
        syncedSl = synced.sl;
        syncedTp = synced.tp;
        if (synced.changed) {
          await updatePositionEntryAndStops(pos.id, syncedEntry, syncedSl, syncedTp).catch(() => undefined);
        }
      }
      const qtyNow = vHit && vHit.qty > 0 ? vHit.qty : Number(pos.qty);
      if (vHit || !liveBookReady) {
        liveAuditTargets.push({
          pos,
          vs,
          side,
          entry: syncedEntry,
          sl: syncedSl,
          tp: syncedTp,
          qty: qtyNow,
        });
      }
    }
    const rawBars = lastBars.get(pos.symbol);
    if (!rawBars?.length) continue;
    const livePos = Boolean(live && adapter && pos.mode === "live");
    // Paper and live both evaluate exits strictly on closed 5m bars so forming wicks never fake-close paper.
    const bars = onlyClosedBars(rawBars, "5m");
    if (!bars.length) continue;
    const side = pos.side === "short" ? ("short" as const) : ("long" as const);
    const entry = syncedEntry;
    const origPx = origStopPx({
      side,
      entry,
      sl: Number(pos.sl),
      origSl: pos.orig_sl,
      qty: pos.qty,
      risk: pos.risk_usd,
    });
    const tpNow = syncedTp;
    const tf = (pos.timeframe as Timeframe) in TF_MS ? (pos.timeframe as Timeframe) : "5m";
    const tfMs = TF_MS[tf];
    const openedMs = new Date(pos.opened_at).getTime();
    const barTime = Number(pos.bar_time);
    const isLimitFill = typeof pos.signal_reason === "string" && /limit/i.test(pos.signal_reason);
    const path = exitPathBars({
      bars5m: bars,
      barTime,
      tfMs,
      openedMs,
      isLimitFill,
    });
    if (!path.length) continue;
    const posNotional = Number(pos.notional_usd) || Number(pos.qty) * entry;
    const crossCollateralUsd =
      !livePos && marginMode === "cross"
        ? paperCrossCollateralUsd({
            equity,
            otherPositions: openPaperItemsAtStart.filter((x) => x.id !== pos.id),
          })
        : undefined;
    const fiveM = TF_MS["5m"];
    const expectedFirst5mBar =
      isLimitFill && Number.isFinite(openedMs) && openedMs > 0
        ? Math.floor(openedMs / fiveM) * fiveM + fiveM
        : Number.isFinite(barTime) && barTime > 0
          ? barTime + tfMs
          : Number.isFinite(openedMs) && openedMs > 0
            ? Math.floor(openedMs / fiveM) * fiveM + fiveM
            : path[0]!.time;
    const barsHeldStart = Math.max(0, Math.round((path[0]!.time - expectedFirst5mBar) / fiveM));
    const maxHold5mBars =
      pos.max_hold_bars != null && Number(pos.max_hold_bars) > 0
        ? Math.max(1, Math.round(Number(pos.max_hold_bars) * (tfMs / fiveM)))
        : null;
    const useCloseConfirm = Boolean(pos.be_close_only);
    const chartBars = useCloseConfirm
      ? tf === "5m"
        ? bars
        : onlyClosedBars(openChartBarsMap.get(`${pos.symbol}|${tf}`) ?? [], tf)
      : undefined;
    const walked = walkPath({
      side,
      entry,
      sl: syncedSl,
      origSl: origPx,
      tp: tpNow,
      bars: path,
      beAtR: pos.be_at_r ?? null,
      beOffsetR: pos.be_offset_r ?? 0,
      beMoved: Boolean(pos.be_moved),
      be2AtR: pos.be2_at_r ?? null,
      be2OffsetR: pos.be2_offset_r ?? null,
      be2Moved: Boolean(pos.be2_moved),
      beCloseOnly: useCloseConfirm,
      chartBars,
      chartTfMs: tfMs,
      tp1: pos.tp1 ?? null,
      tp1Frac: pos.tp1_frac ?? null,
      tp1Hit: Boolean(pos.tp1_hit),
      maxHoldBars: maxHold5mBars,
      barsHeldStart,
      leverage: !livePos ? Number(pos.leverage) || 1 : undefined,
      marginMode: !livePos ? marginMode : undefined,
      notionalUsd: !livePos ? posNotional : undefined,
      crossCollateralUsd,
    });
    const reason = walked.hit?.reason ?? null;
    let tp1TriggeredNow = false;
    let tp1NowPnl = 0;
    let tp1NowFees = 0;
    let curQty = Number(pos.qty);
    let curOpenFee = Number(pos.fees_usd);
    let stopUpdatedOnTp1 = false;

    if (walked.tp1Hit && !pos.tp1_hit && pos.tp1 != null && Number(pos.tp1) > 0 && pos.tp1_frac != null && Number(pos.tp1_frac) > 0) {
      const tp1Frac = Math.min(0.99, Math.max(0.01, Number(pos.tp1_frac)));
      const tp1Px = Number(pos.tp1);
      const origQty = Number(pos.orig_qty) || curQty;
      const partialQty = Math.min(curQty, origQty * tp1Frac);
      const newSl = walked.sl;

      if (livePos && live && adapter) {
        if (!reason && adapter.partialClose && partialQty > 0) {
          const vs = venueSymbol(venue, pos.symbol);
          const pc = await withTimeout(
            adapter.partialClose(acc, { symbol: vs, side, qty: partialQty }),
            4000,
          ).catch(() => ({ ok: false as const, message: "partial close threw" }));
          if (pc.ok) {
            const execPx = pc.fillPrice && pc.fillPrice > 0 ? pc.fillPrice : tp1Px;
            const execQty = pc.filledQty && pc.filledQty > 0 ? Math.min(curQty, pc.filledQty) : partialQty;
            const actualFrac = Math.min(1, execQty / Math.max(1e-12, curQty));
            const partialOpenFee = curOpenFee * actualFrac;
            const remQty = Math.max(0, curQty - execQty);
            const remOpenFee = Math.max(0, curOpenFee - partialOpenFee);
            const closeFee = (Math.abs(execPx * execQty) * FEE_BPS) / 10_000;
            const gross = side === "long" ? (execPx - entry) * execQty : (entry - execPx) * execQty;
            const realPnl = gross - Math.abs(partialOpenFee) - closeFee;
            const realFees = Math.abs(partialOpenFee) + closeFee;
            if (remQty <= 1e-12) {
              const riskUsd = Number(pos.risk_usd) || curQty * Math.abs(entry - origPx);
              const totalPnl = realPnl + (pos.tp1_hit ? Number(pos.realized_tp1_pnl || 0) : 0);
              const totalFees = realFees + (pos.tp1_hit ? Number(pos.realized_tp1_fees || 0) : 0);
              const pnlR = netPnlR(totalPnl, riskUsd, 0);
              await closePosition(pos.id, execPx, "tp", totalPnl, pnlR, {
                holdMs: Math.max(0, Date.now() - openedMs),
                beMoved: Boolean(pos.be_moved),
                feesUsd: totalFees,
              }).catch(() => undefined);
              closed += 1;
              stopUpdatedOnTp1 = true;
            } else {
              await adapter
                .updateStop(acc, { symbol: vs, side, sl: newSl, tp: tpNow, qty: remQty })
                .catch(() => undefined);
              await markPositionTp1Hit(pos.id, {
                remQty,
                remOpenFee,
                newSl,
                realizedPnl: realPnl,
                realizedFees: realFees,
              }).catch(() => undefined);
              curQty = remQty;
              curOpenFee = remOpenFee;
              stopUpdatedOnTp1 = true;
              const target = liveAuditTargets.find((t) => t.pos.id === pos.id);
              if (target) {
                target.sl = newSl;
                target.qty = remQty;
              }
            }
            liveClosedInLoop += 1;
          }
        }
      } else {
        const remQty = Math.max(0, curQty - partialQty);
        const partialOpenFee = curOpenFee * Math.min(1, partialQty / Math.max(1e-12, curQty));
        const remOpenFee = Math.max(0, curOpenFee - partialOpenFee);
        const closeFee = (Math.abs(tp1Px * partialQty) * PAPER_MAKER_BPS) / 10_000;
        const gross = side === "long" ? (tp1Px - entry) * partialQty : (entry - tp1Px) * partialQty;
        tp1NowPnl = gross - Math.abs(partialOpenFee) - closeFee;
        tp1NowFees = Math.abs(partialOpenFee) + closeFee;
        tp1TriggeredNow = true;
        curQty = remQty;
        curOpenFee = remOpenFee;
        if (!reason) {
          await markPositionTp1Hit(pos.id, {
            remQty,
            remOpenFee,
            newSl,
            realizedPnl: tp1NowPnl,
            realizedFees: tp1NowFees,
          });
          equity += tp1NowPnl;
          await bumpEquity(tp1NowPnl);
          stopUpdatedOnTp1 = true;
        }
      }
    }

    if (!reason) {
      if (walked.be2Moved && !pos.be2_moved) {
        await markPositionBe2Moved(pos.id, walked.sl).catch(() => undefined);
        if (livePos && live && adapter && !stopUpdatedOnTp1) {
          const vs = venueSymbol(venue, pos.symbol);
          await adapter
            .updateStop(acc, { symbol: vs, side, sl: walked.sl, tp: tpNow, qty: curQty })
            .catch(() => undefined);
          const target = liveAuditTargets.find((t) => t.pos.id === pos.id);
          if (target) target.sl = walked.sl;
        }
      } else if (walked.beMoved && !pos.be_moved && !stopUpdatedOnTp1) {
        await markPositionBeMoved(pos.id, walked.sl).catch(() => undefined);
        if (livePos && live && adapter) {
          const vs = venueSymbol(venue, pos.symbol);
          await adapter
            .updateStop(acc, { symbol: vs, side, sl: walked.sl, tp: tpNow, qty: curQty })
            .catch(() => undefined);
          const target = liveAuditTargets.find((t) => t.pos.id === pos.id);
          if (target) target.sl = walked.sl;
        }
      }
    }

    if (reason) {
      const why = walked.hit?.liquidated ? "liq" : reason;
      const paperExit = walked.hit!.exit;
      if (live && adapter && pos.mode === "live") {
        const vs = venueSymbol(venue, pos.symbol);
        // Live positions carry native SL/TP protective orders on the exchange.
        // Never market-close on a 5m chart wick for "sl" or "tp" when the venue protection order is active;
        // let the exchange fill its native SL/TP order cleanly (Time-Stop & liquidation still execute).
        if (!walked.hit?.liquidated && (reason === "sl" || reason === "tp")) {
          try {
            const prot = await withTimeout(
              adapter.fetchProtection(acc, { symbol: vs, sl: syncedSl, tp: tpNow }),
              3000,
            );
            const nativeOrderAlive =
              !prot.unknown && prot.onVenue && (reason === "sl" ? prot.hasSl : prot.hasTp);
            if (nativeOrderAlive) continue;
            if (!prot.unknown && !prot.onVenue) continue;
          } catch {
            continue;
          }
        }
        let last = paperExit;
        try {
          const px = await fetchVenueLastPrice(venue, pos.symbol);
          if (Number.isFinite(px) && px > 0) last = px;
        } catch {
          /* if the last price is unread, do not market-flatten at a guess */
          continue;
        }
        if (reason !== "time" && !walked.hit?.liquidated && liveFillReverted({ entry, exit: paperExit, last })) continue;
        try {
          const res = await adapter.closePosition(acc, vs);
          if (!res.ok) continue;
        } catch {
          continue;
        }
      }
      const until = walked.hit ? path.filter((b) => b.time <= walked.hit!.barTime) : path;
      const { maeR, mfeR } = pathExcursion({ side, entry, origSl: origPx, bars: until });
      const openMs = isLimitFill && Number.isFinite(openedMs) && openedMs > 0
        ? openedMs
        : Number.isFinite(barTime) && barTime > 0
          ? barTime
          : openedMs;
      const closeMs = walked.hit?.barTime ?? Date.now();
      const holdMs = Math.max(0, closeMs - openMs);
      let exit = walked.hit!.exit;
      if (!livePos && !walked.hit?.liquidated && reason !== "tp") {
        const closeSlipBps = paperSlippageBps({
          entry: exit,
          atr: pos.atr_at_entry ?? undefined,
          kind: reason === "be" ? "be_exit" : "sl_exit",
        });
        exit = applyPaperSlippage(exit, side, "close", closeSlipBps);
      }
      const settled = netClosePnl({
        side,
        entry,
        exit,
        qty: curQty,
        riskUsd: Number(pos.risk_usd),
        openFee: curOpenFee,
        closeFeeBps: !livePos
          ? reason === "tp" && !walked.hit?.liquidated
            ? PAPER_MAKER_BPS
            : PAPER_TAKER_BPS
          : FEE_BPS,
        fundingUsd: !livePos ? estimatePaperFundingUsd(Number(pos.notional_usd), holdMs) : 0,
      });
      const priorTp1Pnl = pos.tp1_hit ? Number(pos.realized_tp1_pnl || 0) : tp1TriggeredNow ? tp1NowPnl : 0;
      const priorTp1Fees = pos.tp1_hit ? Number(pos.realized_tp1_fees || 0) : tp1TriggeredNow ? tp1NowFees : 0;
      let pnl = settled.pnl + priorTp1Pnl;
      let fees = settled.fees + priorTp1Fees;
      let pnlR = netPnlR(pnl, Number(pos.risk_usd), settled.pnlR);
      if (live && adapter && pos.mode === "live") {
        const resolved = await resolveLiveExit(adapter, acc, venue, pos, exit);
        exit = resolved.exit;
        pnl = resolved.pnl;
        pnlR = resolved.pnlR;
        fees = resolved.fees;
      }
      await closePosition(pos.id, exit, why, pnl, pnlR, {
        maeR,
        mfeR,
        barsHeld: walked.barsHeld,
        holdMs,
        beMoved: walked.beMoved || walked.be2Moved,
        feesUsd: fees,
      });
      if (live && pos.mode === "live") {
        /* equity comes from the venue wallet, not the paper delta */
      } else {
        const equityDelta = settled.pnl + (tp1TriggeredNow ? tp1NowPnl : 0);
        equity += equityDelta;
        await bumpEquity(equityDelta);
      }
      if (livePos) liveClosedInLoop += 1;
      closed += 1;
    }
  }

  if (live && adapter && liveAuditTargets.length) {
    const stillOpenIds = new Set((await listOpenPositions()).map((p) => p.id));
    const activeTargets = liveAuditTargets.filter((t) => stillOpenIds.has(t.pos.id));
    await mapPool(activeTargets, 4, async (t) => {
      try {
        const prot = await withTimeout(
          adapter.fetchProtection(acc, { symbol: t.vs, sl: t.sl, tp: t.tp }),
          3000,
        );
        const matched = isProtectionMatched({
          side: t.side,
          entry: t.entry,
          wantSl: t.sl,
          wantTp: t.tp,
          prot,
        });
        if (!prot.unknown && prot.onVenue && !matched) {
          await withTimeout(
            adapter.updateStop(acc, {
              symbol: t.vs,
              side: t.side,
              sl: t.sl,
              tp: t.tp,
              qty: t.qty,
            }),
            3500,
          ).catch(() => undefined);
        }
      } catch {
        /* next tick retries protection */
      }
    });
  }

  let walletAfterClose = false;
  if (live && adapter) {
    try {
      const exPos =
        !liveBookReady || !venueBook || liveClosedInLoop > 0
          ? await withTimeout(adapter.fetchPositions(acc), 4000)
          : venueBook;
      venueBook = exPos;
      liveBookReady = true;
      const still = await listOpenPositions();
      for (const pos of still) {
        if (pos.mode !== "live") continue;
        if (pos.venue && pos.venue !== "paper" && bookVenue(pos.venue) !== venue) continue;
        const age = Date.now() - new Date(pos.opened_at).getTime();
        if (age < 45_000) continue;
        const onEx = exPos.some(
          (p) =>
            p.qty > 0 &&
            p.side === pos.side &&
            (sameCoin(p.symbol, pos.symbol) || sameCoin(p.symbol, venueSymbol(venue, pos.symbol))),
        );
        if (onEx) continue;
        let exitPx = Number(pos.entry);
        try {
          const last = await fetchVenueLastPrice(venue, pos.symbol);
          if (Number.isFinite(last)) exitPx = last;
        } catch {
          /* keep entry */
        }
        const resolved = await resolveLiveExit(adapter, acc, venue, pos, exitPx);
        if (!resolved.fromVenueTrades) {
          try {
            const recheck = await withTimeout(adapter.fetchPositions(acc), 3000);
            const stillOnVenue = recheck.some(
              (p) =>
                p.qty > 0 &&
                p.side === pos.side &&
                (sameCoin(p.symbol, pos.symbol) || sameCoin(p.symbol, venueSymbol(venue, pos.symbol))),
            );
            if (stillOnVenue) {
              venueBook = recheck;
              continue;
            }
          } catch {
            /* proceed with resolved exit if recheck also failed */
          }
        }
        const classified = classifyVenueExitReason({
          side: pos.side === "short" ? "short" : "long",
          entry: Number(pos.entry),
          sl: Number(pos.sl),
          tp: Number(pos.tp),
          exitPx: resolved.exit,
          beMoved: Boolean(pos.be_moved),
        });
        const holdMs = Math.max(0, Date.now() - new Date(pos.opened_at).getTime());
        await closePosition(pos.id, resolved.exit, classified, resolved.pnl, resolved.pnlR, {
          holdMs,
          beMoved: classified === "be" || Boolean(pos.be_moved),
          feesUsd: resolved.fees,
        });
        closed += 1;
        liveClosedInLoop += 1;
      }
      // Adopt & protect any live venue position missing from the desk panel (e.g., race fill or restart).
      try {
        const recon = await reconcileLiveVenuePositions({
          adapter,
          acc,
          venue,
          venueBook: exPos,
          lastBars,
          equity,
        });
        opened += recon.adopted;
        reconAdopted += recon.adopted;
      } catch {
        /* next tick retries reconciliation */
      }
    } catch {
      liveBookReady = false;
      /* venue read failed — keep desk rows, do not treat as all-flat */
    }
    if (liveBalReady && (liveClosedInLoop > 0 || reconAdopted > 0)) {
      try {
        const w = await withTimeout(readVenueWallet(adapter, acc), 4000);
        if (w) {
          equity = w.equity;
          available = w.available;
          await setEquity(equity);
          walletAfterClose = true;
        }
      } catch {
        /* keep last live wallet */
      }
    }
  }

  let stillOpen = await listOpenPositions();
  const maxPos = clampMaxPositions(settings.max_positions);
  const autoTrimExcess = Boolean(Number(settings.auto_trim_excess));
  if (autoTrimExcess && stillOpen.length > maxPos) {
    const liveUplById: Record<number, number> = {};
    const trimEligible = stillOpen.filter((p) => {
      if (live && adapter) {
        if (p.mode !== "live") return false;
        if (p.venue && p.venue !== "paper" && bookVenue(p.venue) !== venue) return false;
        if (liveBookReady && venueBook) {
          const vs = venueSymbol(venue, p.symbol);
          const vHit = venueBook.find(
            (vp) => vp.qty > 0 && vp.side === p.side && (sameCoin(vp.symbol, p.symbol) || sameCoin(vp.symbol, vs)),
          );
          if (!vHit) return false;
          if (vHit.upl != null && Number.isFinite(vHit.upl)) {
            liveUplById[p.id] = vHit.upl;
          }
        }
        return true;
      }
      return p.mode !== "live";
    });
    if (trimEligible.length > maxPos) {
      const sortedByAgeAsc = [...trimEligible].sort((a, b) => {
        const diff = toEpochMs(a.opened_at) - toEpochMs(b.opened_at);
        if (diff !== 0) return diff;
        return a.id - b.id;
      });
      const excessTail = sortedByAgeAsc.slice(maxPos);
      const markPrices: Record<string, number> = {};
      await mapPool(excessTail, 4, async (p) => {
        try {
          const px = await withTimeout(fetchVenueLastPrice(venue, p.symbol), 3000);
          if (Number.isFinite(px) && px > 0) {
            markPrices[p.symbol] = px;
          }
        } catch {
          /* skip candidate if fresh mark price is unavailable rather than using a stale bar */
        }
      });
      const victims = selectExcessToClose(trimEligible, maxPos, markPrices, {
        closeFeeBps: live && adapter ? Math.max(PAPER_TAKER_BPS, FEE_BPS) : PAPER_TAKER_BPS,
        nowMs: Date.now(),
        includeFunding: true,
        liveUplById: live && adapter ? liveUplById : undefined,
      });
      for (const v of victims) {
        const pos = v.position;
        const openTs = toEpochMs(pos.opened_at);
        const holdMs = openTs > 0 ? Math.max(0, Date.now() - openTs) : 0;
        const side = pos.side === "short" ? ("short" as const) : ("long" as const);
        if (live && adapter && pos.mode === "live") {
          try {
            const res = await adapter.closePosition(acc, venueSymbol(venue, pos.symbol));
            if (!res.ok && res.message !== "flat") continue;
          } catch {
            continue;
          }
          const resolved = await resolveLiveExit(adapter, acc, venue, pos, v.markPrice);
          await closePosition(pos.id, resolved.exit, "excess trim", resolved.pnl, resolved.pnlR, {
            holdMs,
            beMoved: false,
            feesUsd: resolved.fees,
          });
          closed += 1;
        } else if (!live && pos.mode !== "live") {
          const slipBps = paperSlippageBps({
            entry: v.markPrice,
            atr: pos.atr_at_entry ?? undefined,
            kind: "sl_exit",
          });
          const exit = applyPaperSlippage(v.markPrice, side, "close", slipBps);
          const settled = netClosePnl({
            side,
            entry: Number(pos.entry),
            exit,
            qty: Number(pos.qty),
            riskUsd: Number(pos.risk_usd),
            openFee: Number(pos.fees_usd),
            closeFeeBps: PAPER_TAKER_BPS,
            fundingUsd: estimatePaperFundingUsd(Number(pos.notional_usd), holdMs),
          });
          await closePosition(pos.id, exit, "excess trim", settled.pnl, settled.pnlR, {
            holdMs,
            beMoved: false,
            feesUsd: settled.fees,
          });
          equity += settled.pnl;
          await bumpEquity(settled.pnl);
          closed += 1;
        }
      }
      stillOpen = await listOpenPositions();
      if (live && adapter) {
        try {
          venueBook = await adapter.fetchPositions(acc);
        } catch {
          /* keep prior venueBook */
        }
        if (liveBalReady) {
          try {
            const w = await withTimeout(readVenueWallet(adapter, acc), 4000);
            if (w) {
              equity = w.equity;
              available = w.available;
              await setEquity(equity);
              walletAfterClose = true;
            }
          } catch {
            /* keep prior wallet */
          }
        }
      }
    }
  }

  const held = coinsHeld(
    stillOpen.map((p) => p.symbol),
    venueBook?.map((p) => p.symbol),
  );
  const filledBars = new Set<string>();
  try {
    const recent = await listBarFills(Date.now() - TF_MS["4h"] * 2);
    for (const row of recent) {
      filledBars.add(barFillKey(row.symbol, row.timeframe, Number(row.bar_time)));
    }
  } catch {
    for (const p of stillOpen) {
      if (p.bar_time) filledBars.add(barFillKey(p.symbol, p.timeframe, Number(p.bar_time)));
    }
  }
  usedMargin = usedMarginUsd(stillOpen);
  if (!walletAfterClose) {
    const openUpl = openPaperStats(stillOpen).reduce((a, x) => a + x.upl, 0);
    available = paperAvailableUsd(equity, usedMargin, openUpl);
  }

  const nowMs = Date.now();
  const safeLimitMode = settings.safe_limit_mode == null ? true : Boolean(Number(settings.safe_limit_mode));
  const maxLimitQueue = settings.max_limit_queue == null ? 8 : clampMaxLimitQueue(settings.max_limit_queue);
  const htfMax = clampHtfMaxPositions(settings.htf_max_positions);
  let openCount = concurrentOpenCount(stillOpen.length, venueBook?.length ?? 0);
  let htfOpen = countHtfOpen(stillOpen.map((p) => p.timeframe));
  const openLevs = stillOpen.map((p) => Number(p.leverage) || 0);
  const engineGates = parseEngineGates(settings.engine_gates);
  const sideGates = parseSideGates(settings.engine_gates);
  const tfSideGates = parseTfSideGates(settings.engine_gates);
  const engineProfiles = parseEngineProfiles(settings.engine_gates);
  const engineCaps = parseEngineCaps(settings.engine_gates);
  const capBySymbol = new Map<string, number>();
  const capByCoin = new Map<string, number>();
  let universeHasKnownCaps = false;
  for (const u of universe) {
    const capVal = Number(u.market_cap_usd) || 0;
    if (capVal > 0) universeHasKnownCaps = true;
    capBySymbol.set(u.symbol, capVal);
    capByCoin.set(fillCoin(u.symbol), capVal);
  }
  function assetCapForSymbol(symbol: string): number {
    return capBySymbol.get(symbol) ?? capByCoin.get(fillCoin(symbol)) ?? 0;
  }
  const levRange = normalizeLeverageRange(settings.min_leverage, settings.max_leverage);
  const userLevCap = levRange.max;
  const minLev = levRange.min;
  const levMemo = new Map<string, number>();

  async function coinMaxLev(sym: string) {
    let n = levMemo.get(sym);
    if (!n) {
      n = capLeverage(await resolveMaxLeverage(venue, venue === "paper" ? sym : venueSymbol(venue, sym), acc));
      levMemo.set(sym, n);
    }
    return n;
  }

  const pendingTelegram: TelegramSignal[] = [];

  type FoundArmed = ArmedSetup & {
    symbol: string;
    timeframe: Timeframe;
    lastClosedBarTime: number;
    distanceAtr: number;
    existingWatchId?: number | null;
  };

  const pendingOrders = await listPendingLimitOrders();
  const watchOrders = await listWatchLimitOrders();
  const resolvedPendingIds = new Set<number>();
  const pendingDistMap = new Map<number, number>();
  const survivingWatch: FoundArmed[] = [];

  async function adoptFilledOrderIfOnVenue(o: LimitOrderRow): Promise<boolean> {
    if (o.mode !== "live" || !live || !adapter) return false;
    try {
      const freshBook = await withTimeout(adapter.fetchPositions(acc), 4000);
      const hit = freshBook.find(
        (p) =>
          p.qty > 0 &&
          p.side === o.side &&
          (sameCoin(p.symbol, o.symbol) || sameCoin(p.symbol, venueSymbol(venue, o.symbol))),
      );
      if (!shouldAdoptInsteadOfCancel({ venueHasPosition: Boolean(hit) })) return false;
      const recon = await reconcileLiveVenuePositions({
        adapter,
        acc,
        venue,
        venueBook: [hit!],
        lastBars,
        equity,
        limitOrdersHint: [o],
      });
      if (recon.adopted > 0) {
        opened += recon.adopted;
        openCount += recon.adopted;
        if (isHtfTf((o.timeframe as Timeframe) || "5m")) htfOpen += recon.adopted;
        held.add(fillCoin(o.symbol));
      } else {
        await markLimitOrderFilled(o.id).catch(() => undefined);
      }
      return true;
    } catch {
      return false;
    }
  }

  async function cancelPendingRow(o: LimitOrderRow, reason: string) {
    if (o.mode === "live" && live && adapter) {
      if (adapter.cancelOrder && o.exchange_order_id) {
        try {
          await withTimeout(
            adapter.cancelOrder(acc, {
              symbol: venueSymbol(venue, o.symbol),
              orderId: o.exchange_order_id,
            }),
            5000,
          );
        } catch {
          /* check venue position below before cancelling DB row */
        }
      }
      if (await adoptFilledOrderIfOnVenue(o)) return;
    }
    await cancelLimitOrder(o.id, reason);
  }

  async function demotePendingRowToWatch(o: LimitOrderRow, distanceAtr?: number): Promise<boolean> {
    if (o.mode === "live" && live && adapter && adapter.cancelOrder && o.exchange_order_id) {
      try {
        const res = await withTimeout(
          adapter.cancelOrder(acc, {
            symbol: venueSymbol(venue, o.symbol),
            orderId: o.exchange_order_id,
          }),
          5000,
        );
        if (await adoptFilledOrderIfOnVenue(o)) return false;
        if (!res.ok) return false;
      } catch {
        await adoptFilledOrderIfOnVenue(o).catch(() => false);
        return false;
      }
    }
    return demoteLimitOrderToWatch(o.id, distanceAtr);
  }

  async function cancelRemainingPending(reason: string) {
    for (const rem of pendingOrders) {
      if (resolvedPendingIds.has(rem.id)) continue;
      resolvedPendingIds.add(rem.id);
      await cancelPendingRow(rem, reason);
    }
  }

  const scanDonePreview = {
    "5m": Number(settings.scan_done_5m) || 0,
    "15m": Number(settings.scan_done_15m) || 0,
    "1h": Number(settings.scan_done_1h) || 0,
    "4h": Number(settings.scan_done_4h) || 0,
  };
  const totalBudgetMs = tickBudgetMs();
  const deadline = t0 + totalBudgetMs;
  const preScanHasDueTfs = dueTimeframes(nowMs, scanDonePreview, opts.source).length > 0;
  const preScanDeadline = computePreScanDeadline({
    t0,
    totalBudgetMs,
    hasDueTfs: preScanHasDueTfs,
  });

  const isDeep5mEngine = (ind: string) =>
    ind === "fractal limit 1.15R" ||
    ind === "ketex 1" ||
    ind === "ketex 2" ||
    ind === "عن ورژن 6" ||
    ind === "عن ورژن 7";
  const needsDeep5m =
    pendingOrders.some((o) => isDeep5mEngine(o.indicator)) ||
    watchOrders.some((o) => isDeep5mEngine(o.indicator));
  const { pendingKeys, watchKeys } = splitQueueKlineKeys({ pendingOrders, watchOrders });
  const pendingBarsMap = new Map<string, ReturnType<typeof onlyClosedBars>>();
  if (pendingKeys.length && Date.now() < preScanDeadline) {
    await mapPool(pendingKeys, 6, async (key) => {
      const tMs = remainingTimeoutMs({ now: Date.now(), deadline: preScanDeadline, maxMs: 2500, minGuardMs: 80 });
      if (tMs < 250) return;
      const [sym, rawTf] = key.split("|") as [string, KlineTf];
      const limit =
        rawTf === "1d" || rawTf === "1w"
          ? HTF_SCAN_BARS
          : rawTf === "5m" && needsDeep5m
            ? RESAMPLE_5M_BARS
            : SCAN_BARS;
      try {
        const bars = await withTimeout(fetchKlinesCached(sym, rawTf, limit, venue), tMs);
        pendingBarsMap.set(key, onlyClosedBars(bars, rawTf));
      } catch {
        pendingBarsMap.set(key, []);
      }
    });
  }
  if (watchKeys.length && Date.now() < preScanDeadline) {
    await mapPool(watchKeys, 6, async (key) => {
      const tMs = remainingTimeoutMs({ now: Date.now(), deadline: preScanDeadline, maxMs: 2500, minGuardMs: 80 });
      if (tMs < 250) return;
      const [sym, rawTf] = key.split("|") as [string, KlineTf];
      const limit =
        rawTf === "1d" || rawTf === "1w"
          ? HTF_SCAN_BARS
          : rawTf === "5m" && needsDeep5m
            ? RESAMPLE_5M_BARS
            : SCAN_BARS;
      try {
        const bars = await withTimeout(fetchKlinesCached(sym, rawTf, limit, venue), tMs);
        pendingBarsMap.set(key, onlyClosedBars(bars, rawTf));
      } catch {
        pendingBarsMap.set(key, []);
      }
    });
  }

  if (pendingOrders.length) {
    if (openCount >= maxPos) {
      await cancelRemainingPending("max positions reached");
    } else {
      let liveOpenOrders: VenueOpenOrder[] | null = null;
      const loadedOpenOrderSyms = new Set<string>();
      const livePendingOrders = pendingOrders.filter((o) => o.mode === "live");
      if (live && adapter && livePendingOrders.length && (!liveBookReady || !venueBook || liveClosedInLoop > 0 || reconAdopted > 0)) {
        try {
          venueBook = await withTimeout(adapter.fetchPositions(acc), 4000);
          liveBookReady = true;
        } catch {
          /* keep earlier venueBook */
        }
      }
      if (live && adapter?.fetchOpenOrders && livePendingOrders.length) {
        const livePendingSyms = [...new Set(livePendingOrders.map((o) => venueSymbol(venue, o.symbol)))];
        try {
          const collected: VenueOpenOrder[] = [];
          await mapPool(livePendingSyms, 4, async (vs) => {
            try {
              const ords = await withTimeout(adapter.fetchOpenOrders!(acc, vs), 4500);
              loadedOpenOrderSyms.add(vs);
              collected.push(...ords);
            } catch {
              /* skip symbol on error so resting orders are not falsely cancelled */
            }
          });
          if (loadedOpenOrderSyms.size > 0) {
            liveOpenOrders = collected;
          }
        } catch {
          liveOpenOrders = null;
        }
      }

      for (const o of pendingOrders) {
        if (resolvedPendingIds.has(o.id)) continue;
        if (openCount >= maxPos) {
          await cancelRemainingPending("max positions reached");
          break;
        }
        const tf = (o.timeframe as Timeframe) in TF_MS ? (o.timeframe as Timeframe) : "5m";
        const coin = fillCoin(o.symbol);
        const side = o.side === "short" ? ("short" as const) : ("long" as const);

        if (o.mode === "live") {
          if (!live || !adapter) continue;
          if (o.venue && o.venue !== "paper" && bookVenue(o.venue) !== venue) continue;
          const vs = venueSymbol(venue, o.symbol);
          const venueHit = venueBook?.find(
            (p) => p.qty > 0 && p.side === side && (sameCoin(p.symbol, o.symbol) || sameCoin(p.symbol, vs)),
          );
          if (venueHit && !hasMatchingLiveOpenPosition(venueHit, stillOpen, venue)) {
            const htfFull = isHtfTf(tf) && htfMax > 0 && htfOpen >= htfMax;
            if ((openCount >= maxPos && !autoTrimExcess) || htfFull) {
              const closedCap = await adapter.closePosition(acc, vs).catch(() => ({ ok: false, message: "close failed" }));
              if (closedCap.ok || closedCap.message === "flat") {
                resolvedPendingIds.add(o.id);
                await cancelLimitOrder(o.id, openCount >= maxPos ? "max positions reached" : "htf cap reached");
                continue;
              }
              // Close failed — NEVER drop a live exchange trade without DB record & SL/TP.
            }
            let liveEntry = Number(o.entry);
            let liveQty = Number(o.qty);
            let liveLev = Number(o.leverage) || 1;
            try {
              const book = await adapter.fetchPositions(acc);
              const hit = book.find(
                (p) => p.qty > 0 && p.side === side && (sameCoin(p.symbol, o.symbol) || sameCoin(p.symbol, vs)),
              );
              if (hit) {
                if (hit.entry > 0) liveEntry = hit.entry;
                if (hit.qty > 0) liveQty = hit.qty;
                if (hit.leverage > 0) liveLev = hit.leverage;
              }
            } catch {
              /* use order numbers */
            }
            const rebased = rebaseStopsFromFill({
              paperEntry: Number(o.entry),
              fill: liveEntry,
              sl: Number(o.sl),
              tp: Number(o.tp),
            });
            const prot: ProtectionSnapshot = await adapter.fetchProtection(acc, { symbol: vs, sl: rebased.sl, tp: rebased.tp }).catch(() => ({
              onVenue: true,
              hasSl: false,
              hasTp: false,
              unknown: true,
            }));
            let fillConfirm: PlaceOrderResult | null = null;
            if (
              prot.unknown ||
              !isProtectionMatched({
                side,
                entry: liveEntry,
                wantSl: rebased.sl,
                wantTp: rebased.tp,
                prot,
              })
            ) {
              await adapter
                .updateStop(acc, { symbol: vs, side, sl: rebased.sl, tp: rebased.tp, qty: liveQty })
                .catch(() => undefined);
              fillConfirm = await confirmLiveFill(adapter, acc, vs, rebased.sl, rebased.tp, o.exchange_order_id ?? undefined, {
                side,
                qty: liveQty,
              });
            }
            const fillNotional = liveQty * liveEntry;
            const fillMargin = fillNotional / Math.max(1, liveLev);
            const fillRisk = liveQty * Math.abs(liveEntry - rebased.sl);
            const fillFees = (fillNotional * FEE_BPS) / 10000;
            const fillBarTime = latestClosedOpen(TF_MS[tf], nowMs);
            const orphan = Boolean(fillConfirm && !fillConfirm.ok && fillConfirm.liveOpen);
            if (fillConfirm && !fillConfirm.ok && !fillConfirm.liveOpen) {
              resolvedPendingIds.add(o.id);
              await cancelLimitOrder(o.id, "venue cancelled");
              continue;
            }
            const rebasedTp1 = rebaseOptionalPrice(o.tp1, Number(o.entry), liveEntry);
            const rebasedBeOffsetR =
              o.be_offset_pct != null && Number(o.be_offset_pct) > 0
                ? computeBeOffsetR({
                    entry: liveEntry,
                    sl: rebased.sl,
                    baseOffsetR: o.be_offset_r ?? 0,
                    beOffsetPct: o.be_offset_pct,
                    beFeeMinLockR: o.be_fee_lock_r ?? 0,
                  })
                : o.be_offset_r ?? null;
            const { id: posId } = await insertLivePositionGuaranteed(
              {
                mode: "live",
                venue,
                symbol: o.symbol,
                timeframe: tf,
                indicator: o.indicator,
                side,
                entry: liveEntry,
                sl: rebased.sl,
                tp: rebased.tp,
                qty: liveQty,
                leverage: liveLev,
                notional: fillNotional,
                risk: fillRisk,
                fees: fillFees,
                orderId: o.exchange_order_id ?? undefined,
                barTime: fillBarTime,
                origSl: rebased.sl,
                atr: o.atr ?? undefined,
                equityAtOpen: equity,
                rrPlanned: Number(o.rr),
                margin: fillMargin,
                signalReason: orphan ? `${o.reason ?? ""} · ${ORPHAN_MARK}` : o.reason ?? "",
                tp1: rebasedTp1,
                tp1Frac: o.tp1_frac ?? null,
                beAtR: o.be_at_r ?? null,
                beOffsetR: rebasedBeOffsetR,
                be2AtR: o.be2_at_r ?? null,
                be2OffsetR: o.be2_offset_r ?? null,
                beCloseOnly: Boolean(o.be_close_only),
                beOffsetPct: o.be_offset_pct ?? null,
                beFeeMinLockR: o.be_fee_lock_r ?? null,
                maxHoldBars: o.max_hold_bars ?? null,
              },
              stillOpen,
              venue,
            );
            resolvedPendingIds.add(o.id);
            await markLimitOrderFilled(o.id);
            if (posId) {
              stillOpen = await listOpenPositions();
              openCount += 1;
              opened += 1;
              if (isHtfTf(tf)) htfOpen += 1;
              held.add(coin);
              filledBars.add(barFillKey(o.symbol, tf, fillBarTime));
              openLevs.push(liveLev);
              usedMargin += fillMargin;
              available = Math.max(0, available - fillMargin);
              const saved = await insertSignal({
                barTime: fillBarTime,
                symbol: o.symbol,
                timeframe: tf,
                indicator: o.indicator,
                side,
                entry: liveEntry,
                sl: rebased.sl,
                tp: rebased.tp,
                rr: Number(o.rr),
                atr: o.atr ?? 0,
                reason: `${o.reason ?? ""} · limit fill`,
                taken: true,
              }).catch(() => ({ id: 0, created: false }));
              if (saved.created) {
                pendingTelegram.push({
                  symbol: o.symbol,
                  timeframe: tf,
                  indicator: o.indicator,
                  side,
                  entry: liveEntry,
                  sl: rebased.sl,
                  tp: rebased.tp,
                  rr: Number(o.rr),
                  reason: `${o.reason ?? ""} · limit fill`,
                  taken: true,
                  skip: "",
                });
              }
              if (openCount >= maxPos) {
                await cancelRemainingPending("max positions reached");
                break;
              }
            } else {
              await rememberOrphanFill({
                venue,
                symbol: o.symbol,
                side,
                qty: liveQty,
                entry: liveEntry,
                sl: rebased.sl,
                tp: rebased.tp,
                leverage: liveLev,
                notional: fillNotional,
                risk: fillRisk,
                fees: fillFees,
                timeframe: tf,
                indicator: o.indicator,
                barTime: fillBarTime,
                orderId: o.exchange_order_id ?? undefined,
                origSl: rebased.sl,
                tp1: rebasedTp1,
                tp1Frac: o.tp1_frac ?? null,
                beAtR: o.be_at_r ?? null,
                beOffsetR: rebasedBeOffsetR,
                be2AtR: o.be2_at_r ?? null,
                be2OffsetR: o.be2_offset_r ?? null,
                beCloseOnly: Boolean(o.be_close_only),
                beOffsetPct: o.be_offset_pct ?? null,
                beFeeMinLockR: o.be_fee_lock_r ?? null,
                maxHoldBars: o.max_hold_bars ?? null,
                reason: o.reason ?? "limit fill",
              }).catch(() => undefined);
            }
            continue;
          }
          if (liveBookReady && liveOpenOrders != null && loadedOpenOrderSyms.has(vs) && o.exchange_order_id) {
            const stillResting = liveOpenOrders.some(
              (ord) =>
                ord.orderId === o.exchange_order_id ||
                (venue === "lighter" &&
                  (sameCoin(ord.symbol, o.symbol) || sameCoin(ord.symbol, vs)) &&
                  !ord.reduceOnly &&
                  (ord.side == null || ord.side === side)),
            );
            if (!stillResting) {
              resolvedPendingIds.add(o.id);
              if (!(await adoptFilledOrderIfOnVenue(o))) {
                await cancelLimitOrder(o.id, "venue cancelled");
              }
              continue;
            }
          }
        }

        const bars = pendingBarsMap.get(`${o.symbol}|${tf}`) ?? [];
        const bars5m = pendingBarsMap.get(`${o.symbol}|5m`) ?? [];
        const htfBars = pendingBarsMap.get(`${o.symbol}|${HTF_OF[tf]}`) ?? [];
        const htf2Bars = pendingBarsMap.get(`${o.symbol}|${HTF2_OF[tf]}`) ?? [];
        const htfMap = buildHtfMapFromGetter(o.symbol, (s, ktf) => pendingBarsMap.get(`${s}|${ktf}`) ?? [], nowMs);
        let currentArmed: ArmedSetup | null | undefined = undefined;
        if (
          !isFixedBarLimitEngine(o.indicator) &&
          bars.length >= MIN_BARS &&
          hasRequiredHtfBars(o.indicator, tf, pendingBarsMap, o.symbol)
        ) {
          try {
            const htfOpt = htfBars.length > 20 ? htfBars : undefined;
            const htf2Opt = htf2Bars.length > 10 ? htf2Bars : undefined;
            const profile = getEngineProfile(engineProfiles, o.indicator as IndicatorName, tf);
            const res = runIndicator(
              bars,
              tf,
              o.indicator as IndicatorName,
              htfOpt,
              htf2Opt,
              htfMap,
              profile ? { profile } : undefined,
            );
            const list = res.armedSetups?.length ? res.armedSetups : res.armedSetup ? [res.armedSetup] : [];
            currentArmed = list.find((a) => a.side === side) ?? null;
          } catch {
            currentArmed = undefined;
          }
        }
        const gateMuted =
          !isEngineOn(engineGates, o.indicator as IndicatorName, tf) ||
          !isSideOn(sideGates, o.indicator, side, tf, tfSideGates) ||
          !isEngineCapAllowed(engineCaps, o.indicator, assetCapForSymbol(o.symbol), universeHasKnownCaps);
        const evalRes = evaluatePendingLimit({
          order: {
            symbol: o.symbol,
            timeframe: tf,
            indicator: o.indicator as IndicatorName,
            side,
            entry: Number(o.entry),
            sl: Number(o.sl),
            tp: Number(o.tp),
            rr: Number(o.rr),
            beAtR: o.be_at_r ?? null,
            beOffsetR: o.be_offset_r ?? null,
            be2AtR: o.be2_at_r ?? null,
            be2OffsetR: o.be2_offset_r ?? null,
            beCloseOnly: Boolean(o.be_close_only),
            beOffsetPct: o.be_offset_pct ?? null,
            beFeeMinLockR: o.be_fee_lock_r ?? null,
            tp1: o.tp1 ?? null,
            tp1Frac: o.tp1_frac ?? null,
            maxHoldBars: o.max_hold_bars ?? null,
            cancelOnTp: Boolean(o.cancel_on_tp),
            frontRunR: o.front_run_r ?? null,
            slCloseConfirm: Boolean(o.sl_close_confirm),
            openGapGuard: Boolean(o.open_gap_guard),
            replaceEveryBar: Boolean(o.replace_every_bar),
            armedBarTime: Number(o.armed_bar_time),
            ftcWait: Number(o.ftc_wait) || 8,
            reason: o.reason,
          },
          closedBars: bars,
          ttlBars: resolveSmartLimitTtlBars(tf, settings.limit_ttl_bars, o.ftc_wait),
          gateMuted,
          capReached: openCount >= maxPos,
          htfCapReached: htfMax > 0 && htfOpen >= htfMax,
          duplicateHeld: held.has(coin),
          currentArmed,
        });

        if (evalRes.action === "cancel") {
          if (
            Boolean(o.replace_every_bar) &&
            evalRes.cancelReason === "queue expired" &&
            currentArmed &&
            currentArmed.side === side &&
            currentArmed.armedBarTime > Number(o.armed_bar_time)
          ) {
            const nextQty = Number(o.qty);
            let nextExchangeOrderId: string | null = null;
            let liveReplaceReady = o.mode !== "live";
            let liveFilledOnReplace = false;
            if (o.mode === "live" && live && adapter) {
              const vs = venueSymbol(venue, o.symbol);
              let cancelledOld = !o.exchange_order_id;
              if (adapter.cancelOrder && o.exchange_order_id) {
                try {
                  const cRes = await withTimeout(
                    adapter.cancelOrder(acc, { symbol: vs, orderId: o.exchange_order_id }),
                    5000,
                  );
                  cancelledOld = cRes.ok;
                } catch {
                  cancelledOld = false;
                }
              }
              if (await adoptFilledOrderIfOnVenue(o)) {
                resolvedPendingIds.add(o.id);
                continue;
              }
              if (cancelledOld && adapter.placeLimitOrder) {
                try {
                  const repRes = await withTimeout(
                    adapter.placeLimitOrder(acc, {
                      symbol: vs,
                      side,
                      qty: nextQty,
                      leverage: Number(o.leverage) || 1,
                      entry: currentArmed.entry,
                      sl: currentArmed.sl,
                      tp: currentArmed.tp,
                      marginMode,
                    }),
                    6000,
                  );
                  if (repRes.filled || repRes.liveOpen) {
                    liveFilledOnReplace = true;
                    nextExchangeOrderId = repRes.orderId ?? null;
                  } else if (repRes.ok) {
                    nextExchangeOrderId = repRes.orderId ?? null;
                    liveReplaceReady = true;
                  }
                } catch {
                  liveReplaceReady = false;
                }
              }
            }
            if (liveFilledOnReplace) {
              const updatedFields = {
                entry: currentArmed.entry,
                sl: currentArmed.sl,
                tp: currentArmed.tp,
                rr: currentArmed.rr,
                atr: currentArmed.atr,
                beAtR: currentArmed.beAtR ?? null,
                beOffsetR: currentArmed.beOffsetR ?? null,
                be2AtR: currentArmed.be2AtR ?? null,
                be2OffsetR: currentArmed.be2OffsetR ?? null,
                beCloseOnly: Boolean(currentArmed.beCloseOnly),
                beOffsetPct: currentArmed.beOffsetPct ?? null,
                beFeeMinLockR: currentArmed.beFeeMinLockR ?? null,
                tp1: currentArmed.tp1 ?? null,
                tp1Frac: currentArmed.tp1Frac ?? null,
                maxHoldBars: currentArmed.maxHoldBars ?? null,
                slCloseConfirm: Boolean(currentArmed.slCloseConfirm),
                qty: nextQty,
                leverage: Number(o.leverage) || 1,
                notionalUsd: Number(o.notional_usd) || nextQty * currentArmed.entry,
                riskUsd: nextQty * Math.abs(currentArmed.entry - currentArmed.sl),
                marginUsd: Number(o.margin_usd) || 0,
                armedBarTime: currentArmed.armedBarTime,
                ftcWait: currentArmed.ftcWait,
                maxWaitBars: resolveSmartLimitTtlBars(tf, settings.limit_ttl_bars, currentArmed.ftcWait),
                reason: currentArmed.reason,
                distanceAtr: approachDistanceAtr({
                  entry: currentArmed.entry,
                  currentPrice: bars5m.length ? bars5m[bars5m.length - 1]!.close : bars[bars.length - 1]!.close,
                  atr: currentArmed.atr,
                }),
                exchangeOrderId: nextExchangeOrderId,
              };
              await updatePendingLimitOrderSetup(o.id, updatedFields).catch(() => false);
              resolvedPendingIds.add(o.id);
              await adoptFilledOrderIfOnVenue({
                ...o,
                entry: updatedFields.entry,
                sl: updatedFields.sl,
                tp: updatedFields.tp,
                rr: updatedFields.rr,
                atr: updatedFields.atr,
                be_at_r: updatedFields.beAtR,
                be_offset_r: updatedFields.beOffsetR,
                be2_at_r: updatedFields.be2AtR,
                be2_offset_r: updatedFields.be2OffsetR,
                be_close_only: updatedFields.beCloseOnly ? 1 : 0,
                be_offset_pct: updatedFields.beOffsetPct,
                be_fee_lock_r: updatedFields.beFeeMinLockR,
                tp1: updatedFields.tp1,
                tp1_frac: updatedFields.tp1Frac,
                max_hold_bars: updatedFields.maxHoldBars,
                sl_close_confirm: updatedFields.slCloseConfirm ? 1 : 0,
                armed_bar_time: updatedFields.armedBarTime,
                reason: updatedFields.reason,
                exchange_order_id: nextExchangeOrderId ?? o.exchange_order_id,
              }).catch(() => undefined);
              continue;
            }
            if (liveReplaceReady) {
              const updatedOk = await updatePendingLimitOrderSetup(o.id, {
                entry: currentArmed.entry,
                sl: currentArmed.sl,
                tp: currentArmed.tp,
                rr: currentArmed.rr,
                atr: currentArmed.atr,
                beAtR: currentArmed.beAtR ?? null,
                beOffsetR: currentArmed.beOffsetR ?? null,
                be2AtR: currentArmed.be2AtR ?? null,
                be2OffsetR: currentArmed.be2OffsetR ?? null,
                beCloseOnly: Boolean(currentArmed.beCloseOnly),
                beOffsetPct: currentArmed.beOffsetPct ?? null,
                beFeeMinLockR: currentArmed.beFeeMinLockR ?? null,
                tp1: currentArmed.tp1 ?? null,
                tp1Frac: currentArmed.tp1Frac ?? null,
                maxHoldBars: currentArmed.maxHoldBars ?? null,
                slCloseConfirm: Boolean(currentArmed.slCloseConfirm),
                qty: nextQty,
                leverage: Number(o.leverage) || 1,
                notionalUsd: Number(o.notional_usd) || nextQty * currentArmed.entry,
                riskUsd: nextQty * Math.abs(currentArmed.entry - currentArmed.sl),
                marginUsd: Number(o.margin_usd) || 0,
                armedBarTime: currentArmed.armedBarTime,
                ftcWait: currentArmed.ftcWait,
                maxWaitBars: resolveSmartLimitTtlBars(tf, settings.limit_ttl_bars, currentArmed.ftcWait),
                reason: currentArmed.reason,
                distanceAtr: approachDistanceAtr({
                  entry: currentArmed.entry,
                  currentPrice: bars5m.length ? bars5m[bars5m.length - 1]!.close : bars[bars.length - 1]!.close,
                  atr: currentArmed.atr,
                }),
                exchangeOrderId: nextExchangeOrderId,
              });
              if (updatedOk) continue;
            }
          }
          resolvedPendingIds.add(o.id);
          await cancelPendingRow(o, evalRes.cancelReason);
          continue;
        }

        if (evalRes.action === "fill" && o.mode !== "live") {
          const fillMargin = Number(o.margin_usd) || 0;
          if (openCount >= maxPos) {
            resolvedPendingIds.add(o.id);
            await cancelRemainingPending("max positions reached");
            break;
          }
          if (held.has(coin)) {
            resolvedPendingIds.add(o.id);
            await cancelLimitOrder(o.id, "duplicate symbol");
            continue;
          }
          if (isHtfTf(tf) && htfMax > 0 && htfOpen >= htfMax) {
            resolvedPendingIds.add(o.id);
            await cancelLimitOrder(o.id, "htf cap reached");
            continue;
          }
          if (available <= 0 || fillMargin > available + 1e-6) {
            resolvedPendingIds.add(o.id);
            await cancelLimitOrder(o.id, "insufficient margin");
            continue;
          }
          const fillNotional = Number(o.notional_usd) || Number(o.qty) * evalRes.fillPrice;
          if (fillNotional < PAPER_MIN_NOTIONAL_USD) {
            resolvedPendingIds.add(o.id);
            await cancelLimitOrder(o.id, "pattern failed");
            continue;
          }
          let fill5mTime: number | null = null;
          try {
            const cachedWatch5m = pendingBarsMap.get(`${o.symbol}|5m`);
            const closed5mBars =
              cachedWatch5m && cachedWatch5m.length
                ? cachedWatch5m
                : onlyClosedBars(
                    lastBars.get(o.symbol) ?? (await withTimeout(fetchKlinesCached(o.symbol, "5m", SCAN_BARS, venue), 2500)),
                    "5m",
                  );
            fill5mTime = resolveLimitFill5mTime({
              bars5m: closed5mBars,
              fillBarTime: evalRes.fillBarTime,
              tfMs: TF_MS[tf],
              side,
              entry: evalRes.fillPrice,
              sl: Number(o.sl),
            });
          } catch {
            fill5mTime = null;
          }
          const fillFees = estimatePaperFee(fillNotional, PAPER_MAKER_BPS);
          const paperBeOffsetR =
            o.be_offset_pct != null && Number(o.be_offset_pct) > 0
              ? computeBeOffsetR({
                  entry: evalRes.fillPrice,
                  sl: Number(o.sl),
                  baseOffsetR: o.be_offset_r ?? 0,
                  beOffsetPct: o.be_offset_pct,
                  beFeeMinLockR: o.be_fee_lock_r ?? 0,
                })
              : o.be_offset_r ?? null;
          const posId = await insertPosition({
            mode: "paper",
            venue: "paper",
            symbol: o.symbol,
            timeframe: tf,
            indicator: o.indicator,
            side,
            entry: evalRes.fillPrice,
            sl: Number(o.sl),
            tp: Number(o.tp),
            qty: Number(o.qty),
            leverage: Number(o.leverage) || 1,
            notional: fillNotional,
            risk: Number(o.risk_usd) || Number(o.qty) * Math.abs(evalRes.fillPrice - Number(o.sl)),
            fees: fillFees,
            barTime: evalRes.fillBarTime,
            openedAt: new Date(fill5mTime ?? evalRes.fillBarTime).toISOString(),
            origSl: Number(o.sl),
            atr: o.atr ?? undefined,
            equityAtOpen: equity,
            rrPlanned: Number(o.rr),
            margin: fillMargin,
            signalReason: `${o.reason ?? ""} · limit fill`,
            tp1: o.tp1 ?? null,
            tp1Frac: o.tp1_frac ?? null,
            beAtR: o.be_at_r ?? null,
            beOffsetR: paperBeOffsetR,
            be2AtR: o.be2_at_r ?? null,
            be2OffsetR: o.be2_offset_r ?? null,
            beCloseOnly: Boolean(o.be_close_only),
            beOffsetPct: o.be_offset_pct ?? null,
            beFeeMinLockR: o.be_fee_lock_r ?? null,
            maxHoldBars: o.max_hold_bars ?? null,
          });
          resolvedPendingIds.add(o.id);
          if (posId) {
            await markLimitOrderFilled(o.id);
            openCount += 1;
            opened += 1;
            if (isHtfTf(tf)) htfOpen += 1;
            held.add(coin);
            filledBars.add(barFillKey(o.symbol, tf, evalRes.fillBarTime));
            openLevs.push(Number(o.leverage) || 1);
            usedMargin += fillMargin;
            available = Math.max(0, available - fillMargin);
            const saved = await insertSignal({
              barTime: evalRes.fillBarTime,
              symbol: o.symbol,
              timeframe: tf,
              indicator: o.indicator,
              side,
              entry: evalRes.fillPrice,
              sl: Number(o.sl),
              tp: Number(o.tp),
              rr: Number(o.rr),
              atr: o.atr ?? 0,
              reason: `${o.reason ?? ""} · limit fill`,
              taken: true,
            }).catch(() => ({ id: 0, created: false }));
            if (saved.created) {
              pendingTelegram.push({
                symbol: o.symbol,
                timeframe: tf,
                indicator: o.indicator,
                side,
                entry: evalRes.fillPrice,
                sl: Number(o.sl),
                tp: Number(o.tp),
                rr: Number(o.rr),
                reason: `${o.reason ?? ""} · limit fill`,
                taken: true,
                skip: "",
              });
            }
            if (openCount >= maxPos) {
              await cancelRemainingPending("max positions reached");
              break;
            }
          } else {
            await cancelLimitOrder(o.id, "duplicate symbol");
          }
          continue;
        }

        const hasFreshPx = bars5m.length > 0 || bars.length > 0;
        const freshPx =
          bars5m.length > 0
            ? bars5m[bars5m.length - 1]!.close
            : bars.length > 0
              ? bars[bars.length - 1]!.close
              : Number(o.entry);
        const distAtr = hasFreshPx
          ? approachDistanceAtr({
              entry: Number(o.entry),
              currentPrice: freshPx,
              atr: Number(o.atr) || Number(o.entry) * 0.01,
            })
          : Number.isFinite(Number(o.distance_atr))
            ? Number(o.distance_atr)
            : 1;
        pendingDistMap.set(o.id, distAtr);
        if (hasFreshPx) {
          await updateLimitOrderDistance(o.id, distAtr).catch(() => undefined);
        }
      }
    }
  }

  // Reconcile & refresh internal bot watch queue on every tick
  if (watchOrders.length) {
    const stillPendingAfterRecon = await listPendingLimitOrders();
    const stillPendingCoins = new Set<string>(stillPendingAfterRecon.map((o) => `${fillCoin(o.symbol)}:${o.side}`));
    for (const w of watchOrders) {
      const tf = (w.timeframe as Timeframe) in TF_MS ? (w.timeframe as Timeframe) : "5m";
      const coin = fillCoin(w.symbol);
      const side = w.side === "short" ? ("short" as const) : ("long" as const);
      const bars = pendingBarsMap.get(`${w.symbol}|${tf}`) ?? [];
      const bars5m = pendingBarsMap.get(`${w.symbol}|5m`) ?? [];
      const htfBars = pendingBarsMap.get(`${w.symbol}|${HTF_OF[tf]}`) ?? [];
      const htf2Bars = pendingBarsMap.get(`${w.symbol}|${HTF2_OF[tf]}`) ?? [];
      const htfMap = buildHtfMapFromGetter(w.symbol, (s, ktf) => pendingBarsMap.get(`${s}|${ktf}`) ?? [], nowMs);
      let currentArmed: ArmedSetup | null | undefined = undefined;
      if (
        !isFixedBarLimitEngine(w.indicator) &&
        bars.length >= MIN_BARS &&
        hasRequiredHtfBars(w.indicator, tf, pendingBarsMap, w.symbol)
      ) {
        try {
          const htfOpt = htfBars.length > 20 ? htfBars : undefined;
          const htf2Opt = htf2Bars.length > 10 ? htf2Bars : undefined;
          const profile = getEngineProfile(engineProfiles, w.indicator as IndicatorName, tf);
          const res = runIndicator(
            bars,
            tf,
            w.indicator as IndicatorName,
            htfOpt,
            htf2Opt,
            htfMap,
            profile ? { profile } : undefined,
          );
          const list = res.armedSetups?.length ? res.armedSetups : res.armedSetup ? [res.armedSetup] : [];
          currentArmed = list.find((a) => a.side === side) ?? null;
        } catch {
          currentArmed = undefined;
        }
      }
      const gateMuted =
        !isEngineOn(engineGates, w.indicator as IndicatorName, tf) ||
        !isSideOn(sideGates, w.indicator, side, tf, tfSideGates) ||
        !isEngineCapAllowed(engineCaps, w.indicator, assetCapForSymbol(w.symbol), universeHasKnownCaps);
      const evalRes = evaluatePendingLimit({
        order: {
          symbol: w.symbol,
          timeframe: tf,
          indicator: w.indicator as IndicatorName,
          side,
          entry: Number(w.entry),
          sl: Number(w.sl),
          tp: Number(w.tp),
          rr: Number(w.rr),
          beAtR: w.be_at_r ?? null,
          beOffsetR: w.be_offset_r ?? null,
          be2AtR: w.be2_at_r ?? null,
          be2OffsetR: w.be2_offset_r ?? null,
          beCloseOnly: Boolean(w.be_close_only),
          beOffsetPct: w.be_offset_pct ?? null,
          beFeeMinLockR: w.be_fee_lock_r ?? null,
          tp1: w.tp1 ?? null,
          tp1Frac: w.tp1_frac ?? null,
          maxHoldBars: w.max_hold_bars ?? null,
          cancelOnTp: Boolean(w.cancel_on_tp),
          frontRunR: w.front_run_r ?? null,
          slCloseConfirm: Boolean(w.sl_close_confirm),
          openGapGuard: Boolean(w.open_gap_guard),
          replaceEveryBar: Boolean(w.replace_every_bar),
          armedBarTime: Number(w.armed_bar_time),
          ftcWait: Number(w.ftc_wait) || 8,
          reason: w.reason,
        },
        closedBars: bars,
        ttlBars: resolveSmartLimitTtlBars(tf, settings.limit_ttl_bars, w.ftc_wait),
        gateMuted,
        capReached: false,
        htfCapReached: false,
        duplicateHeld: held.has(coin) || stillPendingCoins.has(`${coin}:${side}`),
        currentArmed,
      });

      if (evalRes.action === "cancel") {
        if (
          Boolean(w.replace_every_bar) &&
          evalRes.cancelReason === "queue expired" &&
          currentArmed &&
          currentArmed.side === side &&
          currentArmed.armedBarTime > Number(w.armed_bar_time)
        ) {
          // replace_every_bar watch refreshes straight into survivingWatch for current bar
        } else {
          await cancelLimitOrder(w.id, evalRes.cancelReason);
          continue;
        }
      }
      if (evalRes.action === "fill") {
        // Never phantom-fill an internal watch setup that was never submitted to the venue.
        await cancelLimitOrder(w.id, "pattern failed");
        continue;
      }
      if (bars.length < MIN_BARS) {
        // Watch bars deferred due to pre-scan budget: keep existing watch row untouched for next tick.
        continue;
      }

      const freshPx =
        bars5m.length > 0
          ? bars5m[bars5m.length - 1]!.close
          : bars.length > 0
            ? bars[bars.length - 1]!.close
            : Number(w.entry);
      const upgradedArmed = currentArmed && currentArmed.side === side ? currentArmed : null;
      const entry = upgradedArmed ? upgradedArmed.entry : Number(w.entry);
      const sl = upgradedArmed ? upgradedArmed.sl : Number(w.sl);
      const tp = upgradedArmed ? upgradedArmed.tp : Number(w.tp);
      const rr = upgradedArmed ? upgradedArmed.rr : Number(w.rr);
      const atr = upgradedArmed ? upgradedArmed.atr : Number(w.atr) || entry * 0.01;
      const reason = upgradedArmed ? upgradedArmed.reason : w.reason ?? "";
      const armedBarTime = upgradedArmed ? upgradedArmed.armedBarTime : Number(w.armed_bar_time);
      const ftcWait = upgradedArmed ? upgradedArmed.ftcWait : Number(w.ftc_wait) || 8;
      const lastClosedBarTime = bars[bars.length - 1]?.time ?? armedBarTime;
      const distAtr = approachDistanceAtr({ entry, currentPrice: freshPx, atr });
      await updateLimitOrderDistance(w.id, distAtr).catch(() => undefined);

      survivingWatch.push({
        symbol: w.symbol,
        timeframe: tf,
        indicator: w.indicator as IndicatorName,
        side,
        entry,
        sl,
        tp,
        rr,
        atr,
        beAtR: upgradedArmed ? upgradedArmed.beAtR : w.be_at_r ?? undefined,
        beOffsetR: upgradedArmed ? upgradedArmed.beOffsetR : w.be_offset_r ?? undefined,
        be2AtR: upgradedArmed ? upgradedArmed.be2AtR : w.be2_at_r ?? undefined,
        be2OffsetR: upgradedArmed ? upgradedArmed.be2OffsetR : w.be2_offset_r ?? undefined,
        beCloseOnly: upgradedArmed ? upgradedArmed.beCloseOnly : Boolean(w.be_close_only),
        beOffsetPct: upgradedArmed ? upgradedArmed.beOffsetPct : w.be_offset_pct ?? undefined,
        beFeeMinLockR: upgradedArmed ? upgradedArmed.beFeeMinLockR : w.be_fee_lock_r ?? undefined,
        tp1: upgradedArmed ? upgradedArmed.tp1 : w.tp1 ?? undefined,
        tp1Frac: upgradedArmed ? upgradedArmed.tp1Frac : w.tp1_frac ?? undefined,
        maxHoldBars: upgradedArmed ? upgradedArmed.maxHoldBars : w.max_hold_bars ?? undefined,
        cancelOnTp: upgradedArmed ? upgradedArmed.cancelOnTp : Boolean(w.cancel_on_tp),
        frontRunR: upgradedArmed ? upgradedArmed.frontRunR : w.front_run_r ?? undefined,
        slCloseConfirm: upgradedArmed ? upgradedArmed.slCloseConfirm : Boolean(w.sl_close_confirm),
        openGapGuard: upgradedArmed ? upgradedArmed.openGapGuard : Boolean(w.open_gap_guard),
        replaceEveryBar: upgradedArmed ? upgradedArmed.replaceEveryBar : Boolean(w.replace_every_bar),
        reason,
        armedBarTime,
        armedBarIndex: upgradedArmed ? upgradedArmed.armedBarIndex : Math.max(0, bars.length - 1),
        armAge: upgradedArmed ? upgradedArmed.armAge : 0,
        ftcWait,
        lastClosedBarTime,
        distanceAtr: distAtr,
        existingWatchId: w.id,
      });
    }
  }

  async function handleLiveLimitPlacement(params: {
    cand: FoundArmed;
    coin: string;
    lev: number;
    sized: { qty: number; notional: number; risk: number; margin: number; fees: number };
    ttlBars: number;
    onQueued: (id: number, orderId?: string) => void;
    onFilled: () => Promise<void> | void;
  }): Promise<"filled" | "queued" | "skipped"> {
    if (!live || !adapter || !hasLiveKeys(settings, venue) || !adapter.placeLimitOrder) return "skipped";
    if (!(await heartbeatTickLock(opts.lock))) return "skipped";
    const { cand, coin, lev, sized, ttlBars } = params;
    const vs = venueSymbol(venue, cand.symbol);
    let liveLast = NaN;
    try {
      liveLast = await fetchVenueLastPrice(venue, cand.symbol);
    } catch {
      liveLast = NaN;
    }
    if (Number.isFinite(liveLast) && liveLast > 0) {
      const slBreachedNow = cand.side === "long" ? liveLast <= cand.sl : liveLast >= cand.sl;
      if (slBreachedNow) {
        if (cand.existingWatchId) await cancelLimitOrder(cand.existingWatchId, "sl engulfed").catch(() => undefined);
        return "skipped";
      }
    }
    if (!cand.existingWatchId) {
      const barAlreadyBooked = await hasLimitOrderForBar({
        symbol: cand.symbol,
        timeframe: cand.timeframe,
        indicator: cand.indicator,
        side: cand.side,
        armedBarTime: cand.armedBarTime,
      }).catch(() => false);
      if (barAlreadyBooked) return "skipped";
    }

    let lmtRes: Awaited<ReturnType<NonNullable<ExchangeAdapter["placeLimitOrder"]>>>;
    try {
      lmtRes = await adapter.placeLimitOrder(acc, {
        symbol: vs,
        side: cand.side,
        qty: sized.qty,
        leverage: lev,
        entry: cand.entry,
        sl: cand.sl,
        tp: cand.tp,
        marginMode,
      });
    } catch {
      lmtRes = { ok: false, message: "placeLimitOrder threw" };
    }

    if (!lmtRes.ok && !lmtRes.liveOpen) {
      return "skipped";
    }
    liveOrderPlacedThisTick = true;

    const placedOrderId = lmtRes.orderId;
    if (lmtRes.filled || lmtRes.liveOpen) {
      let fillPx = lmtRes.fillPrice && lmtRes.fillPrice > 0 ? lmtRes.fillPrice : cand.entry;
      let fillQty = lmtRes.filledQty && lmtRes.filledQty > 0 ? lmtRes.filledQty : sized.qty;
      let fillLev = lev;
      try {
        const book = await adapter.fetchPositions(acc);
        const hit = book.find(
          (p) => p.qty > 0 && p.side === cand.side && (sameCoin(p.symbol, cand.symbol) || sameCoin(p.symbol, vs)),
        );
        if (hit) {
          if (hit.entry > 0) fillPx = hit.entry;
          if (hit.qty > 0) fillQty = hit.qty;
          if (hit.leverage > 0) fillLev = hit.leverage;
        }
      } catch {
        /* keep limit response numbers */
      }
      const rebased = rebaseStopsFromFill({
        paperEntry: cand.entry,
        fill: fillPx,
        sl: lmtRes.sl && lmtRes.sl > 0 ? lmtRes.sl : cand.sl,
        tp: lmtRes.tp && lmtRes.tp > 0 ? lmtRes.tp : cand.tp,
      });
      const fillSl = rebased.sl;
      const fillTp = rebased.tp;
      const fillNotional = fillQty * fillPx;
      const fillMargin = fillNotional / Math.max(1, fillLev);
      if (lmtRes.filled && (leverageOverCap(fillLev, lev) || marginOverBudget(fillMargin, sized.margin))) {
        const closed = await adapter.closePosition(acc, vs).catch(() => ({ ok: false, message: "close failed" }));
        if (closed.ok || closed.message === "flat") {
          filledBars.add(barFillKey(cand.symbol, cand.timeframe, cand.armedBarTime));
          return "skipped";
        }
      }
      const pxRef = Math.max(1e-8, fillPx);
      const missingResStops = !(lmtRes.sl && lmtRes.sl > 0) || !(lmtRes.tp && lmtRes.tp > 0);
      const needStopRebase =
        Math.abs(fillSl - (lmtRes.sl ?? cand.sl)) / pxRef > 1e-4 ||
        Math.abs(fillTp - (lmtRes.tp ?? cand.tp)) / pxRef > 1e-4;
      if (missingResStops || needStopRebase || lmtRes.liveOpen) {
        await adapter
          .updateStop(acc, { symbol: vs, side: cand.side, sl: fillSl, tp: fillTp, qty: fillQty })
          .catch(() => undefined);
      }
      const confirmed = await confirmLiveFill(adapter, acc, vs, fillSl, fillTp, placedOrderId, {
        side: cand.side,
        qty: fillQty,
      });
      if (!confirmed.ok && !confirmed.liveOpen) {
        return "skipped";
      }
      const orphanImmediate = Boolean(!confirmed.ok && confirmed.liveOpen);
      const fillRisk = fillQty * Math.abs(fillPx - fillSl);
      const fillBarTime = cand.lastClosedBarTime || cand.armedBarTime || nowMs;
      const rebasedTp1 = rebaseOptionalPrice(cand.tp1, cand.entry, fillPx);
      const rebasedBeOffsetR =
        cand.beOffsetPct != null && cand.beOffsetPct > 0
          ? computeBeOffsetR({
              entry: fillPx,
              sl: fillSl,
              baseOffsetR: cand.beOffsetR ?? 0,
              beOffsetPct: cand.beOffsetPct,
              beFeeMinLockR: cand.beFeeMinLockR ?? 0,
            })
          : cand.beOffsetR ?? null;
      const { id: posId } = await insertLivePositionGuaranteed(
        {
          mode: "live",
          venue,
          symbol: cand.symbol,
          timeframe: cand.timeframe,
          indicator: cand.indicator,
          side: cand.side,
          entry: fillPx,
          sl: fillSl,
          tp: fillTp,
          qty: fillQty,
          leverage: Math.min(fillLev, lev),
          notional: fillNotional,
          risk: fillRisk,
          fees: lmtRes.feeUsd ?? estimatePaperFee(fillNotional, PAPER_TAKER_BPS),
          orderId: placedOrderId,
          barTime: fillBarTime,
          origSl: fillSl,
          atr: cand.atr,
          equityAtOpen: equity,
          rrPlanned: cand.rr,
          margin: fillMargin,
          signalReason: orphanImmediate
            ? `${cand.reason} · limit immediate fill · ${ORPHAN_MARK}`
            : `${cand.reason} · limit immediate fill`,
          tp1: rebasedTp1,
          tp1Frac: cand.tp1Frac ?? null,
          beAtR: cand.beAtR ?? null,
          beOffsetR: rebasedBeOffsetR,
          be2AtR: cand.be2AtR ?? null,
          be2OffsetR: cand.be2OffsetR ?? null,
          beCloseOnly: Boolean(cand.beCloseOnly),
          beOffsetPct: cand.beOffsetPct ?? null,
          beFeeMinLockR: cand.beFeeMinLockR ?? null,
          maxHoldBars: cand.maxHoldBars ?? null,
        },
        stillOpen,
        venue,
      );
      if (cand.existingWatchId) {
        await markLimitOrderFilled(cand.existingWatchId, { exchangeOrderId: placedOrderId ?? null }).catch(() => undefined);
      }
      if (posId) {
        stillOpen = await listOpenPositions();
        openCount += 1;
        opened += 1;
        if (isHtfTf(cand.timeframe)) htfOpen += 1;
        held.add(coin);
        filledBars.add(barFillKey(cand.symbol, cand.timeframe, fillBarTime));
        openLevs.push(Math.min(fillLev, lev));
        usedMargin += fillMargin;
        available = Math.max(0, available - fillMargin);
        const savedSig = await insertSignal({
          barTime: fillBarTime,
          symbol: cand.symbol,
          timeframe: cand.timeframe,
          indicator: cand.indicator,
          side: cand.side,
          entry: fillPx,
          sl: fillSl,
          tp: fillTp,
          rr: cand.rr,
          atr: cand.atr,
          reason: `${cand.reason} · limit immediate fill`,
          taken: true,
        }).catch(() => ({ id: 0, created: false }));
        if (savedSig.created) {
          pendingTelegram.push({
            symbol: cand.symbol,
            timeframe: cand.timeframe,
            indicator: cand.indicator,
            side: cand.side,
            entry: fillPx,
            sl: fillSl,
            tp: fillTp,
            rr: cand.rr,
            reason: `${cand.reason} · limit immediate fill`,
            taken: true,
            skip: "",
          });
        }
        await params.onFilled();
        return "filled";
      }
      await rememberOrphanFill({
        venue,
        symbol: cand.symbol,
        side: cand.side,
        qty: fillQty,
        entry: fillPx,
        sl: fillSl,
        tp: fillTp,
        leverage: Math.min(fillLev, lev),
        notional: fillNotional,
        risk: fillRisk,
        fees: lmtRes.feeUsd ?? estimatePaperFee(fillNotional, PAPER_TAKER_BPS),
        timeframe: cand.timeframe,
        indicator: cand.indicator,
        barTime: fillBarTime,
        orderId: placedOrderId,
        origSl: fillSl,
        tp1: rebasedTp1,
        tp1Frac: cand.tp1Frac ?? null,
        beAtR: cand.beAtR ?? null,
        beOffsetR: rebasedBeOffsetR,
        be2AtR: cand.be2AtR ?? null,
        be2OffsetR: cand.be2OffsetR ?? null,
        beCloseOnly: Boolean(cand.beCloseOnly),
        beOffsetPct: cand.beOffsetPct ?? null,
        beFeeMinLockR: cand.beFeeMinLockR ?? null,
        maxHoldBars: cand.maxHoldBars ?? null,
        reason: `${cand.reason} · limit immediate fill`,
      }).catch(() => undefined);
      return "skipped";
    }

    let placedId = 0;
    let createdOrPromoted = false;
    if (cand.existingWatchId) {
      createdOrPromoted = await promoteWatchLimitOrder(cand.existingWatchId, {
        entry: cand.entry,
        sl: cand.sl,
        tp: cand.tp,
        rr: cand.rr,
        atr: cand.atr,
        beAtR: cand.beAtR ?? null,
        beOffsetR: cand.beOffsetR ?? null,
        be2AtR: cand.be2AtR ?? null,
        be2OffsetR: cand.be2OffsetR ?? null,
        beCloseOnly: Boolean(cand.beCloseOnly),
        beOffsetPct: cand.beOffsetPct ?? null,
        beFeeMinLockR: cand.beFeeMinLockR ?? null,
        tp1: cand.tp1 ?? null,
        tp1Frac: cand.tp1Frac ?? null,
        maxHoldBars: cand.maxHoldBars ?? null,
        slCloseConfirm: Boolean(cand.slCloseConfirm),
        qty: sized.qty,
        leverage: lev,
        notionalUsd: sized.notional,
        riskUsd: sized.risk,
        marginUsd: sized.margin,
        maxWaitBars: ttlBars,
        reason: cand.reason,
        distanceAtr: cand.distanceAtr,
        exchangeOrderId: placedOrderId ?? null,
      });
      placedId = cand.existingWatchId;
    } else {
      const saved = await insertLimitOrder({
        mode: "live",
        venue,
        symbol: cand.symbol,
        timeframe: cand.timeframe,
        indicator: cand.indicator,
        side: cand.side,
        entry: cand.entry,
        sl: cand.sl,
        tp: cand.tp,
        rr: cand.rr,
        atr: cand.atr,
        beAtR: cand.beAtR ?? null,
        beOffsetR: cand.beOffsetR ?? null,
        be2AtR: cand.be2AtR ?? null,
        be2OffsetR: cand.be2OffsetR ?? null,
        beCloseOnly: Boolean(cand.beCloseOnly),
        beOffsetPct: cand.beOffsetPct ?? null,
        beFeeMinLockR: cand.beFeeMinLockR ?? null,
        tp1: cand.tp1 ?? null,
        tp1Frac: cand.tp1Frac ?? null,
        maxHoldBars: cand.maxHoldBars ?? null,
        cancelOnTp: Boolean(cand.cancelOnTp),
        frontRunR: cand.frontRunR ?? null,
        slCloseConfirm: Boolean(cand.slCloseConfirm),
        openGapGuard: Boolean(cand.openGapGuard),
        replaceEveryBar: Boolean(cand.replaceEveryBar),
        qty: sized.qty,
        leverage: lev,
        notionalUsd: sized.notional,
        riskUsd: sized.risk,
        marginUsd: sized.margin,
        armedBarTime: cand.armedBarTime,
        ftcWait: cand.ftcWait,
        maxWaitBars: ttlBars,
        reason: cand.reason,
        exchangeOrderId: placedOrderId ?? null,
        distanceAtr: cand.distanceAtr,
      });
      createdOrPromoted = saved.created;
      placedId = saved.id;
    }
    if (
      shouldRollbackRestingLimit({
        resting: Boolean(lmtRes.resting ?? lmtRes.ok),
        filled: lmtRes.filled,
        dbPersisted: createdOrPromoted,
      })
    ) {
      if (adapter.cancelOrder && placedOrderId) {
        await withTimeout(
          adapter.cancelOrder(acc, { symbol: vs, orderId: placedOrderId }),
          5000,
        ).catch(() => undefined);
      }
      try {
        const fresh = await withTimeout(adapter.fetchPositions(acc), 4000);
        const hit = fresh.find(
          (p) => p.qty > 0 && p.side === cand.side && (sameCoin(p.symbol, cand.symbol) || sameCoin(p.symbol, vs)),
        );
        if (hit) {
          const recon = await reconcileLiveVenuePositions({
            adapter,
            acc,
            venue,
            venueBook: [hit],
            lastBars,
            equity,
          });
          if (recon.adopted > 0) {
            stillOpen = await listOpenPositions();
            openCount += recon.adopted;
            opened += recon.adopted;
            held.add(coin);
            return "filled";
          }
        }
      } catch {
        /* cancelled cleanly */
      }
      return "skipped";
    }
    if (createdOrPromoted) {
      params.onQueued(placedId, placedOrderId);
      return "queued";
    }
    return "skipped";
  }

  const scanDone = {
    "5m": Number(settings.scan_done_5m) || 0,
    "15m": Number(settings.scan_done_15m) || 0,
    "1h": Number(settings.scan_done_1h) || 0,
    "4h": Number(settings.scan_done_4h) || 0,
  };
  const tfs = dueTimeframes(nowMs, scanDone, opts.source);
  if (!tfs.length) {
    if (survivingWatch.length && openCount < maxPos) {
      const activeBetweenScans = await listPendingLimitOrders();
      const pendingCoinsBetween = new Set<string>(activeBetweenScans.map((o) => `${fillCoin(o.symbol)}:${o.side}`));
      let pendingCnt = activeBetweenScans.length;
      let htfPendingCnt = countHtfOpen(activeBetweenScans.map((o) => o.timeframe));
      let reservedMarginBetween = activeBetweenScans.reduce((accM, o) => accM + Math.max(0, Number(o.margin_usd) || 0), 0);
      const rankedWatch = rankQueueCandidates(
        survivingWatch.map((c) => ({
          ...c,
          coin: fillCoin(c.symbol),
        })),
      );
      const levCapB = userLevCap;
      const rawStackB = Number(settings.stack_lev_count);
      const stackCntB = Number.isFinite(rawStackB) ? Math.max(0, Math.round(rawStackB)) : 2;
      const stackCapB = Math.min(200, Math.max(1, Math.round(Number(settings.stack_lev_cap) || 75)));
      const capPctDefB = Number(settings.capital_pct) || DEFAULT_CAPITAL_PCT;
      const capBaseB = parseCapitalBase(settings.capital_base);
      const tiersB = parseLevSizeTiers(settings.lev_size_tiers);
      for (const cand of rankedWatch) {
        if (openCount >= maxPos) break;
        if (shouldStageInWatchQueue({ timeframe: cand.timeframe, distanceAtr: cand.distanceAtr })) {
          continue;
        }
        const coinMax = await coinMaxLev(cand.symbol);
        const gateCheck = canQueueLimitOrder({
          safeLimitMode,
          maxPositions: settings.max_positions,
          htfMaxPositions: settings.htf_max_positions,
          maxLimitQueue,
          timeframe: cand.timeframe,
          coin: cand.coin,
          heldCoins: held,
          pendingCoins: pendingCoinsBetween,
          openCount,
          pendingCount: pendingCnt,
          htfOpenCount: htfOpen,
          htfPendingCount: htfPendingCnt,
          sideOn: isSideOn(sideGates, cand.indicator, cand.side, cand.timeframe, tfSideGates),
          side: cand.side,
          entry: cand.entry,
          sl: cand.sl,
          tp: cand.tp,
        });
        if (!gateCheck.ok) continue;
        if (live && (!liveBalReady || !liveBookReady || liveBlock)) continue;
        const sizingAvail = safeLimitMode ? Math.max(0, available - reservedMarginBetween) : available;
        if (sizingAvail <= 0) continue;
        const lev = Math.min(stackedUserLevCap(levCapB, openLevs, stackCntB, stackCapB, minLev), coinMax);
        const capPct = capitalPctForLeverage(coinMax, capPctDefB, tiersB);
        const sized = sizePosition({
          equity,
          capitalPct: capPct,
          entry: cand.entry,
          sl: cand.sl,
          leverage: lev,
          usedMargin,
          available: sizingAvail,
          capitalBase: capBaseB,
          minNotionalUsd: live ? 0 : PAPER_MIN_NOTIONAL_USD,
          feeBps: PAPER_MAKER_BPS,
        });
        if (!sized) continue;
        const ttlBars = resolveSmartLimitTtlBars(cand.timeframe, settings.limit_ttl_bars, cand.ftcWait);
        if (live && adapter) {
          const resState = await handleLiveLimitPlacement({
            cand,
            coin: cand.coin,
            lev,
            sized,
            ttlBars,
            onQueued: () => {
              pendingCoinsBetween.add(`${cand.coin}:${cand.side}`);
              pendingCnt += 1;
              if (isHtfTf(cand.timeframe)) htfPendingCnt += 1;
              reservedMarginBetween += sized.margin;
              pendingTelegram.push({
                symbol: cand.symbol,
                timeframe: cand.timeframe,
                indicator: cand.indicator,
                side: cand.side,
                entry: cand.entry,
                sl: cand.sl,
                tp: cand.tp,
                rr: cand.rr,
                reason: cand.reason,
                taken: false,
                queued: true,
                skip: "",
              });
            },
            onFilled: async () => {
              if (openCount >= maxPos) {
                const leftover = await listPendingLimitOrders().catch(() => [] as LimitOrderRow[]);
                for (const rem of leftover) await cancelPendingRow(rem, "max positions reached").catch(() => undefined);
              }
            },
          });
          if (resState === "filled" && openCount >= maxPos) break;
        } else if (cand.existingWatchId) {
          let paperLast = NaN;
          const lastTimeout = remainingTimeoutMs({ now: Date.now(), deadline, maxMs: 2500, minGuardMs: 250 });
          if (lastTimeout >= 300) {
            try {
              paperLast = await withTimeout(fetchVenueLastPrice(venue, cand.symbol), lastTimeout);
            } catch {
              paperLast = NaN;
            }
          }
          if (Number.isFinite(paperLast) && paperLast > 0) {
            const slBreachedNow = cand.side === "long" ? paperLast <= cand.sl : paperLast >= cand.sl;
            if (slBreachedNow) {
              await cancelLimitOrder(cand.existingWatchId, "sl engulfed");
              continue;
            }
          }
          const promoted = await promoteWatchLimitOrder(cand.existingWatchId, {
            entry: cand.entry,
            sl: cand.sl,
            tp: cand.tp,
            rr: cand.rr,
            atr: cand.atr,
            beAtR: cand.beAtR ?? null,
            beOffsetR: cand.beOffsetR ?? null,
            be2AtR: cand.be2AtR ?? null,
            be2OffsetR: cand.be2OffsetR ?? null,
            beCloseOnly: Boolean(cand.beCloseOnly),
            beOffsetPct: cand.beOffsetPct ?? null,
            beFeeMinLockR: cand.beFeeMinLockR ?? null,
            tp1: cand.tp1 ?? null,
            tp1Frac: cand.tp1Frac ?? null,
            maxHoldBars: cand.maxHoldBars ?? null,
            slCloseConfirm: Boolean(cand.slCloseConfirm),
            qty: sized.qty,
            leverage: lev,
            notionalUsd: sized.notional,
            riskUsd: sized.risk,
            marginUsd: sized.margin,
            maxWaitBars: ttlBars,
            reason: cand.reason,
            distanceAtr: cand.distanceAtr,
          });
          if (promoted) {
            pendingCoinsBetween.add(`${cand.coin}:${cand.side}`);
            pendingCnt += 1;
            if (isHtfTf(cand.timeframe)) htfPendingCnt += 1;
            reservedMarginBetween += sized.margin;
          }
        }
      }
    }
    if (live && adapter && (opened > 0 || pendingOrders.length > 0 || survivingWatch.length > 0)) {
      try {
        const finalPos = await withTimeout(adapter.fetchPositions(acc), 5000);
        const recon = await reconcileLiveVenuePositions({
          adapter,
          acc,
          venue,
          venueBook: finalPos,
          lastBars,
          equity,
        });
        opened += recon.adopted;
      } catch {
        /* next tick sweeps */
      }
    }
    if (pendingTelegram.length) {
      await notifySignalsTelegram(settings, venue, pendingTelegram).catch(() => undefined);
    }
    if (opened > 0 || closed > 0) {
      await snapshotEquity(equity, (await listOpenPositions()).length, settings.mode).catch(() => undefined);
    }
    await touchTick(opts.source);
    return {
      ok: true,
      skipped: true,
      reason: "waiting for next closed bar",
      scanned: 0,
      signals: 0,
      opened,
      closed,
      durationMs: Date.now() - t0,
      coins: 0,
      universe: universe.length,
      tfs,
      public: publicSettings(await getSettings()),
    };
  }

  const tradeable = universe;
  const batch = resolveBatch(opts?.batch ?? Number(settings.scan_batch), tradeable.length);
  const closed5m = latestClosedOpen(TF_MS["5m"], nowMs);
  const cursors = parseCursors(settings.scan_cursors);
  if (!settings.scan_cursors) {
    const legacy = Number(settings.scan_cursor) || 0;
    const epoch = Number(settings.scan_epoch_ms) || 0;
    cursors["5m"] = { c: legacy, e: epoch };
  }
  type TfWork = { tf: Timeframe; closedOpen: number; cur: number; slice: typeof tradeable; done: boolean[] };
  const tfWork: TfWork[] = tfs.map((tf) => {
    const closedOpen = latestClosedOpen(TF_MS[tf], nowMs);
    const saved = cursors[tf] ?? { c: 0, e: 0 };
    const cur = saved.e !== closedOpen && closedOpen > 0 ? 0 : saved.c;
    const slice: typeof tradeable = [];
    const n = Math.min(batch, tradeable.length);
    for (let k = 0; k < n; k++) slice.push(tradeable[(cur + k) % Math.max(1, tradeable.length)]!);
    return { tf, closedOpen, cur, slice, done: slice.map(() => false) };
  });
  const planned = new Map<string, Timeframe[]>();
  const slice: typeof tradeable = [];
  const tagged = tfWork.map((w) => w.slice.map((a) => ({ a, tf: w.tf })));
  for (const row of interleaveSlices(tagged)) {
    const list = planned.get(row.a.symbol);
    if (list) {
      if (!list.includes(row.tf)) list.push(row.tf);
    } else {
      planned.set(row.a.symbol, [row.tf]);
      slice.push(row.a);
    }
  }

  const foundArmed: FoundArmed[] = [];
  const seenArmed = new Set<string>();
  let scannedCoins = 0;
  let tried = 0;
  const finished = new Set<string>();

  if (canStartChartScan({ now: Date.now(), deadline, hasDueTfs: tfs.length > 0 })) {
  await mapPool(slice, SCAN_CONCURRENCY, async (asset) => {
    if (!canLaunchScanWorker({ tried, now: Date.now(), deadline })) return;
    if (venue === "aster" && (asterCooldownRemainingMs() > 0 || (tried >= 1 && isAsterWeightNearLimit()))) return;
    tried += 1;
    try {
    const tfsHere = planned.get(asset.symbol) ?? tfs;
    const activeNamesByTf = new Map<Timeframe, IndicatorName[]>();
    const need = new Set<KlineTf>();
    let needDeep5m = false;
    for (const tf of tfsHere) {
      const activeNames = scanNames(tf, engineGates).filter((name) =>
        isEngineCapAllowed(engineCaps, name, asset.market_cap_usd, universeHasKnownCaps),
      );
      activeNamesByTf.set(tf, activeNames);
      if (!activeNames.length) continue;
      need.add(tf);
      need.add(HTF_OF[tf]);
      need.add(HTF2_OF[tf]);
      if (tf === "5m") {
        if (
          activeNames.some(
            (name) =>
              name === "fractal limit 1.15R" ||
              name === "ketex 1" ||
              name === "ketex 2" ||
              name === "عن ورژن 6" ||
              name === "عن ورژن 7",
          )
        ) {
          needDeep5m = true;
        }
        if (activeNames.includes("ketex 1") || activeNames.includes("ketex 2")) {
          need.add("1d");
        }
      }
      if (
        tf === "15m" &&
        (activeNames.includes("ketex 1") || activeNames.includes("ketex 2"))
      ) {
        need.add("1d");
      }
      if (tf === "4h") need.add("1w");
    }
    if (need.size === 0) {
      finished.add(asset.symbol);
      for (const work of tfWork) {
        const idx = work.slice.findIndex((a) => a.symbol === asset.symbol);
        if (idx >= 0 && tfsHere.includes(work.tf)) work.done[idx] = true;
      }
      return;
    }
    const loaded = new Map<KlineTf, Awaited<ReturnType<typeof fetchKlinesCached>>>();
    await mapPool([...need], 3, async (tf) => {
      if (venue === "aster" && asterCooldownRemainingMs() > 0) {
        loaded.set(tf, []);
        return;
      }
      const limit =
        tf === "1d" || tf === "1w"
          ? HTF_SCAN_BARS
          : tf === "5m" && needDeep5m
            ? RESAMPLE_5M_BARS
            : SCAN_BARS;
      for (let attempt = 0; attempt < 2; attempt++) {
        const nowReq = Date.now();
        if (attempt > 0 && nowReq > deadline - 900) break;
        const tTimeout = remainingTimeoutMs({ now: nowReq, deadline, maxMs: 3000, minGuardMs: 200 });
        if (tTimeout < 350) break;
        try {
          const bars = await withTimeout(fetchKlinesCached(asset.symbol, tf, limit, venue), tTimeout);
          if (bars.length) {
            loaded.set(tf, bars);
            return;
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : "";
          if (msg.includes("418")) break;
          if (msg.includes("429") && deadline - Date.now() < 2000) break;
          /* retry once if within budget — empty is not cached */
        }
      }
      loaded.set(tf, []);
    });
    const closedByTf = new Map<KlineTf, Bar[]>();
    for (const [ktf, raw] of loaded.entries()) {
      closedByTf.set(ktf, onlyClosedBars(raw, ktf));
    }
    const htfMapAsset = buildHtfMapFromGetter(asset.symbol, (_s, ktf) => closedByTf.get(ktf) ?? [], nowMs);
    let any = false;
    const scannedTf = new Set<Timeframe>();
    for (const tf of tfsHere) {
      const names = activeNamesByTf.get(tf) ?? [];
      if (!names.length) {
        scannedTf.add(tf);
        continue;
      }
      const raw = loaded.get(tf) ?? [];
      const closedBars = closedByTf.get(tf) ?? [];
      if (closedBars.length < MIN_BARS) {
        if (raw.length) scannedTf.add(tf);
        continue;
      }
      scannedTf.add(tf);
      const htfTf = HTF_OF[tf];
      const htf2Tf = HTF2_OF[tf];
      const htfClosed = closedByTf.get(htfTf) ?? [];
      const htf2Closed = closedByTf.get(htf2Tf) ?? [];
      scanned += 1;
      any = true;
      const tfProfiles: Partial<Record<IndicatorName, EngineProfile>> = {};
      for (const name of names) {
        const p = getEngineProfile(engineProfiles, name, tf);
        if (p) tfProfiles[name] = p;
      }
      const htfOpt = htfClosed.length > 20 ? htfClosed : undefined;
      const htf2Opt = htf2Closed.length > 10 ? htf2Closed : undefined;
      const armedList = scanArmedClosed(closedBars, tf, htfOpt, htf2Opt, names, htfMapAsset, {
        profiles: tfProfiles,
      });
      const lastClosedBar = closedBars[closedBars.length - 1]!;
      const lastClosedBarTime = lastClosedBar.time;
      for (const a of armedList) {
        const key = `${asset.symbol}|${tf}|${a.indicator}|${a.side}|${a.armedBarTime}`;
        if (seenArmed.has(key)) continue;
        seenArmed.add(key);
        const distanceAtr = approachDistanceAtr({
          entry: a.entry,
          currentPrice: lastClosedBar.close,
          atr: a.atr,
        });
        foundArmed.push({
          ...a,
          symbol: asset.symbol,
          timeframe: tf,
          lastClosedBarTime,
          distanceAtr,
        });
      }
    }
    if (any) scannedCoins += 1;
    finished.add(asset.symbol);
    for (const work of tfWork) {
      const idx = work.slice.findIndex((a) => a.symbol === asset.symbol);
      if (idx >= 0 && scannedTf.has(work.tf)) work.done[idx] = true;
    }
    } catch {
      /* timeout/kline throw: leave done=false so the next ping retries this coin */
    }
  });
  }
  const scanIncomplete = Boolean(slice.length) && finished.size < slice.length;
  if (tradeable.length && slice.length) {
    const nextCursors: Record<string, TfCursor> = { ...cursors };
    const done: { "5m"?: number; "15m"?: number; "1h"?: number; "4h"?: number } = {};
    let next = Number(settings.scan_cursor) || 0;
    for (const work of tfWork) {
      const prefix = prefixCompleted(work.done);
      const stepped = nextTfCursor({
        cur: work.cur,
        epoch: work.closedOpen,
        closedOpen: work.closedOpen,
        universeLen: tradeable.length,
        prefixDone: prefix,
      });
      nextCursors[work.tf] = stepped.cursor;
      if (work.tf === "5m") next = stepped.cursor.c;
      if (stepped.wrapped) done[work.tf] = work.closedOpen;
    }
    try {
      await markScanProgress({
        cursor: next,
        epochMs: closed5m,
        cursors: nextCursors,
        done: Object.keys(done).length ? done : undefined,
      });
    } catch {
      await setScanCursor(next);
    }
  }

  const allLimitSetups = [...foundArmed, ...survivingWatch];
  signals = foundArmed.length;
  const remainingSlots = Math.max(0, maxPos - openCount);
  const used = 0;
  const capitalPctDefault = Number(settings.capital_pct) || DEFAULT_CAPITAL_PCT;
  const capitalBase = parseCapitalBase(settings.capital_base);
  const levSizeTiers = parseLevSizeTiers(settings.lev_size_tiers);
  const rawStackCount = Number(settings.stack_lev_count);
  const stackCount = Number.isFinite(rawStackCount) ? Math.max(0, Math.round(rawStackCount)) : 2;
  const stackCap = Math.min(200, Math.max(1, Math.round(Number(settings.stack_lev_cap) || 75)));

  if (allLimitSetups.length) {
    const activeAfterRecon = await listPendingLimitOrders();
    const filteredSetups = allLimitSetups.filter((armed) => {
      if (armed.existingWatchId) return true;
      const ttlBars = resolveSmartLimitTtlBars(armed.timeframe, settings.limit_ttl_bars, armed.ftcWait);
      const barsSinceArm = Math.max(0, Math.round((armed.lastClosedBarTime - armed.armedBarTime) / TF_MS[armed.timeframe]));
      if (barsSinceArm >= ttlBars) return false;
      return true;
    });

    const rankedCandidates = rankQueueCandidates(
      filteredSetups.map((c) => ({
        ...c,
        coin: fillCoin(c.symbol),
      })),
    );

    const pendingCoins = new Set<string>(activeAfterRecon.map((o) => `${fillCoin(o.symbol)}:${o.side}`));
    let pendingCount = activeAfterRecon.length;
    let htfPendingCount = countHtfOpen(activeAfterRecon.map((o) => o.timeframe));
    let reservedPendingMargin = activeAfterRecon.reduce((accM, o) => accM + Math.max(0, Number(o.margin_usd) || 0), 0);
    const activeView: ActivePendingOrderView[] = activeAfterRecon.map((o) => ({
      id: o.id,
      symbol: o.symbol,
      coin: fillCoin(o.symbol),
      timeframe: ((o.timeframe as Timeframe) in TF_MS ? (o.timeframe as Timeframe) : "5m"),
      distanceAtr: pendingDistMap.get(o.id) ?? (Number.isFinite(Number(o.distance_atr)) ? Number(o.distance_atr) : 1),
    }));

    async function stageInBotWatch(
      armed: (typeof rankedCandidates)[number],
      lev: number,
      sizedPreview: { qty: number; notional: number; risk: number; margin: number } | null,
    ) {
      const watchTtl = resolveSmartLimitTtlBars(armed.timeframe, settings.limit_ttl_bars, armed.ftcWait);
      const previewEquity = equity > 0 ? equity : Number(settings.equity_usd) || 10000;
      const previewMargin = sizedPreview?.margin ?? previewEquity * (capitalPctDefault / 100);
      const previewNotional = sizedPreview?.notional ?? previewMargin * lev;
      const previewQty = sizedPreview?.qty ?? (armed.entry > 0 ? previewNotional / armed.entry : 0);
      const previewRisk = sizedPreview?.risk ?? previewQty * Math.abs(armed.entry - armed.sl);
      await upsertWatchLimitOrder({
        mode: live ? "live" : "paper",
        venue: live ? venue : "paper",
        symbol: armed.symbol,
        timeframe: armed.timeframe,
        indicator: armed.indicator,
        side: armed.side,
        entry: armed.entry,
        sl: armed.sl,
        tp: armed.tp,
        rr: armed.rr,
        atr: armed.atr,
        beAtR: armed.beAtR ?? null,
        beOffsetR: armed.beOffsetR ?? null,
        be2AtR: armed.be2AtR ?? null,
        be2OffsetR: armed.be2OffsetR ?? null,
        beCloseOnly: Boolean(armed.beCloseOnly),
        beOffsetPct: armed.beOffsetPct ?? null,
        beFeeMinLockR: armed.beFeeMinLockR ?? null,
        tp1: armed.tp1 ?? null,
        tp1Frac: armed.tp1Frac ?? null,
        maxHoldBars: armed.maxHoldBars ?? null,
        cancelOnTp: Boolean(armed.cancelOnTp),
        frontRunR: armed.frontRunR ?? null,
        slCloseConfirm: Boolean(armed.slCloseConfirm),
        openGapGuard: Boolean(armed.openGapGuard),
        replaceEveryBar: Boolean(armed.replaceEveryBar),
        qty: previewQty,
        leverage: lev,
        notionalUsd: previewNotional,
        riskUsd: previewRisk,
        marginUsd: previewMargin,
        armedBarTime: armed.armedBarTime,
        ftcWait: armed.ftcWait,
        maxWaitBars: watchTtl,
        reason: armed.reason,
        distanceAtr: armed.distanceAtr,
      }).catch(() => undefined);
    }

    for (const armed of rankedCandidates) {
      const coin = armed.coin;
      if (!isSideOn(sideGates, armed.indicator, armed.side, armed.timeframe, tfSideGates)) continue;
      if (!isEngineCapAllowed(engineCaps, armed.indicator, assetCapForSymbol(armed.symbol), universeHasKnownCaps)) continue;
      if (!isValidLimitGeometry(armed.side, armed.entry, armed.sl, armed.tp)) continue;
      if (held.has(coin) || pendingCoins.has(`${coin}:${armed.side}`)) continue;
      if (filledBars.has(barFillKey(armed.symbol, armed.timeframe, armed.armedBarTime))) continue;
      if (
        await alreadyFilled({
          symbol: armed.symbol,
          timeframe: armed.timeframe,
          indicator: armed.indicator,
          side: armed.side,
          entry: armed.entry,
          barTime: armed.armedBarTime,
        })
      ) {
        continue;
      }

      const coinMax = await coinMaxLev(armed.symbol);
      const lev = Math.min(stackedUserLevCap(userLevCap, openLevs, stackCount, stackCap, minLev), coinMax);
      const capitalPct = capitalPctForLeverage(coinMax, capitalPctDefault, levSizeTiers);

      const mustStageWatch =
        shouldStageInWatchQueue({ timeframe: armed.timeframe, distanceAtr: armed.distanceAtr }) ||
        openCount >= maxPos ||
        (isHtfTf(armed.timeframe) && htfMax > 0 && htfOpen >= htfMax) ||
        Boolean(liveBlock) ||
        (live && (!liveBalReady || !liveBookReady));

      if (mustStageWatch) {
        const previewSized = sizePosition({
          equity: equity > 0 ? equity : Number(settings.equity_usd) || 10000,
          capitalPct,
          entry: armed.entry,
          sl: armed.sl,
          leverage: lev,
          usedMargin: 0,
          available: equity > 0 ? equity : Number(settings.equity_usd) || 10000,
          capitalBase,
          minNotionalUsd: live ? 0 : PAPER_MIN_NOTIONAL_USD,
          feeBps: PAPER_MAKER_BPS,
        });
        await stageInBotWatch(armed, lev, previewSized);
        continue;
      }

      if (live && adapter && liveBalReady) {
        try {
          const w = await withTimeout(readVenueWallet(adapter, acc), 5000);
          if (w) {
            equity = w.equity;
            available = Math.min(available, w.available);
          }
        } catch {
          /* keep last free cash */
        }
      }

      let gateCheck = canQueueLimitOrder({
        safeLimitMode,
        maxPositions: settings.max_positions,
        htfMaxPositions: settings.htf_max_positions,
        maxLimitQueue,
        timeframe: armed.timeframe,
        coin,
        heldCoins: held,
        pendingCoins,
        openCount,
        pendingCount,
        htfOpenCount: htfOpen,
        htfPendingCount,
        sideOn: true,
        side: armed.side,
        entry: armed.entry,
        sl: armed.sl,
        tp: armed.tp,
      });

      if (!gateCheck.ok) {
        const swappable =
          gateCheck.reason === "safe limit cap reached" ||
          gateCheck.reason === "queue cap reached" ||
          gateCheck.reason === "safe htf cap reached";
        if (swappable) {
          const victim = pickSwapVictim({
            incoming: armed,
            activePending: activeView,
            htfMaxPositions: settings.htf_max_positions,
            htfOpenCount: htfOpen,
            htfPendingCount,
          });
          if (victim) {
            const victimRow = activeAfterRecon.find((r) => r.id === victim.id);
            if (victimRow && (await demotePendingRowToWatch(victimRow, victim.distanceAtr))) {
              const vIdx = activeView.findIndex((x) => x.id === victim.id);
              if (vIdx >= 0) activeView.splice(vIdx, 1);
              pendingCoins.delete(`${victim.coin}:${victimRow.side}`);
              pendingCount = Math.max(0, pendingCount - 1);
              if (isHtfTf(victim.timeframe)) htfPendingCount = Math.max(0, htfPendingCount - 1);
              reservedPendingMargin = Math.max(0, reservedPendingMargin - Math.max(0, Number(victimRow.margin_usd) || 0));
              gateCheck = canQueueLimitOrder({
                safeLimitMode,
                maxPositions: settings.max_positions,
                htfMaxPositions: settings.htf_max_positions,
                maxLimitQueue,
                timeframe: armed.timeframe,
                coin,
                heldCoins: held,
                pendingCoins,
                openCount,
                pendingCount,
                htfOpenCount: htfOpen,
                htfPendingCount,
                sideOn: true,
                side: armed.side,
                entry: armed.entry,
                sl: armed.sl,
                tp: armed.tp,
              });
            }
          }
        }
      }

      const sizingAvail = safeLimitMode ? Math.max(0, available - reservedPendingMargin) : available;
      const sized =
        gateCheck.ok && sizingAvail > 0
          ? sizePosition({
              equity,
              capitalPct,
              entry: armed.entry,
              sl: armed.sl,
              leverage: lev,
              usedMargin,
              available: sizingAvail,
              capitalBase,
              minNotionalUsd: live ? 0 : PAPER_MIN_NOTIONAL_USD,
              feeBps: PAPER_MAKER_BPS,
            })
          : null;

      if (!gateCheck.ok || !sized) {
        const previewSized = sizePosition({
          equity: equity > 0 ? equity : Number(settings.equity_usd) || 10000,
          capitalPct,
          entry: armed.entry,
          sl: armed.sl,
          leverage: lev,
          usedMargin: 0,
          available: equity > 0 ? equity : Number(settings.equity_usd) || 10000,
          capitalBase,
          minNotionalUsd: live ? 0 : PAPER_MIN_NOTIONAL_USD,
          feeBps: PAPER_MAKER_BPS,
        });
        await stageInBotWatch(armed, lev, previewSized);
        continue;
      }

      const ttlBars = resolveSmartLimitTtlBars(armed.timeframe, settings.limit_ttl_bars, armed.ftcWait);

      if (live && adapter) {
        if (openCount >= maxPos) break;
        const resState = await handleLiveLimitPlacement({
          cand: armed,
          coin,
          lev,
          sized,
          ttlBars,
          onQueued: (placedId) => {
            pendingCoins.add(`${coin}:${armed.side}`);
            pendingCount += 1;
            if (isHtfTf(armed.timeframe)) htfPendingCount += 1;
            reservedPendingMargin += sized.margin;
            activeView.push({
              id: placedId,
              symbol: armed.symbol,
              coin,
              timeframe: armed.timeframe,
              distanceAtr: armed.distanceAtr,
            });
            pendingTelegram.push({
              symbol: armed.symbol,
              timeframe: armed.timeframe,
              indicator: armed.indicator,
              side: armed.side,
              entry: armed.entry,
              sl: armed.sl,
              tp: armed.tp,
              rr: armed.rr,
              reason: armed.reason,
              taken: false,
              queued: true,
              skip: "",
            });
          },
          onFilled: async () => {
            if (openCount >= maxPos) {
              const leftover = await listPendingLimitOrders().catch(() => [] as LimitOrderRow[]);
              for (const rem of leftover) await cancelPendingRow(rem, "max positions reached").catch(() => undefined);
            }
          },
        });
        if (resState === "filled" && openCount >= maxPos) break;
        continue;
      }

      let paperLast = NaN;
      const lastTimeout = remainingTimeoutMs({ now: Date.now(), deadline, maxMs: 2500, minGuardMs: 250 });
      if (lastTimeout >= 300) {
        try {
          paperLast = await withTimeout(fetchVenueLastPrice(venue, armed.symbol), lastTimeout);
        } catch {
          paperLast = NaN;
        }
      }
      if (Number.isFinite(paperLast) && paperLast > 0) {
        const slBreachedNow = armed.side === "long" ? paperLast <= armed.sl : paperLast >= armed.sl;
        if (slBreachedNow) {
          if (armed.existingWatchId) await cancelLimitOrder(armed.existingWatchId, "sl engulfed").catch(() => undefined);
          continue;
        }
      }

      let paperPlacedId = 0;
      let paperCreatedOrPromoted = false;
      if (armed.existingWatchId) {
        paperCreatedOrPromoted = await promoteWatchLimitOrder(armed.existingWatchId, {
          entry: armed.entry,
          sl: armed.sl,
          tp: armed.tp,
          rr: armed.rr,
          atr: armed.atr,
          beAtR: armed.beAtR ?? null,
          beOffsetR: armed.beOffsetR ?? null,
          be2AtR: armed.be2AtR ?? null,
          be2OffsetR: armed.be2OffsetR ?? null,
          beCloseOnly: Boolean(armed.beCloseOnly),
          beOffsetPct: armed.beOffsetPct ?? null,
          beFeeMinLockR: armed.beFeeMinLockR ?? null,
          tp1: armed.tp1 ?? null,
          tp1Frac: armed.tp1Frac ?? null,
          maxHoldBars: armed.maxHoldBars ?? null,
          slCloseConfirm: Boolean(armed.slCloseConfirm),
          qty: sized.qty,
          leverage: lev,
          notionalUsd: sized.notional,
          riskUsd: sized.risk,
          marginUsd: sized.margin,
          maxWaitBars: ttlBars,
          reason: armed.reason,
          distanceAtr: armed.distanceAtr,
        });
        paperPlacedId = armed.existingWatchId;
      } else {
        const saved = await insertLimitOrder({
          mode: "paper",
          venue: "paper",
          symbol: armed.symbol,
          timeframe: armed.timeframe,
          indicator: armed.indicator,
          side: armed.side,
          entry: armed.entry,
          sl: armed.sl,
          tp: armed.tp,
          rr: armed.rr,
          atr: armed.atr,
          beAtR: armed.beAtR ?? null,
          beOffsetR: armed.beOffsetR ?? null,
          be2AtR: armed.be2AtR ?? null,
          be2OffsetR: armed.be2OffsetR ?? null,
          beCloseOnly: Boolean(armed.beCloseOnly),
          beOffsetPct: armed.beOffsetPct ?? null,
          beFeeMinLockR: armed.beFeeMinLockR ?? null,
          tp1: armed.tp1 ?? null,
          tp1Frac: armed.tp1Frac ?? null,
          maxHoldBars: armed.maxHoldBars ?? null,
          cancelOnTp: Boolean(armed.cancelOnTp),
          frontRunR: armed.frontRunR ?? null,
          slCloseConfirm: Boolean(armed.slCloseConfirm),
          openGapGuard: Boolean(armed.openGapGuard),
          replaceEveryBar: Boolean(armed.replaceEveryBar),
          qty: sized.qty,
          leverage: lev,
          notionalUsd: sized.notional,
          riskUsd: sized.risk,
          marginUsd: sized.margin,
          armedBarTime: armed.armedBarTime,
          ftcWait: armed.ftcWait,
          maxWaitBars: ttlBars,
          reason: armed.reason,
          distanceAtr: armed.distanceAtr,
        });
        paperCreatedOrPromoted = saved.created;
        paperPlacedId = saved.id;
      }
      if (paperCreatedOrPromoted) {
        pendingCoins.add(`${coin}:${armed.side}`);
        pendingCount += 1;
        if (isHtfTf(armed.timeframe)) htfPendingCount += 1;
        reservedPendingMargin += sized.margin;
        activeView.push({
          id: paperPlacedId,
          symbol: armed.symbol,
          coin,
          timeframe: armed.timeframe,
          distanceAtr: armed.distanceAtr,
        });
        pendingTelegram.push({
          symbol: armed.symbol,
          timeframe: armed.timeframe,
          indicator: armed.indicator,
          side: armed.side,
          entry: armed.entry,
          sl: armed.sl,
          tp: armed.tp,
          rr: armed.rr,
          reason: armed.reason,
          taken: false,
          queued: true,
          skip: "",
        });
      }
    }
    await trimWatchQueueExcess(MAX_WATCH_QUEUE_SIZE).catch(() => undefined);
  }
  void remainingSlots;
  void used;

  if (live && adapter && (opened > 0 || liveOrderPlacedThisTick)) {
    try {
      const finalBook = await withTimeout(adapter.fetchPositions(acc), 4000);
      const recon = await reconcileLiveVenuePositions({
        adapter,
        acc,
        venue,
        venueBook: finalBook,
        lastBars,
        equity,
      });
      opened += recon.adopted;
    } catch {
      /* next tick sweeps */
    }
  }

  if (pendingTelegram.length) {
    try {
      await notifySignalsTelegram(settings, venue, pendingTelegram);
    } catch {
      /* a telegram outage must not change the tick */
    }
  }

  const freshSettings = await getSettings();
  if (live && adapter && liveBalReady && (opened > 0 || closed > 0)) {
    try {
      const w = await withTimeout(readVenueWallet(adapter, acc), 4000);
      if (w) {
        await setEquity(w.equity);
        freshSettings.equity_usd = w.equity;
      }
    } catch {
      /* snapshot whatever is stored */
    }
  }
  await snapshotEquity(Number(freshSettings.equity_usd), (await listOpenPositions()).length, freshSettings.mode);
  const ms = Date.now() - t0;
  const heads = slice.slice(0, 8).map((s) => s.base).join(",");
  const note = `${scannedCoins}/${tradeable.length} ${venue} perps · chart ${chartHostLabel(venue)} · ${tfs.join("/")}${scanIncomplete ? " · sweep continues next minute" : " · fresh close"} · ${heads}${slice.length > 8 ? "…" : ""}${liveBlock ? ` · ${liveBlock}` : ""}`;
  await logScan(scanned, signals, opened, closed, ms, note, opts.source);

  return {
    ok: true,
    skipped: false,
    scanned,
    signals,
    opened,
    closed,
    durationMs: ms,
    coins: scannedCoins,
    universe: universe.length,
    tfs,
    batch: slice.map((s) => s.symbol),
    public: publicSettings(await getSettings()),
  };
}

export async function markToMarket(symbol: string, venue: VenueId = "paper") {
  return fetchVenueLastPrice(venue, symbol);
}

export async function manualClosePosition(id: number) {
  const pos = await getPositionById(id);
  if (!pos || pos.status !== "open") {
    return { ok: true as const, closed: false as const };
  }
  const settings = await getSettings();
  const side: "long" | "short" = pos.side === "short" ? "short" : "long";
  const openedMs = toEpochMs(pos.opened_at);
  const holdMs = openedMs > 0 ? Math.max(0, Date.now() - openedMs) : 0;
  const posVenue = bookVenue(pos.venue || settings.venue);

  if (pos.mode === "live") {
    if (posVenue === "paper" || !hasLiveKeys(settings, posVenue)) {
      throw new Error("Live keys are missing for this position's venue.");
    }
    const adapter = getAdapter(posVenue);
    if (!adapter) {
      throw new Error("Live venue adapter is unavailable.");
    }
    const acc = accountFrom(settings, posVenue);
    const vs = venueSymbol(posVenue, pos.symbol);
    let fallbackPx = Number(pos.entry);
    try {
      const px = await withTimeout(fetchVenueLastPrice(posVenue, pos.symbol), 4000);
      if (Number.isFinite(px) && px > 0) fallbackPx = px;
    } catch {
      /* keep entry fallback if price fetch fails; live trades resolve actual fill */
    }
    const res = await withTimeout(adapter.closePosition(acc, vs), 8000);
    if (!res.ok && res.message !== "flat") {
      throw new Error(res.message || "Live close failed on venue.");
    }
    const resolved = await resolveLiveExit(adapter, acc, posVenue, pos, fallbackPx);
    await closePosition(pos.id, resolved.exit, "manual", resolved.pnl, resolved.pnlR, {
      holdMs,
      beMoved: Boolean(pos.be_moved),
      feesUsd: resolved.fees,
    });
    let finalEquity = Number(settings.equity_usd);
    try {
      const w = await withTimeout(readVenueWallet(adapter, acc), 4000);
      if (w) {
        finalEquity = w.equity;
        await setEquity(w.equity);
      }
    } catch {
      /* keep stored equity if wallet read fails */
    }
    const openNow = await listOpenPositions();
    await snapshotEquity(finalEquity, openNow.length, settings.mode).catch(() => undefined);
    return {
      ok: true as const,
      closed: true as const,
      exit: resolved.exit,
      pnl: resolved.pnl,
      pnlR: resolved.pnlR,
    };
  }

  let markPx = Number(pos.entry);
  const chartVenue = posVenue;
  try {
    const px = await withTimeout(fetchVenueLastPrice(chartVenue, pos.symbol), 4000);
    if (Number.isFinite(px) && px > 0) markPx = px;
  } catch {
    try {
      const bars = await withTimeout(fetchKlinesCached(pos.symbol, "5m", 6, chartVenue), 3000);
      const closed = onlyClosedBars(bars, "5m");
      const last = closed.length ? closed[closed.length - 1] : bars[bars.length - 1];
      if (last && Number.isFinite(last.close) && last.close > 0) markPx = last.close;
    } catch {
      /* keep entry fallback */
    }
  }
  const slipBps = paperSlippageBps({
    entry: markPx,
    atr: pos.atr_at_entry ?? undefined,
    kind: "sl_exit",
  });
  const exit = applyPaperSlippage(markPx, side, "close", slipBps);
  const settled = netClosePnl({
    side,
    entry: Number(pos.entry),
    exit,
    qty: Number(pos.qty),
    riskUsd: Number(pos.risk_usd),
    openFee: Number(pos.fees_usd),
    closeFeeBps: PAPER_TAKER_BPS,
    fundingUsd: estimatePaperFundingUsd(Number(pos.notional_usd), holdMs),
  });
  const priorTp1Pnl = pos.tp1_hit ? Number(pos.realized_tp1_pnl || 0) : 0;
  const priorTp1Fees = pos.tp1_hit ? Number(pos.realized_tp1_fees || 0) : 0;
  const totalPnl = settled.pnl + priorTp1Pnl;
  const totalFees = settled.fees + priorTp1Fees;
  const pnlR = netPnlR(totalPnl, Number(pos.risk_usd), settled.pnlR);
  await closePosition(pos.id, exit, "manual", totalPnl, pnlR, {
    holdMs,
    beMoved: Boolean(pos.be_moved),
    feesUsd: totalFees,
  });
  await bumpEquity(settled.pnl);
  const fresh = await getSettings();
  const openNow = await listOpenPositions();
  await snapshotEquity(Number(fresh.equity_usd), openNow.length, fresh.mode).catch(() => undefined);
  return {
    ok: true as const,
    closed: true as const,
    exit,
    pnl: totalPnl,
    pnlR,
  };
}
