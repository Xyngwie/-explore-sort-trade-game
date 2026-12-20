/**
 * Surrounding OSM counts via Overpass (docs/LOCATION_RESOURCE_V0.md §3).
 * The query asks for counts only. Callers must drop coordinates after this returns.
 */
import {
  EMPTY_SURROUNDING_COUNTS,
  normalizeSurroundingCounts,
  type SurroundingCounts,
} from "./location-resource";

export const OVERPASS_ENDPOINT = "https://overpass.openstreetmap.fr/api/interpreter";
export const OVERPASS_FALLBACK_ENDPOINTS = [
  "https://overpass.openstreetmap.fr/api/interpreter",
  "https://overpass-api.de/api/interpreter",
] as const;
export const SURROUNDING_RADIUS_M = 1500;
export const OVERPASS_TIMEOUT_MS = 5000;
export const OVERPASS_USER_AGENT = "WRECKLINE/0.0 (location-resource-v0; counts only)";

export type SurroundingQueryFailure =
  | "timeout"
  | "network"
  | "rate_limited"
  | "bad_response";

export type SurroundingQueryResult =
  | { ok: true; counts: SurroundingCounts }
  | { ok: false; reason: SurroundingQueryFailure };

function finiteCoord(n: number): boolean {
  return Number.isFinite(n);
}

/** Overpass QL: four count statements, no names or tag dumps. */
export function buildSurroundingCountQuery(
  latitude: number,
  longitude: number,
  radiusM: number = SURROUNDING_RADIUS_M,
): string {
  if (!finiteCoord(latitude) || !finiteCoord(longitude)) {
    throw new Error("invalid_query_origin");
  }
  const r = Math.max(1, Math.floor(radiusM));
  const around = `(around:${r},${latitude},${longitude})`;
  return [
    `[out:json][timeout:5];`,
    `nwr["railway"~"^(station|halt|subway_entrance)$"]${around};`,
    `out count;`,
    `(`,
    `  nwr["landuse"="industrial"]${around};`,
    `  nwr["building"~"^(industrial|warehouse|factory)$"]${around};`,
    `);`,
    `out count;`,
    `(`,
    `  nwr["landuse"~"^(commercial|retail)$"]${around};`,
    `  nwr["building"~"^(commercial|office|retail)$"]${around};`,
    `);`,
    `out count;`,
    `(`,
    `  nwr["landuse"~"^(forest|farmland|meadow|orchard)$"]${around};`,
    `  nwr["natural"~"^(wood|water)$"]${around};`,
    `);`,
    `out count;`,
  ].join("\n");
}

function countTotal(el: unknown): number | null {
  if (!el || typeof el !== "object") return null;
  const tags = (el as { tags?: Record<string, unknown> }).tags;
  if (!tags) return null;
  const total = Number(tags.total);
  if (Number.isFinite(total) && total >= 0) return Math.floor(total);
  const nodes = Number(tags.nodes ?? 0);
  const ways = Number(tags.ways ?? 0);
  const rels = Number(tags.relations ?? 0);
  const sum = nodes + ways + rels;
  return Number.isFinite(sum) && sum >= 0 ? Math.floor(sum) : null;
}

/** Read the four `out count` rows. Extra named features are ignored and not kept. */
export function parseOverpassCountResponse(body: unknown): SurroundingCounts | null {
  if (!body || typeof body !== "object") return null;
  const elements = (body as { elements?: unknown }).elements;
  if (!Array.isArray(elements)) return null;
  const totals: number[] = [];
  for (const el of elements) {
    if (!el || typeof el !== "object") continue;
    if ((el as { type?: unknown }).type !== "count") continue;
    const n = countTotal(el);
    if (n == null) return null;
    totals.push(n);
  }
  if (totals.length < 4) return null;
  return normalizeSurroundingCounts({
    stations: totals[0],
    industrial: totals[1],
    commercial: totals[2],
    nature: totals[3],
  });
}

export type OverpassFetch = (
  input: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

async function fetchSurroundingCountsOnce(
  query: string,
  endpoint: string,
  fetchFn: OverpassFetch,
  timeoutMs: number,
): Promise<SurroundingQueryResult> {
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = setTimeout(() => ctrl?.abort(), timeoutMs);
  try {
    const res = await fetchFn(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
        Accept: "application/json",
        "User-Agent": OVERPASS_USER_AGENT,
      },
      body: `data=${encodeURIComponent(query)}`,
      signal: ctrl?.signal,
    });
    if (res.status === 429) return { ok: false, reason: "rate_limited" };
    if (!res.ok) return { ok: false, reason: "network" };
    const json = await res.json();
    const counts = parseOverpassCountResponse(json);
    if (!counts) return { ok: false, reason: "bad_response" };
    return { ok: true, counts };
  } catch (err) {
    const name = err && typeof err === "object" && "name" in err ? String((err as { name: unknown }).name) : "";
    if (name === "AbortError") return { ok: false, reason: "timeout" };
    return { ok: false, reason: "network" };
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchSurroundingCounts(
  latitude: number,
  longitude: number,
  opts: {
    fetchFn?: OverpassFetch;
    timeoutMs?: number;
    endpoint?: string;
    endpoints?: readonly string[];
    radiusM?: number;
  } = {},
): Promise<SurroundingQueryResult> {
  const timeoutMs = opts.timeoutMs ?? OVERPASS_TIMEOUT_MS;
  const fetchFn = opts.fetchFn ?? (globalThis.fetch as OverpassFetch | undefined);
  if (!fetchFn) return { ok: false, reason: "network" };

  let query: string;
  try {
    query = buildSurroundingCountQuery(latitude, longitude, opts.radiusM ?? SURROUNDING_RADIUS_M);
  } catch {
    return { ok: false, reason: "bad_response" };
  }

  const endpoints = opts.endpoint
    ? [opts.endpoint]
    : (opts.endpoints ?? OVERPASS_FALLBACK_ENDPOINTS);
  let last: SurroundingQueryResult = { ok: false, reason: "network" };
  try {
    for (const endpoint of endpoints) {
      last = await fetchSurroundingCountsOnce(query, endpoint, fetchFn, timeoutMs);
      if (last.ok) return last;
      if (last.reason === "rate_limited") return last;
    }
    return last;
  } finally {
    query = "";
  }
}

export function emptySurroundingCounts(): SurroundingCounts {
  return { ...EMPTY_SURROUNDING_COUNTS };
}
