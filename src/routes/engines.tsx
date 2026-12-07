import { createFileRoute, useRouter } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { LockPanel } from "@/components/desk/lock-panel";
import { DeskShell } from "@/components/desk/shell";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  ENGINE_FAMILIES,
  ENGINE_TFS,
  clearTfSideForSide,
  countArmed,
  countSidesArmed,
  engineProfileOptions,
  getEngineCapRange,
  getEngineProfile,
  isEngineOn,
  isSideOn,
  parseEngineCaps,
  parseEngineGates,
  parseEngineProfiles,
  parseSideGates,
  parseTfSideGates,
  serializeEngineGates,
  setAllEngines,
  setAllSides,
  setEngineCapRange,
  setEngineCol,
  setEngineGate,
  setEngineProfile,
  setEngineRow,
  setSideGate,
  setTfSideGate,
  type EngineCaps,
  type EngineGates,
  type EngineProfiles,
  type SideGates,
  type TfSideGates,
} from "@/lib/engine/engine-gates";
import {
  indicatorLabel,
  type EngineProfile,
  type IndicatorName,
  type Side,
  type Timeframe,
} from "@/lib/engine/types";
import { getDesk, saveDeskSettings } from "@/lib/server/functions";
import { useLocale } from "@/lib/locale";
import { cn, fmtUsd, millionsToUsd } from "@/lib/utils";

export const Route = createFileRoute("/engines")({
  loader: () => getDesk(),
  component: Page,
});

function formatCapMillionsInput(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "";
  const m = usd / 1e6;
  return String(Number(m.toFixed(2)));
}

function parseCapMillionsInput(raw: string): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return millionsToUsd(n);
}

function formatCapSummary(minUsd: number, maxUsd: number, anyLabel: string): string {
  if (minUsd <= 0 && maxUsd <= 0) return anyLabel;
  if (minUsd > 0 && maxUsd > 0) return `${fmtUsd(minUsd, 0)} – ${fmtUsd(maxUsd, 0)}`;
  if (minUsd > 0) return `≥ ${fmtUsd(minUsd, 0)}`;
  return `≤ ${fmtUsd(maxUsd, 0)}`;
}

function profileOptionLabel(name: IndicatorName, tf: Timeframe, value: EngineProfile, baseLabel: string): string {
  if (name === "range" && value === "auto") {
    const target = tf === "5m" || tf === "15m" ? "Sniper" : "Balanced";
    return `Auto (${target})`;
  }
  return baseLabel;
}

function Page() {
  const data = Route.useLoaderData();
  const { t, locale } = useLocale();
  const router = useRouter();
  const unlocked = data.lock.unlocked;
  const fa = locale === "fa";
  const raw = data.settings.engineGates;
  const storedGates = useMemo(() => parseEngineGates(raw), [raw]);
  const storedSides = useMemo(() => parseSideGates(raw), [raw]);
  const storedTfSides = useMemo(() => parseTfSideGates(raw), [raw]);
  const storedProfiles = useMemo(() => parseEngineProfiles(raw), [raw]);
  const storedCaps = useMemo(() => parseEngineCaps(raw), [raw]);
  const [gates, setGates] = useState<EngineGates>(storedGates);
  const [sides, setSides] = useState<SideGates>(storedSides);
  const [tfSides, setTfSides] = useState<TfSideGates>(storedTfSides);
  const [profiles, setProfiles] = useState<EngineProfiles>(storedProfiles);
  const [caps, setCaps] = useState<EngineCaps>(storedCaps);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    setGates(storedGates);
    setSides(storedSides);
    setTfSides(storedTfSides);
    setProfiles(storedProfiles);
    setCaps(storedCaps);
  }, [storedGates, storedSides, storedTfSides, storedProfiles, storedCaps]);

  const armed = countArmed(gates);
  const sideArmed = countSidesArmed(sides);
  const hasInvalidCapRange = useMemo(
    () =>
      ENGINE_FAMILIES.flatMap((f) => f.names).some((name) => {
        const { minCapUsd, maxCapUsd } = getEngineCapRange(caps, name);
        return minCapUsd > 0 && maxCapUsd > 0 && minCapUsd > maxCapUsd;
      }),
    [caps],
  );

  const dirty =
    serializeEngineGates(gates, sides, tfSides, profiles, caps) !==
    serializeEngineGates(storedGates, storedSides, storedTfSides, storedProfiles, storedCaps);

  async function save() {
    if (!unlocked) return;
    if (hasInvalidCapRange) {
      setErr(t.enginesCapInvalid);
      setMsg(null);
      return;
    }
    setBusy(true);
    setMsg(null);
    setErr(null);
    try {
      await saveDeskSettings({
        data: {
          engine_gates: serializeEngineGates(gates, sides, tfSides, profiles, caps),
        },
      });
      setMsg(t.enginesSaved);
      await router.invalidate({ sync: true });
    } catch (e) {
      setErr(e instanceof Error ? e.message : "save failed");
    } finally {
      setBusy(false);
    }
  }

  function flip(name: IndicatorName, tf: Timeframe) {
    if (!unlocked) return;
    setGates((g) => setEngineGate(g, name, tf, !isEngineOn(g, name, tf)));
  }

  function flipSide(name: IndicatorName, side: Side) {
    if (!unlocked) return;
    const nextOn = !isSideOn(sides, name, side);
    setSides((s) => setSideGate(s, name, side, nextOn));
    if (nextOn) {
      setTfSides((tfs) => clearTfSideForSide(tfs, side, name));
    }
  }

  function flipTfSide(name: IndicatorName, tf: Timeframe, side: Side) {
    if (!unlocked) return;
    const rowSideOn = isSideOn(sides, name, side);
    if (!rowSideOn) {
      // Turning on one TF side while engine-wide side is off: enable engine-wide side and mute the other TFs.
      setSides((s) => setSideGate(s, name, side, true));
      setTfSides((tfs) => {
        let next = tfs;
        for (const otherTf of ENGINE_TFS) {
          next = setTfSideGate(next, name, otherTf, side, otherTf === tf);
        }
        return next;
      });
      return;
    }
    const currentlyOn = isSideOn(sides, name, side, tf, tfSides);
    setTfSides((tfs) => setTfSideGate(tfs, name, tf, side, !currentlyOn));
  }

  function changeProfile(name: IndicatorName, tf: Timeframe, profile: EngineProfile) {
    if (!unlocked) return;
    setProfiles((p) => setEngineProfile(p, name, tf, profile));
  }

  function changeCap(name: IndicatorName, bound: "min" | "max", rawVal: string) {
    if (!unlocked) return;
    const usd = parseCapMillionsInput(rawVal);
    setCaps((c) => {
      const cur = getEngineCapRange(c, name);
      return setEngineCapRange(c, name, {
        minCapUsd: bound === "min" ? usd : cur.minCapUsd,
        maxCapUsd: bound === "max" ? usd : cur.maxCapUsd,
      });
    });
  }

  function rowOn(name: IndicatorName, on: boolean) {
    if (!unlocked) return;
    setGates((g) => setEngineRow(g, name, on));
  }

  function colOn(tf: Timeframe, on: boolean) {
    if (!unlocked) return;
    setGates((g) => setEngineCol(g, tf, on));
  }

  function familyOn(names: IndicatorName[], on: boolean) {
    if (!unlocked) return;
    setGates((g) => names.reduce((acc, name) => setEngineRow(acc, name, on), g));
  }

  function allSide(side: Side, on: boolean) {
    if (!unlocked) return;
    setSides((s) => setAllSides(s, side, on));
    if (on) {
      setTfSides((tfs) => clearTfSideForSide(tfs, side));
    }
  }

  const longAllOn = sideArmed.longOn === sideArmed.total;
  const shortAllOn = sideArmed.shortOn === sideArmed.total;

  return (
    <DeskShell>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-3xl tracking-tight">{t.engines}</h1>
          <p className="mt-2 max-w-2xl text-sm text-muted">{t.enginesHint}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={armed.on === armed.total ? "long" : armed.on === 0 ? "short" : "warn"}>
            {fa ? `${armed.on} از ${armed.total} ${t.enginesArmed}` : `${armed.on} / ${armed.total} ${t.enginesArmed}`}
          </Badge>
          <Badge tone={longAllOn ? "long" : sideArmed.longOn === 0 ? "short" : "warn"}>
            {fa
              ? `${sideArmed.longOn} از ${sideArmed.total} ${t.enginesLongArmed}`
              : `${sideArmed.longOn} / ${sideArmed.total} ${t.enginesLongArmed}`}
          </Badge>
          <Badge tone={shortAllOn ? "short" : sideArmed.shortOn === 0 ? "muted" : "warn"}>
            {fa
              ? `${sideArmed.shortOn} از ${sideArmed.total} ${t.enginesShortArmed}`
              : `${sideArmed.shortOn} / ${sideArmed.total} ${t.enginesShortArmed}`}
          </Badge>
          <Button type="button" variant="outline" disabled={!unlocked || busy} onClick={() => setGates(setAllEngines(true))}>
            {t.enginesAllOn}
          </Button>
          <Button type="button" variant="outline" disabled={!unlocked || busy} onClick={() => setGates(setAllEngines(false))}>
            {t.enginesAllOff}
          </Button>
          <Button type="button" variant="outline" disabled={!unlocked || busy} onClick={() => allSide("long", !longAllOn)}>
            {longAllOn ? t.enginesAllLongOff : t.enginesAllLongOn}
          </Button>
          <Button type="button" variant="outline" disabled={!unlocked || busy} onClick={() => allSide("short", !shortAllOn)}>
            {shortAllOn ? t.enginesAllShortOff : t.enginesAllShortOn}
          </Button>
          <Button type="button" disabled={!unlocked || busy || !dirty} onClick={save}>
            {busy ? t.running : t.save}
          </Button>
        </div>
      </div>

      <div className="mt-6">
        <LockPanel hasPin={data.lock.hasPin} unlocked={unlocked} />
      </div>

      {!unlocked ? <p className="mt-4 text-sm text-warn">{t.enginesLocked}</p> : null}
      {msg ? <p className="mt-3 text-sm text-long">{msg}</p> : null}
      {err ? <p className="mt-3 text-sm text-short">{err}</p> : null}

      <div className="mt-6 overflow-x-auto rounded-lg border border-border bg-surface shadow-panel">
        <table className="w-full min-w-[1080px] text-sm">
          <thead className="text-xs text-subtle">
            <tr className="border-b border-border">
              <th className="px-3 py-2 text-start font-medium">{t.thInd}</th>
              {ENGINE_TFS.map((tf) => {
                const colOnCount = ENGINE_FAMILIES.flatMap((f) => f.names).filter((n) => isEngineOn(gates, n, tf)).length;
                const colTotal = ENGINE_FAMILIES.reduce((a, f) => a + f.names.length, 0);
                return (
                  <th key={tf} className="px-2 py-2 text-center font-medium">
                    <div className="grid gap-1">
                      <span dir="ltr">{tf}</span>
                      <button
                        type="button"
                        disabled={!unlocked}
                        onClick={() => colOn(tf, colOnCount < colTotal)}
                        className="mx-auto text-[10px] text-muted hover:text-fg disabled:opacity-40"
                      >
                        {t.enginesCol}
                      </button>
                    </div>
                  </th>
                );
              })}
              <th className="px-2 py-2 text-center font-medium">
                <div className="grid gap-1">
                  <span>{t.long}</span>
                  <button
                    type="button"
                    disabled={!unlocked}
                    onClick={() => allSide("long", !longAllOn)}
                    className="mx-auto text-[10px] text-muted hover:text-fg disabled:opacity-40"
                  >
                    {t.enginesCol}
                  </button>
                </div>
              </th>
              <th className="px-2 py-2 text-center font-medium">
                <div className="grid gap-1">
                  <span>{t.short}</span>
                  <button
                    type="button"
                    disabled={!unlocked}
                    onClick={() => allSide("short", !shortAllOn)}
                    className="mx-auto text-[10px] text-muted hover:text-fg disabled:opacity-40"
                  >
                    {t.enginesCol}
                  </button>
                </div>
              </th>
              <th className="px-2 py-2 text-center font-medium">
                <div className="grid gap-0.5">
                  <span>{t.enginesCap}</span>
                  <span className="text-[10px] font-normal text-subtle/80">{t.enginesCapSub}</span>
                </div>
              </th>
              <th className="px-2 py-2 text-center font-medium">{t.enginesRow}</th>
            </tr>
          </thead>
          <tbody>
            {ENGINE_FAMILIES.map((family) => (
              <FamilyBlock
                key={family.id}
                family={family}
                gates={gates}
                sides={sides}
                tfSides={tfSides}
                profiles={profiles}
                caps={caps}
                unlocked={unlocked}
                fa={fa}
                rowOn={t.enginesOn}
                rowOff={t.enginesOff}
                longLabel={t.long}
                shortLabel={t.short}
                rowLabel={t.enginesRow}
                familyLabel={t.enginesFamily}
                profileLabel={t.enginesProfile}
                capMinLabel={t.enginesCapMin}
                capMaxLabel={t.enginesCapMax}
                capAnyLabel={t.enginesCapAny}
                onFlip={flip}
                onFlipSide={flipSide}
                onFlipTfSide={flipTfSide}
                onChangeProfile={changeProfile}
                onChangeCap={changeCap}
                onRow={rowOn}
                onFamily={familyOn}
              />
            ))}
          </tbody>
        </table>
      </div>
    </DeskShell>
  );
}

function FamilyBlock({
  family,
  gates,
  sides,
  tfSides,
  profiles,
  caps,
  unlocked,
  fa,
  rowOn,
  rowOff,
  longLabel,
  shortLabel,
  rowLabel,
  familyLabel,
  profileLabel,
  capMinLabel,
  capMaxLabel,
  capAnyLabel,
  onFlip,
  onFlipSide,
  onFlipTfSide,
  onChangeProfile,
  onChangeCap,
  onRow,
  onFamily,
}: {
  family: (typeof ENGINE_FAMILIES)[number];
  gates: EngineGates;
  sides: SideGates;
  tfSides: TfSideGates;
  profiles: EngineProfiles;
  caps: EngineCaps;
  unlocked: boolean;
  fa: boolean;
  rowOn: string;
  rowOff: string;
  longLabel: string;
  shortLabel: string;
  rowLabel: string;
  familyLabel: string;
  profileLabel: string;
  capMinLabel: string;
  capMaxLabel: string;
  capAnyLabel: string;
  onFlip: (name: IndicatorName, tf: Timeframe) => void;
  onFlipSide: (name: IndicatorName, side: Side) => void;
  onFlipTfSide: (name: IndicatorName, tf: Timeframe, side: Side) => void;
  onChangeProfile: (name: IndicatorName, tf: Timeframe, profile: EngineProfile) => void;
  onChangeCap: (name: IndicatorName, bound: "min" | "max", rawVal: string) => void;
  onRow: (name: IndicatorName, on: boolean) => void;
  onFamily: (names: IndicatorName[], on: boolean) => void;
}) {
  const familyOnCount = family.names.reduce(
    (n, name) => n + ENGINE_TFS.filter((tf) => isEngineOn(gates, name, tf)).length,
    0,
  );
  const familyTotal = family.names.length * ENGINE_TFS.length;
  return (
    <>
      <tr className="border-t border-border bg-bg-elev">
        <td className="px-3 py-2 font-medium" colSpan={1}>
          {family.label}
        </td>
        <td className="px-2 py-2 text-center text-xs text-subtle" colSpan={ENGINE_TFS.length + 3}>
          {fa ? `${familyOnCount} از ${familyTotal}` : `${familyOnCount} / ${familyTotal}`}
        </td>
        <td className="px-2 py-2 text-center">
          <button
            type="button"
            disabled={!unlocked}
            onClick={() => onFamily(family.names, familyOnCount < familyTotal)}
            className="text-[10px] text-muted hover:text-fg disabled:opacity-40"
          >
            {familyLabel}
          </button>
        </td>
      </tr>
      {family.names.map((name) => {
        const label = indicatorLabel(name);
        const rowCount = ENGINE_TFS.filter((tf) => isEngineOn(gates, name, tf)).length;
        const longOn = isSideOn(sides, name, "long");
        const shortOn = isSideOn(sides, name, "short");
        const profOpts = engineProfileOptions(name);
        const { minCapUsd, maxCapUsd } = getEngineCapRange(caps, name);
        const capInvalid = minCapUsd > 0 && maxCapUsd > 0 && minCapUsd > maxCapUsd;
        return (
          <tr key={name} className="border-t border-border/60 align-top">
            <td className="px-3 py-2.5">
              <div className="font-medium">{label}</div>
              <div className="font-mono text-[10px] text-subtle" dir="ltr">
                {name}
              </div>
            </td>
            {ENGINE_TFS.map((tf) => {
              const on = isEngineOn(gates, name, tf);
              const tfLongOn = isSideOn(sides, name, "long", tf, tfSides);
              const tfShortOn = isSideOn(sides, name, "short", tf, tfSides);
              const activeProfile = profOpts ? getEngineProfile(profiles, name, tf) : undefined;
              return (
                <td key={tf} className="px-2 py-2 text-center">
                  <div className="mx-auto inline-grid w-28 gap-1">
                    <button
                      type="button"
                      disabled={!unlocked}
                      aria-label={`${label} ${tf} ${on ? rowOn : rowOff}`}
                      onClick={() => onFlip(name, tf)}
                      className={cn(
                        "inline-flex h-8 w-full items-center justify-center rounded-sm border px-2 text-xs font-medium transition-colors disabled:opacity-40",
                        on
                          ? "border-long/40 bg-long-dim text-long"
                          : "border-border bg-surface-2 text-muted",
                      )}
                    >
                      {on ? rowOn : rowOff}
                    </button>
                    <div className="grid grid-cols-2 gap-1">
                      <button
                        type="button"
                        disabled={!unlocked}
                        aria-label={`${label} ${tf} ${longLabel}`}
                        aria-pressed={on && tfLongOn}
                        onClick={() => onFlipTfSide(name, tf, "long")}
                        className={cn(
                          "inline-flex h-7 items-center justify-center rounded-sm border px-1.5 text-[11px] font-medium transition-colors disabled:opacity-40",
                          !on
                            ? "border-border/70 bg-surface-2 text-muted/60"
                            : tfLongOn
                              ? "border-long/40 bg-long-dim text-long"
                              : "border-border bg-surface-2 text-muted line-through",
                        )}
                      >
                        {longLabel}
                      </button>
                      <button
                        type="button"
                        disabled={!unlocked}
                        aria-label={`${label} ${tf} ${shortLabel}`}
                        aria-pressed={on && tfShortOn}
                        onClick={() => onFlipTfSide(name, tf, "short")}
                        className={cn(
                          "inline-flex h-7 items-center justify-center rounded-sm border px-1.5 text-[11px] font-medium transition-colors disabled:opacity-40",
                          !on
                            ? "border-border/70 bg-surface-2 text-muted/60"
                            : tfShortOn
                              ? "border-short/40 bg-short-dim text-short"
                              : "border-border bg-surface-2 text-muted line-through",
                        )}
                      >
                        {shortLabel}
                      </button>
                    </div>
                    {profOpts && activeProfile ? (
                      <select
                        dir="ltr"
                        disabled={!unlocked}
                        aria-label={`${label} ${tf} ${profileLabel}`}
                        value={activeProfile}
                        onChange={(e) => onChangeProfile(name, tf, e.target.value as EngineProfile)}
                        className={cn(
                          "h-7 w-full rounded-sm border px-1.5 text-[11px] font-medium transition-colors focus:border-accent focus:outline-none disabled:opacity-40",
                          on
                            ? "border-border bg-bg-elev text-fg"
                            : "border-border/70 bg-surface-2 text-muted/70",
                        )}
                      >
                        {profOpts.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {profileOptionLabel(name, tf, opt.value, opt.label)}
                          </option>
                        ))}
                      </select>
                    ) : null}
                  </div>
                </td>
              );
            })}
            <td className="px-2 py-2 text-center">
              <button
                type="button"
                disabled={!unlocked}
                aria-label={`${label} ${longLabel}`}
                onClick={() => onFlipSide(name, "long")}
                className={cn(
                  "inline-flex h-11 min-w-16 items-center justify-center rounded-sm border px-3 text-xs font-medium transition-colors disabled:opacity-40",
                  longOn ? "border-long/40 bg-long-dim text-long" : "border-border bg-surface-2 text-muted",
                )}
              >
                {longOn ? rowOn : rowOff}
              </button>
            </td>
            <td className="px-2 py-2 text-center">
              <button
                type="button"
                disabled={!unlocked}
                aria-label={`${label} ${shortLabel}`}
                onClick={() => onFlipSide(name, "short")}
                className={cn(
                  "inline-flex h-11 min-w-16 items-center justify-center rounded-sm border px-3 text-xs font-medium transition-colors disabled:opacity-40",
                  shortOn ? "border-short/40 bg-short-dim text-short" : "border-border bg-surface-2 text-muted",
                )}
              >
                {shortOn ? rowOn : rowOff}
              </button>
            </td>
            <td className="px-2 py-2">
              <div className="mx-auto grid w-40 gap-1">
                <div className="grid grid-cols-2 gap-1">
                  <label className="grid gap-0.5 text-start">
                    <span className="text-[10px] text-subtle">{capMinLabel}</span>
                    <input
                      type="number"
                      min={0}
                      step="any"
                      dir="ltr"
                      disabled={!unlocked}
                      aria-label={`${label} ${capMinLabel}`}
                      placeholder="0"
                      value={formatCapMillionsInput(minCapUsd)}
                      onChange={(e) => onChangeCap(name, "min", e.target.value)}
                      className={cn(
                        "h-7 w-full rounded-sm border bg-surface-2 px-1.5 font-mono text-xs text-fg placeholder:text-subtle/60 focus:border-accent focus:outline-none disabled:opacity-40",
                        capInvalid ? "border-short" : "border-border",
                      )}
                    />
                  </label>
                  <label className="grid gap-0.5 text-start">
                    <span className="text-[10px] text-subtle">{capMaxLabel}</span>
                    <input
                      type="number"
                      min={0}
                      step="any"
                      dir="ltr"
                      disabled={!unlocked}
                      aria-label={`${label} ${capMaxLabel}`}
                      placeholder="0"
                      value={formatCapMillionsInput(maxCapUsd)}
                      onChange={(e) => onChangeCap(name, "max", e.target.value)}
                      className={cn(
                        "h-7 w-full rounded-sm border bg-surface-2 px-1.5 font-mono text-xs text-fg placeholder:text-subtle/60 focus:border-accent focus:outline-none disabled:opacity-40",
                        capInvalid ? "border-short" : "border-border",
                      )}
                    />
                  </label>
                </div>
                <div
                  dir="ltr"
                  className={cn(
                    "truncate text-center font-mono text-[10px]",
                    capInvalid ? "text-short" : minCapUsd > 0 || maxCapUsd > 0 ? "text-fg/80" : "text-subtle",
                  )}
                >
                  {formatCapSummary(minCapUsd, maxCapUsd, capAnyLabel)}
                </div>
              </div>
            </td>
            <td className="px-2 py-2 text-center">
              <button
                type="button"
                disabled={!unlocked}
                onClick={() => onRow(name, rowCount < ENGINE_TFS.length)}
                className="text-[10px] text-muted hover:text-fg disabled:opacity-40"
              >
                {rowLabel}
              </button>
            </td>
          </tr>
        );
      })}
    </>
  );
}
