import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  clearTfSideForSide,
  countArmed,
  countSidesArmed,
  engineProfileOptions,
  getEngineCapRange,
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
} from "./engine-gates.ts";
import { ALL_INDICATORS, SCAN_RULE } from "./types.ts";

describe("engine gates", () => {
  it("empty / missing means every engine stays on", () => {
    assert.deepEqual(parseEngineGates(null), {});
    assert.deepEqual(parseEngineGates(""), {});
    assert.deepEqual(parseEngineGates("{}"), {});
    assert.equal(isEngineOn({}, "رنجعلی_سنجاقک", "5m"), true);
    assert.deepEqual(scanNames("15m", {}), SCAN_RULE["15m"]);
    assert.equal(countArmed({}).on, ALL_INDICATORS.length * 4);
  });

  it("mutes one indicator on one timeframe and keeps SCAN_RULE order", () => {
    const gates = setEngineGate({}, "ketex 2", "15m", false);
    assert.equal(isEngineOn(gates, "ketex 2", "15m"), false);
    assert.equal(isEngineOn(gates, "ketex 2", "5m"), true);
    assert.equal(isEngineOn(gates, "رنجعلی_سنجاقک", "15m"), true);
    const names = scanNames("15m", gates);
    assert.equal(names.includes("ketex 2"), false);
    assert.deepEqual(names, SCAN_RULE["15m"].filter((n) => n !== "ketex 2"));
  });

  it("row / column / all-off mute without inventing unknown keys", () => {
    const row = setEngineRow({}, "range", false);
    for (const tf of ["5m", "15m", "1h", "4h"] as const) {
      assert.equal(isEngineOn(row, "range", tf), false);
      assert.equal(isEngineOn(row, "رنجعلی_سنجاقک", tf), true);
    }
    const col = setEngineCol({}, "4h", false);
    assert.equal(isEngineOn(col, "ketex 1", "4h"), false);
    assert.equal(isEngineOn(col, "ketex 1", "1h"), true);
    const off = setAllEngines(false);
    assert.equal(countArmed(off).on, 0);
    assert.deepEqual(scanNames("5m", off), []);
  });

  it("round-trips compact JSON (including Persian names) and ignores junk keys", () => {
    const gates = setEngineGate(setEngineGate({}, "عن ورژن 6", "1h", false), "fractal limit 1.15R", "5m", false);
    const raw = serializeEngineGates(gates);
    assert.equal(raw.includes("true"), false);
    const again = parseEngineGates(raw);
    assert.equal(isEngineOn(again, "عن ورژن 6", "1h"), false);
    assert.equal(isEngineOn(again, "fractal limit 1.15R", "5m"), false);
    assert.equal(isEngineOn(again, "fractal limit 1.15R", "15m"), true);
    const junk = parseEngineGates('{"NOPE":{"5m":false},"رنجعلی_سنجاقک":{"9m":false,"5m":"off","15m":false}}');
    assert.equal(isEngineOn(junk, "رنجعلی_سنجاقک", "5m"), true);
    assert.equal(isEngineOn(junk, "رنجعلی_سنجاقک", "15m"), false);
  });

  it("empty sides means every long and short stays on across all 7 engines", () => {
    assert.deepEqual(parseSideGates(null), {});
    assert.deepEqual(parseSideGates("{}"), {});
    assert.equal(isSideOn({}, "رنجعلی_سنجاقک", "long"), true);
    assert.equal(isSideOn({}, "عن ورژن 7", "short"), true);
    assert.equal(countSidesArmed({}).longOn, 7);
    assert.equal(countSidesArmed({}).shortOn, 7);
  });

  it("mutes one engine short without touching its long or other engines", () => {
    const sides = setSideGate({}, "ketex 2", "short", false);
    assert.equal(isSideOn(sides, "ketex 2", "short"), false);
    assert.equal(isSideOn(sides, "ketex 2", "long"), true);
    assert.equal(isSideOn(sides, "رنجعلی_سنجاقک", "short"), true);
  });

  it("all-long / all-short bulk mute keeps the other side", () => {
    const noShort = setAllSides({}, "short", false);
    assert.equal(countSidesArmed(noShort).shortOn, 0);
    assert.equal(countSidesArmed(noShort).longOn, 7);
    assert.equal(isSideOn(noShort, "ketex 2", "short"), false);
    assert.equal(isSideOn(noShort, "ketex 2", "long"), true);
    const noLong = setAllSides(noShort, "long", false);
    assert.equal(countSidesArmed(noLong).longOn, 0);
    const back = setAllSides(noLong, "short", true);
    assert.equal(isSideOn(back, "range", "short"), true);
    assert.equal(isSideOn(back, "range", "long"), false);
  });

  it("round-trips sides next to timeframe mutes and ignores junk", () => {
    const gates = setEngineGate({}, "fractal limit 1.15R", "5m", false);
    const sides = setSideGate({}, "range", "long", false);
    const raw = serializeEngineGates(gates, sides);
    assert.equal(raw.includes("true"), false);
    assert.equal(parseEngineGates(raw)["fractal limit 1.15R"]?.["5m"], false);
    assert.equal(isSideOn(parseSideGates(raw), "range", "long"), false);
    assert.equal(isSideOn(parseSideGates(raw), "range", "short"), true);
    assert.equal(isEngineOn(parseEngineGates(raw), "range", "5m"), true);
    const junk = parseSideGates('{"_sides":{"NOPE":{"long":false},"رنجعلی_سنجاقک":{"long":false,"mid":false,"short":"off"}}}');
    assert.equal(isSideOn(junk, "رنجعلی_سنجاقک", "long"), false);
    assert.equal(isSideOn(junk, "رنجعلی_سنجاقک", "short"), true);
    assert.equal(isSideOn(junk, "NOPE", "long"), true);
  });

  it("mutes a single timeframe side for one engine without muting other timeframes or the other side", () => {
    const tfSides = setTfSideGate({}, "رنجعلی_سنجاقک", "15m", "short", false);
    assert.equal(isSideOn({}, "رنجعلی_سنجاقک", "short", "15m", tfSides), false);
    assert.equal(isSideOn({}, "رنجعلی_سنجاقک", "long", "15m", tfSides), true);
    assert.equal(isSideOn({}, "رنجعلی_سنجاقک", "short", "5m", tfSides), true);
    assert.equal(isSideOn({}, "رنجعلی_سنجاقک", "short", "1h", tfSides), true);
    assert.equal(isSideOn({}, "ketex 2", "short", "15m", tfSides), true);

    const engineSides = setSideGate({}, "ketex 2", "long", false);
    assert.equal(isSideOn(engineSides, "ketex 2", "long", "15m", tfSides), false);
    assert.equal(isSideOn(engineSides, "ketex 2", "short", "15m", tfSides), true);

    const cleared = clearTfSideForSide(tfSides, "short", "رنجعلی_سنجاقک");
    assert.equal(isSideOn({}, "رنجعلی_سنجاقک", "short", "15m", cleared), true);
  });

  it("round-trips per-timeframe sides in compact JSON and ignores invalid entries", () => {
    const gates = setEngineGate({}, "fractal limit 1.15R", "4h", false);
    const sides = setSideGate({}, "range", "long", false);
    const tfSides = setTfSideGate(setTfSideGate({}, "رنجعلی_سنجاقک", "15m", "short", false), "ketex 1", "1h", "long", false);
    const raw = serializeEngineGates(gates, sides, tfSides);
    assert.equal(raw.includes("true"), false);

    const parsedGates = parseEngineGates(raw);
    const parsedSides = parseSideGates(raw);
    const parsedTfSides = parseTfSideGates(raw);

    assert.equal(isEngineOn(parsedGates, "fractal limit 1.15R", "4h"), false);
    assert.equal(isEngineOn(parsedGates, "رنجعلی_سنجاقک", "15m"), true);
    assert.equal(isSideOn(parsedSides, "range", "long", "15m", parsedTfSides), false);
    assert.equal(isSideOn(parsedSides, "رنجعلی_سنجاقک", "short", "15m", parsedTfSides), false);
    assert.equal(isSideOn(parsedSides, "رنجعلی_سنجاقک", "long", "15m", parsedTfSides), true);
    assert.equal(isSideOn(parsedSides, "رنجعلی_سنجاقک", "short", "5m", parsedTfSides), true);
    assert.equal(isSideOn(parsedSides, "ketex 1", "long", "1h", parsedTfSides), false);

    const junk = parseTfSideGates(
      '{"_tfSides":{"NOPE":{"15m":{"short":false}},"رنجعلی_سنجاقک":{"9m":{"short":false},"15m":{"short":false,"long":"bad"}}}}',
    );
    assert.equal(isSideOn({}, "رنجعلی_سنجاقک", "short", "15m", junk), false);
    assert.equal(isSideOn({}, "رنجعلی_سنجاقک", "long", "15m", junk), true);
    assert.equal(isSideOn({}, "NOPE", "short", "15m", junk), true);
  });

  it("parses margin_mode with safe defaults", () => {
    assert.equal(parseMarginMode(null), "cross");
    assert.equal(parseMarginMode("cross"), "cross");
    assert.equal(parseMarginMode("isolated"), "isolated");
    assert.equal(parseMarginMode("weird"), "cross");
  });

  it("manages per-timeframe profiles for عن ورژن 7 and range only, with compact serialization", () => {
    assert.ok(engineProfileOptions("عن ورژن 7")?.length === 4);
    assert.ok(engineProfileOptions("range")?.length === 3);
    assert.equal(engineProfileOptions("ketex 1"), null);

    assert.equal(getEngineProfile({}, "عن ورژن 7", "5m"), "sniper90plus");
    assert.equal(getEngineProfile({}, "range", "15m"), "auto");
    assert.equal(getEngineProfile({}, "ketex 2", "1h"), undefined);

    let profs = setEngineProfile({}, "عن ورژن 7", "15m", "balanced");
    profs = setEngineProfile(profs, "range", "5m", "balanced");
    profs = setEngineProfile(profs, "range", "1h", "sniper");
    // Setting back to default compacts it out
    profs = setEngineProfile(profs, "عن ورژن 7", "5m", "sniper90plus");

    const raw = serializeEngineGates({}, {}, {}, profs, {});
    const parsedProfs = parseEngineProfiles(raw);
    assert.equal(getEngineProfile(parsedProfs, "عن ورژن 7", "15m"), "balanced");
    assert.equal(getEngineProfile(parsedProfs, "عن ورژن 7", "5m"), "sniper90plus");
    assert.equal(getEngineProfile(parsedProfs, "range", "5m"), "balanced");
    assert.equal(getEngineProfile(parsedProfs, "range", "1h"), "sniper");
    assert.equal(getEngineProfile(parsedProfs, "range", "4h"), "auto");
    // Ensure profiles don't pollute gate mutes
    assert.equal(isEngineOn(parseEngineGates(raw), "عن ورژن 7", "15m"), true);

    const junk = parseEngineProfiles(
      '{"_profiles":{"ketex 1":{"5m":"sniper"},"range":{"9m":"sniper","1h":"invalid","4h":"sniper"},"عن ورژن 7":{"15m":"aggressive"}}}',
    );
    assert.equal(getEngineProfile(junk, "range", "4h"), "sniper");
    assert.equal(getEngineProfile(junk, "range", "1h"), "auto");
    assert.equal(getEngineProfile(junk, "عن ورژن 7", "15m"), "aggressive");
  });

  it("enforces per-engine min/max Market Cap bounds and round-trips cleanly", () => {
    let caps = setEngineCapRange({}, "ketex 1", { minCapUsd: 100e6, maxCapUsd: 2000e6 });
    caps = setEngineCapRange(caps, "range", { maxCapUsd: 500e6 });
    caps = setEngineCapRange(caps, "عن ورژن 7", { minCapUsd: 300e6 });

    const raw = serializeEngineGates({}, {}, {}, {}, caps);
    const parsedCaps = parseEngineCaps(raw);
    assert.deepEqual(getEngineCapRange(parsedCaps, "ketex 1"), { minCapUsd: 100e6, maxCapUsd: 2000e6 });
    assert.deepEqual(getEngineCapRange(parsedCaps, "range"), { minCapUsd: 0, maxCapUsd: 500e6 });
    assert.deepEqual(getEngineCapRange(parsedCaps, "عن ورژن 7"), { minCapUsd: 300e6, maxCapUsd: 0 });
    assert.deepEqual(getEngineCapRange(parsedCaps, "ketex 2"), { minCapUsd: 0, maxCapUsd: 0 });

    assert.equal(isEngineCapAllowed(parsedCaps, "ketex 1", 50e6, true), false);
    assert.equal(isEngineCapAllowed(parsedCaps, "ketex 1", 100e6, true), true);
    assert.equal(isEngineCapAllowed(parsedCaps, "ketex 1", 2000e6, true), true);
    assert.equal(isEngineCapAllowed(parsedCaps, "ketex 1", 2500e6, true), false);
    assert.equal(isEngineCapAllowed(parsedCaps, "ketex 1", 0, true), false);
    assert.equal(isEngineCapAllowed(parsedCaps, "range", 600e6, true), false);
    assert.equal(isEngineCapAllowed(parsedCaps, "range", 250e6, true), true);
    assert.equal(isEngineCapAllowed(parsedCaps, "ketex 2", 50e6, true), true);
    // When no coin in universe has cap data, filters degrade safely to allow scanning
    assert.equal(isEngineCapAllowed(parsedCaps, "ketex 1", 0, false), true);
  });
});
