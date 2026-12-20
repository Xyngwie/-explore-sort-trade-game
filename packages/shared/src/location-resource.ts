/**
 * Location → resource modifiers (docs/LOCATION_RESOURCE_V0.md).
 * Pure functions only: surrounding counts in, abstract tendency + multipliers out.
 * Coordinates never enter this module.
 */
import { stockFromContainers } from "./expedition";
import { RESOURCE_IDS, compactYieldBag, type YieldBag } from "./sort-yield";

export const LOCATION_MUL_MIN = 0.85;
export const LOCATION_MUL_MAX = 1.35;
export const LOCATION_SCORE_BASELINE = 0.25;
export const LOCATION_SCORE_SPAN = 0.4;

export const LOCATION_COUNT_CAPS = {
  stations: 8,
  industrial: 12,
  commercial: 12,
  nature: 10,
} as const;

export type SurroundingCounts = {
  stations: number;
  industrial: number;
  commercial: number;
  nature: number;
};

export type AreaTendencyJa =
  | "標準"
  | "駅前エリア"
  | "工業寄り"
  | "商業エリア"
  | "郊外エリア"
  | "混合エリア";

export type LocationResourceModifiers = {
  source: "neutral" | "location";
  tendency: AreaTendencyJa;
  containerStockMul: number;
  ammoMul: number;
  armorMul: number;
  powerMul: number;
  junkMul: number;
};

export const EMPTY_SURROUNDING_COUNTS: SurroundingCounts = {
  stations: 0,
  industrial: 0,
  commercial: 0,
  nature: 0,
};

export function clampLocationMul(n: number): number {
  if (!Number.isFinite(n)) return 1;
  return Math.min(LOCATION_MUL_MAX, Math.max(LOCATION_MUL_MIN, n));
}

export function neutralLocationResourceModifiers(): LocationResourceModifiers {
  return {
    source: "neutral",
    tendency: "標準",
    containerStockMul: 1,
    ammoMul: 1,
    armorMul: 1,
    powerMul: 1,
    junkMul: 1,
  };
}

function nonNegCount(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.floor(n));
}

export function normalizeSurroundingCounts(raw: Partial<SurroundingCounts> | null | undefined): SurroundingCounts {
  return {
    stations: nonNegCount(raw?.stations ?? 0),
    industrial: nonNegCount(raw?.industrial ?? 0),
    commercial: nonNegCount(raw?.commercial ?? 0),
    nature: nonNegCount(raw?.nature ?? 0),
  };
}

export function surroundingScore(count: number, cap: number): number {
  const c = nonNegCount(count);
  const k = cap > 0 ? cap : 1;
  return Math.min(1, c / k);
}

export function locationMulFromScore(score: number): number {
  const s = Number.isFinite(score) ? Math.min(1, Math.max(0, score)) : 0;
  return clampLocationMul(1 + (s - LOCATION_SCORE_BASELINE) * LOCATION_SCORE_SPAN);
}

export function surroundingScores(counts: SurroundingCounts): {
  stationScore: number;
  industrialScore: number;
  commercialScore: number;
  natureScore: number;
} {
  const c = normalizeSurroundingCounts(counts);
  return {
    stationScore: surroundingScore(c.stations, LOCATION_COUNT_CAPS.stations),
    industrialScore: surroundingScore(c.industrial, LOCATION_COUNT_CAPS.industrial),
    commercialScore: surroundingScore(c.commercial, LOCATION_COUNT_CAPS.commercial),
    natureScore: surroundingScore(c.nature, LOCATION_COUNT_CAPS.nature),
  };
}

export function areaTendencyFromCounts(counts: SurroundingCounts): AreaTendencyJa {
  const c = normalizeSurroundingCounts(counts);
  if (c.stations + c.industrial + c.commercial + c.nature === 0) return "標準";
  const s = surroundingScores(c);
  const ranked: Array<{ key: "station" | "industrial" | "commercial" | "nature"; score: number }> = [
    { key: "station", score: s.stationScore },
    { key: "industrial", score: s.industrialScore },
    { key: "commercial", score: s.commercialScore },
    { key: "nature", score: s.natureScore },
  ];
  ranked.sort((a, b) => b.score - a.score);
  const top = ranked[0]!;
  if (top.score < 0.2) return "標準";
  if (top.key === "station" && top.score >= 0.45) return "駅前エリア";
  if (top.key === "industrial" && top.score >= 0.4) return "工業寄り";
  if (top.key === "commercial" && top.score >= 0.4) return "商業エリア";
  if (top.key === "nature" && top.score >= 0.4) return "郊外エリア";
  return "混合エリア";
}

/** Mock or live counts → abstract tendency and resource multipliers. */
export function modifiersFromSurroundingCounts(
  counts: Partial<SurroundingCounts> | null | undefined,
): LocationResourceModifiers {
  const c = normalizeSurroundingCounts(counts);
  if (c.stations + c.industrial + c.commercial + c.nature === 0) {
    return neutralLocationResourceModifiers();
  }
  const s = surroundingScores(c);
  const logistics = 0.6 * s.stationScore + 0.4 * s.commercialScore;
  const commerce = 0.5 * s.stationScore + 0.5 * s.commercialScore;
  return {
    source: "location",
    tendency: areaTendencyFromCounts(c),
    containerStockMul: locationMulFromScore(logistics),
    ammoMul: locationMulFromScore(commerce),
    armorMul: locationMulFromScore(s.industrialScore),
    junkMul: locationMulFromScore(s.industrialScore),
    powerMul: locationMulFromScore(s.natureScore),
  };
}

export function scaledStockFromContainers(containers: number, mul: number = 1): number {
  const base = stockFromContainers(containers);
  if (base <= 0) return 0;
  const m = Number.isFinite(mul) ? mul : 1;
  if (m === 1) return base;
  return Math.max(1, Math.round(base * clampLocationMul(m)));
}

export function applyLocationYieldMultipliers(
  bag: YieldBag,
  mods: LocationResourceModifiers = neutralLocationResourceModifiers(),
): YieldBag {
  const muls: Record<(typeof RESOURCE_IDS)[number], number> = {
    ammo: mods.ammoMul,
    armor: mods.armorMul,
    power: mods.powerMul,
    junk: mods.junkMul,
  };
  const out: YieldBag = {};
  for (const id of RESOURCE_IDS) {
    const n = Math.max(0, Math.floor(bag[id] ?? 0));
    const mul = Number.isFinite(muls[id]) ? muls[id] : 1;
    const scaled = mul === 1 ? n : Math.floor(n * clampLocationMul(mul));
    if (scaled > 0) out[id] = scaled;
  }
  return compactYieldBag(out);
}

export function formatLocationMul(mul: number): string {
  const n = Number.isFinite(mul) ? mul : 1;
  return `${n.toFixed(2)}x`;
}

/** True when a serialized blob looks like it still holds coordinates or place names keys. */
export function serializedLooksLikeLocationLeak(raw: string): boolean {
  return /latitude|longitude|lat["']?\s*:|lon["']?\s*:|coords|geolocation|overpass|around:\s*\d/i.test(raw);
}
