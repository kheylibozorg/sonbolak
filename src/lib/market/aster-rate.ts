const DEFAULT_WEIGHT_LIMIT_1M = 2_400;
const WEIGHT_GUARD_FRACTION = 0.78;

let usedWeight1m = 0;
let usedWeightAt = 0;
let weightLimit1m = DEFAULT_WEIGHT_LIMIT_1M;
let cooldownUntil = 0;

export function setAsterWeightLimit(limit: number) {
  if (Number.isFinite(limit) && limit >= 300) {
    weightLimit1m = Math.round(limit);
  }
}

export function asterCooldownRemainingMs(now = Date.now()): number {
  return cooldownUntil > now ? cooldownUntil - now : 0;
}

export function clearAsterCooldown() {
  cooldownUntil = 0;
  usedWeight1m = 0;
  usedWeightAt = 0;
}

export function parseRetryAfterMs(headerVal: string | null | undefined, fallbackMs: number): number {
  if (!headerVal) return fallbackMs;
  const secs = Number(headerVal.trim());
  if (Number.isFinite(secs) && secs > 0) {
    return Math.min(10 * 60_000, Math.round(secs * 1000));
  }
  const dateMs = Date.parse(headerVal);
  if (Number.isFinite(dateMs)) {
    return Math.min(10 * 60_000, Math.max(1_000, dateMs - Date.now()));
  }
  return fallbackMs;
}

export function recordAsterResponseHeaders(
  headers: { get(name: string): string | null },
  status: number,
  now = Date.now(),
) {
  const usedRaw = headers.get("x-mbx-used-weight-1m") ?? headers.get("x-mbx-used-weight");
  if (usedRaw !== null) {
    const used = Number(usedRaw);
    if (Number.isFinite(used) && used >= 0) {
      usedWeight1m = used;
      usedWeightAt = now;
    }
  }
  if (status === 418 || status === 429) {
    const fallbackMs = status === 418 ? 120_000 : 10_000;
    const waitMs = parseRetryAfterMs(headers.get("retry-after"), fallbackMs);
    cooldownUntil = Math.max(cooldownUntil, now + waitMs);
  }
}

export function isAsterWeightNearLimit(now = Date.now()): boolean {
  if (asterCooldownRemainingMs(now) > 0) return true;
  if (usedWeightAt <= 0) return false;
  const sameMinute =
    now - usedWeightAt < 60_000 && Math.floor(now / 60_000) === Math.floor(usedWeightAt / 60_000);
  if (!sameMinute) return false;
  return usedWeight1m >= Math.floor(weightLimit1m * WEIGHT_GUARD_FRACTION);
}

export function getAsterRateSnapshot(now = Date.now()) {
  const sameMinute =
    usedWeightAt > 0 &&
    now - usedWeightAt < 60_000 &&
    Math.floor(now / 60_000) === Math.floor(usedWeightAt / 60_000);
  return {
    usedWeight1m: sameMinute ? usedWeight1m : 0,
    weightLimit1m,
    cooldownMs: asterCooldownRemainingMs(now),
  };
}
