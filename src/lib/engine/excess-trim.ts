import { clampMaxPositions } from "./fill-gates.ts";
import { applyPaperSlippage, estimatePaperFundingUsd, netClosePnl, paperSlippageBps, PAPER_TAKER_BPS } from "./paper.ts";
import type { Side } from "./types.ts";

export type TrimmablePosition = {
  id: number;
  symbol: string;
  side: string;
  entry: number | string;
  qty: number | string;
  risk_usd: number | string;
  fees_usd?: number | string | null;
  notional_usd?: number | string | null;
  atr_at_entry?: number | null;
  opened_at: string | Date | number;
};

export type ExcessCandidate<T extends TrimmablePosition> = {
  position: T;
  markPrice: number;
  estimatedPnlUsd: number;
};

export type SelectExcessOptions = {
  closeFeeBps?: number;
  spreadBufferBps?: number;
  minNetProfitUsd?: number;
  nowMs?: number;
  includeFunding?: boolean;
  liveUplById?: Record<number, number>;
};

function openedAtMs(openedAt: string | Date | number): number {
  if (openedAt instanceof Date) {
    const ms = openedAt.getTime();
    return Number.isFinite(ms) ? ms : 0;
  }
  if (typeof openedAt === "number") {
    return Number.isFinite(openedAt) ? openedAt : 0;
  }
  const ms = Date.parse(openedAt);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Selects excess open positions beyond `maxPositions` to close.
 * 1. Protects the oldest `maxPositions` core positions — never closes established trades in loss.
 * 2. Considers ONLY newly opened excess positions beyond the cap (newest-first).
 * 3. Strictly caps closes at `positions.length - cap` (never closes more than excess count).
 * 4. Requires a valid live/mark price (never falls back to entry or stale bars).
 * 5. Closes an excess trade ONLY when its net PnL covers entry fee, close taker fee,
 *    spread/slippage buffer, funding, plus a small positive net profit.
 */
export function selectExcessToClose<T extends TrimmablePosition>(
  positions: T[],
  maxPositions: unknown,
  markPrices: Record<string, number>,
  opts?: SelectExcessOptions,
): ExcessCandidate<T>[] {
  const cap = clampMaxPositions(maxPositions);
  const excessCount = positions.length - cap;
  if (excessCount <= 0) return [];

  const byAgeAsc = [...positions].sort((a, b) => {
    const diff = openedAtMs(a.opened_at) - openedAtMs(b.opened_at);
    if (diff !== 0) return diff;
    return a.id - b.id;
  });

  // Protect the oldest `cap` core positions; inspect only the newly opened excess tail (newest-first).
  const excessTailNewestFirst = byAgeAsc.slice(cap).reverse();
  const closeFeeBps = opts?.closeFeeBps ?? PAPER_TAKER_BPS;
  const nowMs = opts?.nowMs ?? Date.now();
  const winners: ExcessCandidate<T>[] = [];

  for (const p of excessTailNewestFirst) {
    const entry = Number(p.entry) || 0;
    const qty = Number(p.qty) || 0;
    const rawMark = markPrices[p.symbol];
    if (!(entry > 0) || !(qty > 0)) continue;
    if (!Number.isFinite(rawMark) || rawMark <= 0) continue;

    const side: Side = p.side === "short" ? "short" : "long";
    const openFee = Number(p.fees_usd) || 0;
    const riskUsd = Number(p.risk_usd) || 0;
    const notional = Number(p.notional_usd) || entry * qty;
    const openedMs = openedAtMs(p.opened_at);
    const holdMs = openedMs > 0 ? Math.max(0, nowMs - openedMs) : 0;
    const fundingUsd = opts?.includeFunding ? estimatePaperFundingUsd(notional, holdMs) : 0;

    const spreadBps =
      opts?.spreadBufferBps ??
      Math.max(
        12,
        paperSlippageBps({
          entry: rawMark,
          atr: p.atr_at_entry ?? undefined,
          kind: "sl_exit",
        }),
      );
    const effectiveClosePx = applyPaperSlippage(rawMark, side, "close", spreadBps);

    const rawSettled = netClosePnl({
      side,
      entry,
      exit: rawMark,
      qty,
      riskUsd,
      openFee,
      closeFeeBps,
      fundingUsd,
    });
    const netAfterSpread = netClosePnl({
      side,
      entry,
      exit: effectiveClosePx,
      qty,
      riskUsd,
      openFee,
      closeFeeBps,
      fundingUsd,
    });

    const minNetProfitUsd = opts?.minNetProfitUsd ?? Math.max(0.1, notional * 0.0005);
    const liveUpl = opts?.liveUplById?.[p.id];
    if (liveUpl != null && Number.isFinite(liveUpl)) {
      const estCloseFee = (Math.abs(rawMark * qty) * closeFeeBps) / 10_000;
      const estSpreadCost = (Math.abs(rawMark * qty) * spreadBps) / 10_000;
      const liveNetAfterCosts = liveUpl - Math.abs(openFee) - estCloseFee - estSpreadCost - fundingUsd;
      if (liveNetAfterCosts < minNetProfitUsd) continue;
    }

    if (rawSettled.pnl > 0 && netAfterSpread.pnl >= minNetProfitUsd) {
      winners.push({
        position: p,
        markPrice: rawMark,
        estimatedPnlUsd: netAfterSpread.pnl,
      });
    }
    if (winners.length >= excessCount) break;
  }

  return winners;
}
