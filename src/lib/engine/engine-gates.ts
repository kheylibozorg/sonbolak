import {
  ALL_INDICATORS,
  SCAN_RULE,
  type Compression7Profile,
  type EngineProfile,
  type IndicatorName,
  type RangeProfile,
  type Side,
  type Timeframe,
} from "./types.ts";

export const ENGINE_TFS: Timeframe[] = ["5m", "15m", "1h", "4h"];
export const ENGINE_SIDES: Side[] = ["long", "short"];
export type MarginMode = "cross" | "isolated";

export type EngineGates = Partial<Record<IndicatorName, Partial<Record<Timeframe, boolean>>>>;
export type SideGates = Partial<Record<IndicatorName, Partial<Record<Side, boolean>>>>;
export type TfSideGates = Partial<Record<IndicatorName, Partial<Record<Timeframe, Partial<Record<Side, boolean>>>>>>;
export type ProfiledIndicatorName = "عن ورژن 7" | "range";
export type EngineProfiles = Partial<Record<IndicatorName, Partial<Record<Timeframe, EngineProfile>>>>;
export type EngineCapRange = { minCapUsd?: number; maxCapUsd?: number };
export type EngineCaps = Partial<Record<IndicatorName, EngineCapRange>>;

export const RANGE_PROFILE_OPTIONS: readonly { value: RangeProfile; label: string }[] = [
  { value: "auto", label: "Auto" },
  { value: "sniper", label: "Sniper" },
  { value: "balanced", label: "Balanced" },
];

export const COMPRESSION7_PROFILE_OPTIONS: readonly { value: Compression7Profile; label: string }[] = [
  { value: "sniper90plus", label: "Sniper 90+" },
  { value: "sniper", label: "Sniper" },
  { value: "balanced", label: "Balanced Pro" },
  { value: "aggressive", label: "Aggressive" },
];

export const ENGINE_FAMILIES: { id: string; label: string; names: IndicatorName[] }[] = [
  { id: "ketex", label: "KETEX", names: ["ketex 1", "ketex 2"] },
  { id: "fractal", label: "TREX Fractal", names: ["fractal limit 1.15R"] },
  { id: "range", label: "Range", names: ["range", "رنجعلی_سنجاقک"] },
  { id: "compression", label: "Compression", names: ["عن ورژن 6", "عن ورژن 7"] },
];

const NAME_SET = new Set<string>(ALL_INDICATORS);
const TF_SET = new Set<string>(ENGINE_TFS);
const SIDES_KEY = "_sides";
const TF_SIDES_KEY = "_tfSides";
const PHASES_KEY = "_phases";
const PROFILES_KEY = "_profiles";
const CAPS_KEY = "_caps";
const MAX_CAP_USD = 5e13;

export function defaultEngineProfile(name: IndicatorName): EngineProfile | undefined {
  if (name === "عن ورژن 7") return "sniper90plus";
  if (name === "range") return "auto";
  return undefined;
}

export function engineProfileOptions(
  name: IndicatorName,
): readonly { value: EngineProfile; label: string }[] | null {
  if (name === "عن ورژن 7") return COMPRESSION7_PROFILE_OPTIONS;
  if (name === "range") return RANGE_PROFILE_OPTIONS;
  return null;
}

function isValidProfileForEngine(name: IndicatorName, val: unknown): val is EngineProfile {
  if (typeof val !== "string") return false;
  const opts = engineProfileOptions(name);
  if (!opts) return false;
  return opts.some((o) => o.value === val);
}

export function parseMarginMode(raw: unknown): MarginMode {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return s === "isolated" ? "isolated" : "cross";
}

function parseGatesJson(raw: unknown): Record<string, unknown> | null {
  let obj: unknown = raw;
  if (typeof raw === "string") {
    const t = raw.trim();
    if (!t) return null;
    try {
      obj = JSON.parse(t);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  return obj as Record<string, unknown>;
}

export function parseEngineGates(raw: unknown): EngineGates {
  const obj = parseGatesJson(raw);
  if (!obj) return {};
  const out: EngineGates = {};
  for (const [name, row] of Object.entries(obj)) {
    if (
      name === SIDES_KEY ||
      name === TF_SIDES_KEY ||
      name === PHASES_KEY ||
      name === PROFILES_KEY ||
      name === CAPS_KEY
    ) {
      continue;
    }
    if (!NAME_SET.has(name) || !row || typeof row !== "object" || Array.isArray(row)) continue;
    const next: Partial<Record<Timeframe, boolean>> = {};
    for (const [tf, v] of Object.entries(row as Record<string, unknown>)) {
      if (!TF_SET.has(tf) || typeof v !== "boolean") continue;
      next[tf as Timeframe] = v;
    }
    if (Object.keys(next).length) out[name as IndicatorName] = next;
  }
  return out;
}

export function parseSideGates(raw: unknown): SideGates {
  const obj = parseGatesJson(raw);
  if (!obj) return {};
  const block = obj[SIDES_KEY];
  if (!block || typeof block !== "object" || Array.isArray(block)) return {};
  const out: SideGates = {};
  for (const [name, row] of Object.entries(block as Record<string, unknown>)) {
    if (!NAME_SET.has(name) || !row || typeof row !== "object" || Array.isArray(row)) continue;
    const next: Partial<Record<Side, boolean>> = {};
    for (const [side, v] of Object.entries(row as Record<string, unknown>)) {
      if ((side !== "long" && side !== "short") || typeof v !== "boolean") continue;
      next[side] = v;
    }
    if (Object.keys(next).length) out[name as IndicatorName] = next;
  }
  return out;
}

export function parseTfSideGates(raw: unknown): TfSideGates {
  const obj = parseGatesJson(raw);
  if (!obj) return {};
  const block = obj[TF_SIDES_KEY];
  if (!block || typeof block !== "object" || Array.isArray(block)) return {};
  const out: TfSideGates = {};
  for (const [name, tfMap] of Object.entries(block as Record<string, unknown>)) {
    if (!NAME_SET.has(name) || !tfMap || typeof tfMap !== "object" || Array.isArray(tfMap)) continue;
    const nextTf: Partial<Record<Timeframe, Partial<Record<Side, boolean>>>> = {};
    for (const [tf, sideMap] of Object.entries(tfMap as Record<string, unknown>)) {
      if (!TF_SET.has(tf) || !sideMap || typeof sideMap !== "object" || Array.isArray(sideMap)) continue;
      const nextSide: Partial<Record<Side, boolean>> = {};
      for (const [side, v] of Object.entries(sideMap as Record<string, unknown>)) {
        if ((side !== "long" && side !== "short") || typeof v !== "boolean") continue;
        nextSide[side] = v;
      }
      if (Object.keys(nextSide).length) nextTf[tf as Timeframe] = nextSide;
    }
    if (Object.keys(nextTf).length) out[name as IndicatorName] = nextTf;
  }
  return out;
}

export function parseEngineProfiles(raw: unknown): EngineProfiles {
  const obj = parseGatesJson(raw);
  if (!obj) return {};
  const block = obj[PROFILES_KEY];
  if (!block || typeof block !== "object" || Array.isArray(block)) return {};
  const out: EngineProfiles = {};
  for (const [name, row] of Object.entries(block as Record<string, unknown>)) {
    if (!NAME_SET.has(name) || !row || typeof row !== "object" || Array.isArray(row)) continue;
    const ind = name as IndicatorName;
    if (!engineProfileOptions(ind)) continue;
    const next: Partial<Record<Timeframe, EngineProfile>> = {};
    for (const [tf, v] of Object.entries(row as Record<string, unknown>)) {
      if (!TF_SET.has(tf) || !isValidProfileForEngine(ind, v)) continue;
      next[tf as Timeframe] = v;
    }
    if (Object.keys(next).length) out[ind] = next;
  }
  return out;
}

function sanitizeCapUsd(v: unknown): number | undefined {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.min(MAX_CAP_USD, n);
}

export function parseEngineCaps(raw: unknown): EngineCaps {
  const obj = parseGatesJson(raw);
  if (!obj) return {};
  const block = obj[CAPS_KEY];
  if (!block || typeof block !== "object" || Array.isArray(block)) return {};
  const out: EngineCaps = {};
  for (const [name, row] of Object.entries(block as Record<string, unknown>)) {
    if (!NAME_SET.has(name) || !row || typeof row !== "object" || Array.isArray(row)) continue;
    const rec = row as Record<string, unknown>;
    const minCapUsd = sanitizeCapUsd(rec.min ?? rec.minCapUsd);
    const maxCapUsd = sanitizeCapUsd(rec.max ?? rec.maxCapUsd);
    if (minCapUsd !== undefined || maxCapUsd !== undefined) {
      const range: EngineCapRange = {};
      if (minCapUsd !== undefined) range.minCapUsd = minCapUsd;
      if (maxCapUsd !== undefined) range.maxCapUsd = maxCapUsd;
      out[name as IndicatorName] = range;
    }
  }
  return out;
}

export function getEngineProfile(
  profiles: EngineProfiles,
  name: IndicatorName,
  tf: Timeframe,
): EngineProfile | undefined {
  const def = defaultEngineProfile(name);
  if (!def) return undefined;
  const val = profiles[name]?.[tf];
  return val && isValidProfileForEngine(name, val) ? val : def;
}

export function setEngineProfile(
  profiles: EngineProfiles,
  name: IndicatorName,
  tf: Timeframe,
  profile: EngineProfile,
): EngineProfiles {
  if (!isValidProfileForEngine(name, profile)) return profiles;
  const def = defaultEngineProfile(name);
  const prevRow = { ...(profiles[name] ?? {}) };
  if (profile === def) {
    delete prevRow[tf];
  } else {
    prevRow[tf] = profile;
  }
  const next: EngineProfiles = { ...profiles };
  if (Object.keys(prevRow).length) next[name] = prevRow;
  else delete next[name];
  return next;
}

export function getEngineCapRange(caps: EngineCaps, name: IndicatorName): { minCapUsd: number; maxCapUsd: number } {
  const rule = caps[name];
  return {
    minCapUsd: sanitizeCapUsd(rule?.minCapUsd) ?? 0,
    maxCapUsd: sanitizeCapUsd(rule?.maxCapUsd) ?? 0,
  };
}

export function setEngineCapRange(
  caps: EngineCaps,
  name: IndicatorName,
  range: { minCapUsd?: number; maxCapUsd?: number },
): EngineCaps {
  const minCapUsd = sanitizeCapUsd(range.minCapUsd);
  const maxCapUsd = sanitizeCapUsd(range.maxCapUsd);
  const next: EngineCaps = { ...caps };
  if (minCapUsd === undefined && maxCapUsd === undefined) {
    delete next[name];
  } else {
    const entry: EngineCapRange = {};
    if (minCapUsd !== undefined) entry.minCapUsd = minCapUsd;
    if (maxCapUsd !== undefined) entry.maxCapUsd = maxCapUsd;
    next[name] = entry;
  }
  return next;
}

export function isEngineCapAllowed(
  caps: EngineCaps,
  name: string,
  marketCapUsd: number,
  hasKnownCaps = true,
): boolean {
  if (!NAME_SET.has(name)) return true;
  const { minCapUsd, maxCapUsd } = getEngineCapRange(caps, name as IndicatorName);
  if (minCapUsd <= 0 && maxCapUsd <= 0) return true;
  if (!hasKnownCaps) return true;
  const cap = Number(marketCapUsd);
  const safeCap = Number.isFinite(cap) && cap > 0 ? cap : 0;
  if (minCapUsd > 0 && maxCapUsd > 0 && minCapUsd > maxCapUsd) return false;
  if (minCapUsd > 0 && safeCap < minCapUsd) return false;
  if (maxCapUsd > 0 && safeCap > maxCapUsd) return false;
  return true;
}

/** Missing cell = on. Only explicit false mutes that engine on that TF. */
export function isEngineOn(gates: EngineGates, name: IndicatorName, tf: Timeframe): boolean {
  return gates[name]?.[tf] !== false;
}

/**
 * Missing cell = on. Only explicit false mutes that engine's long or short,
 * either globally (`sides`) or specifically on `tf` (`tfSides`).
 */
export function isSideOn(
  sides: SideGates,
  name: string,
  side: Side,
  tf?: Timeframe,
  tfSides?: TfSideGates,
): boolean {
  if (!NAME_SET.has(name)) return true;
  if (sides[name as IndicatorName]?.[side] === false) return false;
  if (tf && tfSides?.[name as IndicatorName]?.[tf]?.[side] === false) return false;
  return true;
}

export function setEngineGate(
  gates: EngineGates,
  name: IndicatorName,
  tf: Timeframe,
  on: boolean,
): EngineGates {
  return {
    ...gates,
    [name]: { ...(gates[name] ?? {}), [tf]: on },
  };
}

export function setSideGate(sides: SideGates, name: IndicatorName, side: Side, on: boolean): SideGates {
  return {
    ...sides,
    [name]: { ...(sides[name] ?? {}), [side]: on },
  };
}

export function setTfSideGate(
  tfSides: TfSideGates,
  name: IndicatorName,
  tf: Timeframe,
  side: Side,
  on: boolean,
): TfSideGates {
  const prevRow = tfSides[name] ?? {};
  const prevCell = prevRow[tf] ?? {};
  return {
    ...tfSides,
    [name]: {
      ...prevRow,
      [tf]: {
        ...prevCell,
        [side]: on,
      },
    },
  };
}

export function clearTfSideForSide(tfSides: TfSideGates, side: Side, name?: IndicatorName): TfSideGates {
  const next: TfSideGates = { ...tfSides };
  const names = name ? [name] : ALL_INDICATORS;
  for (const ind of names) {
    const row = next[ind];
    if (!row) continue;
    const nextRow = { ...row };
    for (const tf of ENGINE_TFS) {
      const cell = nextRow[tf];
      if (!cell || cell[side] === undefined) continue;
      const copy = { ...cell };
      delete copy[side];
      if (Object.keys(copy).length) nextRow[tf] = copy;
      else delete nextRow[tf];
    }
    if (Object.keys(nextRow).length) next[ind] = nextRow;
    else delete next[ind];
  }
  return next;
}

export function setEngineRow(gates: EngineGates, name: IndicatorName, on: boolean): EngineGates {
  let next = gates;
  for (const tf of ENGINE_TFS) next = setEngineGate(next, name, tf, on);
  return next;
}

export function setEngineCol(gates: EngineGates, tf: Timeframe, on: boolean): EngineGates {
  let next = gates;
  for (const name of ALL_INDICATORS) next = setEngineGate(next, name, tf, on);
  return next;
}

export function setAllEngines(on: boolean): EngineGates {
  let next: EngineGates = {};
  for (const name of ALL_INDICATORS) next = setEngineRow(next, name, on);
  return next;
}

export function setAllSides(sides: SideGates, side: Side, on: boolean): SideGates {
  let next = sides;
  for (const name of ALL_INDICATORS) next = setSideGate(next, name, side, on);
  return next;
}

export function countArmed(gates: EngineGates): { on: number; total: number } {
  const total = ALL_INDICATORS.length * ENGINE_TFS.length;
  let on = 0;
  for (const name of ALL_INDICATORS) {
    for (const tf of ENGINE_TFS) if (isEngineOn(gates, name, tf)) on += 1;
  }
  return { on, total };
}

export function countSidesArmed(sides: SideGates): { longOn: number; shortOn: number; total: number } {
  const total = ALL_INDICATORS.length;
  let longOn = 0;
  let shortOn = 0;
  for (const name of ALL_INDICATORS) {
    if (isSideOn(sides, name, "long")) longOn += 1;
    if (isSideOn(sides, name, "short")) shortOn += 1;
  }
  return { longOn, shortOn, total };
}

/** SCAN_RULE order, minus muted cells. Empty object = every engine stays on. */
export function scanNames(tf: Timeframe, gates: EngineGates): IndicatorName[] {
  return SCAN_RULE[tf].filter((name) => isEngineOn(gates, name, tf));
}

export function serializeEngineGates(
  gates: EngineGates,
  sides: SideGates = {},
  tfSides: TfSideGates = {},
  profiles: EngineProfiles = {},
  caps: EngineCaps = {},
): string {
  const compact: Record<string, unknown> = {};
  for (const name of ALL_INDICATORS) {
    for (const tf of ENGINE_TFS) {
      if (isEngineOn(gates, name, tf)) continue;
      const row = (compact[name] as Record<string, boolean> | undefined) ?? {};
      row[tf] = false;
      compact[name] = row;
    }
  }
  const sideCompact: SideGates = {};
  for (const name of ALL_INDICATORS) {
    for (const side of ENGINE_SIDES) {
      if (isSideOn(sides, name, side)) continue;
      sideCompact[name] = sideCompact[name] ?? {};
      sideCompact[name]![side] = false;
    }
  }
  if (Object.keys(sideCompact).length) compact[SIDES_KEY] = sideCompact;

  const tfSideCompact: TfSideGates = {};
  for (const name of ALL_INDICATORS) {
    for (const tf of ENGINE_TFS) {
      for (const side of ENGINE_SIDES) {
        if (tfSides[name]?.[tf]?.[side] !== false) continue;
        tfSideCompact[name] = tfSideCompact[name] ?? {};
        tfSideCompact[name]![tf] = tfSideCompact[name]![tf] ?? {};
        tfSideCompact[name]![tf]![side] = false;
      }
    }
  }
  if (Object.keys(tfSideCompact).length) compact[TF_SIDES_KEY] = tfSideCompact;

  const profileCompact: EngineProfiles = {};
  for (const name of ALL_INDICATORS) {
    const def = defaultEngineProfile(name);
    if (!def) continue;
    for (const tf of ENGINE_TFS) {
      const val = getEngineProfile(profiles, name, tf);
      if (!val || val === def) continue;
      profileCompact[name] = profileCompact[name] ?? {};
      profileCompact[name]![tf] = val;
    }
  }
  if (Object.keys(profileCompact).length) compact[PROFILES_KEY] = profileCompact;

  const capCompact: Record<string, { min?: number; max?: number }> = {};
  for (const name of ALL_INDICATORS) {
    const { minCapUsd, maxCapUsd } = getEngineCapRange(caps, name);
    if (minCapUsd <= 0 && maxCapUsd <= 0) continue;
    const entry: { min?: number; max?: number } = {};
    if (minCapUsd > 0) entry.min = minCapUsd;
    if (maxCapUsd > 0) entry.max = maxCapUsd;
    capCompact[name] = entry;
  }
  if (Object.keys(capCompact).length) compact[CAPS_KEY] = capCompact;

  return JSON.stringify(compact);
}
