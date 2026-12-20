/** Location resource modifiers: counts → muls, fallback, no persistence. docs/LOCATION_RESOURCE_V0.md */
import assert from "node:assert/strict";
import {
  LOCATION_MUL_MAX,
  LOCATION_MUL_MIN,
  acquireLocationResourceModifiers,
  applyLocationYieldMultipliers,
  areaTendencyFromCounts,
  buildSurroundingCountQuery,
  fetchSurroundingCounts,
  getLocationResourceModifiers,
  getLocationResourceSession,
  locationMulFromScore,
  locationResourceSessionJson,
  locationResourceSessionLooksClean,
  modifiersFromSurroundingCounts,
  neutralLocationResourceModifiers,
  parseOverpassCountResponse,
  resetLocationResourceSession,
  scaledStockFromContainers,
  serializedLooksLikeLocationLeak,
  stockFromContainers,
} from "./index";

resetLocationResourceSession();
assert.deepEqual(getLocationResourceModifiers(), neutralLocationResourceModifiers());
assert.equal(scaledStockFromContainers(2, 1), stockFromContainers(2));
assert.deepEqual(applyLocationYieldMultipliers({ ammo: 10, armor: 4, power: 3, junk: 2 }), {
  ammo: 10, armor: 4, power: 3, junk: 2,
});

// --- pure conversion -------------------------------------------------------
assert.equal(locationMulFromScore(0), LOCATION_MUL_MIN + 0.05); // 1+(0-0.25)*0.4 = 0.90
assert.equal(locationMulFromScore(0.25), 1);
assert.equal(locationMulFromScore(1), 1.3);
assert.equal(locationMulFromScore(99), 1.3);
assert.ok(locationMulFromScore(-1) >= LOCATION_MUL_MIN);
assert.ok(locationMulFromScore(2) <= LOCATION_MUL_MAX);

const empty = modifiersFromSurroundingCounts({ stations: 0, industrial: 0, commercial: 0, nature: 0 });
assert.deepEqual(empty, neutralLocationResourceModifiers(), "all-zero counts stay neutral");

const stationHeavy = modifiersFromSurroundingCounts({ stations: 12, industrial: 0, commercial: 2, nature: 0 });
assert.equal(stationHeavy.tendency, "駅前エリア");
assert.ok(stationHeavy.containerStockMul > 1);
assert.ok(stationHeavy.ammoMul > 1);
assert.ok(stationHeavy.containerStockMul <= LOCATION_MUL_MAX);
assert.ok(stationHeavy.ammoMul <= LOCATION_MUL_MAX);

const industrial = modifiersFromSurroundingCounts({ stations: 0, industrial: 20, commercial: 0, nature: 0 });
assert.equal(industrial.tendency, "工業寄り");
assert.ok(industrial.armorMul > 1);
assert.ok(industrial.junkMul > 1);
assert.equal(industrial.armorMul, industrial.junkMul);

const nature = modifiersFromSurroundingCounts({ stations: 0, industrial: 0, commercial: 0, nature: 16 });
assert.equal(nature.tendency, "郊外エリア");
assert.ok(nature.powerMul > 1);

const commercial = modifiersFromSurroundingCounts({ stations: 1, industrial: 0, commercial: 20, nature: 0 });
assert.equal(commercial.tendency, "商業エリア");

assert.equal(areaTendencyFromCounts({ stations: 3, industrial: 4, commercial: 4, nature: 3 }), "混合エリア");

assert.equal(scaledStockFromContainers(0, 1.35), 0);
assert.equal(scaledStockFromContainers(2, 1.2), Math.round(50 * 1.2));
assert.deepEqual(
  applyLocationYieldMultipliers({ ammo: 10, armor: 10, power: 10, junk: 10 }, industrial),
  {
    ammo: Math.floor(10 * industrial.ammoMul),
    armor: Math.floor(10 * industrial.armorMul),
    power: Math.floor(10 * industrial.powerMul),
    junk: Math.floor(10 * industrial.junkMul),
  },
);

const q = buildSurroundingCountQuery(35.681236, 139.767125);
assert.match(q, /out count;/);
assert.match(q, /around:1500,35\.681236,139\.767125/);
assert.equal((q.match(/out count;/g) ?? []).length, 4);
assert.doesNotMatch(q, /out tags|out body|out geom/);

const parsed = parseOverpassCountResponse({
  elements: [
    { type: "count", tags: { total: "5" } },
    { type: "count", tags: { nodes: "1", ways: "2", relations: "0" } },
    { type: "node", lat: 35.68, lon: 139.76, tags: { name: "東京", railway: "station" } },
    { type: "count", tags: { total: "7" } },
    { type: "count", tags: { total: "4" } },
  ],
});
assert.deepEqual(parsed, { stations: 5, industrial: 3, commercial: 7, nature: 4 });
assert.equal(parseOverpassCountResponse({ elements: [{ type: "node", tags: { name: "秘密の駅" } }] }), null);

// --- fetch fallbacks -------------------------------------------------------
{
  const timeout = await fetchSurroundingCounts(1, 2, {
    timeoutMs: 20,
    fetchFn: (_url, init) => new Promise((_, reject) => {
      init.signal?.addEventListener("abort", () => {
        const err = new Error("aborted");
        err.name = "AbortError";
        reject(err);
      });
    }),
  });
  assert.deepEqual(timeout, { ok: false, reason: "timeout" });
}
{
  const limited = await fetchSurroundingCounts(1, 2, {
    fetchFn: async () => ({ ok: false, status: 429, json: async () => ({}) }),
  });
  assert.deepEqual(limited, { ok: false, reason: "rate_limited" });
}
{
  const net = await fetchSurroundingCounts(1, 2, {
    fetchFn: async () => { throw new Error("offline"); },
  });
  assert.deepEqual(net, { ok: false, reason: "network" });
}
{
  const seen: string[] = [];
  const fallback = await fetchSurroundingCounts(1, 2, {
    endpoints: ["https://example.invalid/overpass", "https://example.invalid/fallback"],
    fetchFn: async (url) => {
      seen.push(url);
      if (url.endsWith("/overpass")) return { ok: false, status: 502, json: async () => ({}) };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          elements: [
            { type: "count", tags: { total: "4" } },
            { type: "count", tags: { total: "1" } },
            { type: "count", tags: { total: "2" } },
            { type: "count", tags: { total: "3" } },
          ],
        }),
      };
    },
  });
  assert.deepEqual(seen, ["https://example.invalid/overpass", "https://example.invalid/fallback"]);
  assert.deepEqual(fallback, { ok: true, counts: { stations: 4, industrial: 1, commercial: 2, nature: 3 } });
}

// --- acquire pipeline: fallback + no persistence ---------------------------
class MemStore {
  data = new Map<string, string>();
  writes = 0;
  getItem(k: string) { return this.data.has(k) ? this.data.get(k)! : null; }
  setItem(k: string, v: string) { this.writes += 1; this.data.set(k, String(v)); }
  removeItem(k: string) { this.data.delete(k); }
  snapshot() { return JSON.stringify([...this.data.entries()]); }
}

const local = new MemStore();
const sess = new MemStore();
local.setItem("hub", "keep");
sess.setItem("flag", "keep");
const writesBefore = local.writes + sess.writes;

resetLocationResourceSession();
const denied = await acquireLocationResourceModifiers({
  requestGeo: async () => ({ ok: false, permission: "denied", reason: "permission_denied", message: "no" }),
});
assert.equal(denied.status, "denied");
assert.deepEqual(denied.modifiers, neutralLocationResourceModifiers());

const unsupported = await acquireLocationResourceModifiers({
  requestGeo: async () => ({ ok: false, permission: "unsupported", reason: "unsupported", message: "no" }),
});
assert.equal(unsupported.status, "unsupported");
assert.equal(unsupported.modifiers.ammoMul, 1);

const geoTimeout = await acquireLocationResourceModifiers({
  requestGeo: async () => ({ ok: false, permission: "unavailable", reason: "timeout", message: "late" }),
});
assert.equal(geoTimeout.status, "timeout");

const overpassFail = await acquireLocationResourceModifiers({
  requestGeo: async () => ({
    ok: true,
    permission: "granted",
    fix: {
      latitude: 35.681236,
      longitude: 139.767125,
      accuracyMeters: 10,
      altitudeMeters: null,
      headingDegrees: null,
      speedMps: null,
      timestamp: 1,
    },
  }),
  fetchCounts: async () => ({ ok: false, reason: "rate_limited" }),
});
assert.equal(overpassFail.status, "rate_limited");
assert.equal(overpassFail.modifiers.containerStockMul, 1);

const ok = await acquireLocationResourceModifiers({
  requestGeo: async () => ({
    ok: true,
    permission: "granted",
    fix: {
      latitude: 35.681236,
      longitude: 139.767125,
      accuracyMeters: 10,
      altitudeMeters: null,
      headingDegrees: null,
      speedMps: null,
      timestamp: 1,
    },
  }),
  fetchCounts: async (lat, lon) => {
    assert.equal(lat, 35.681236);
    assert.equal(lon, 139.767125);
    return { ok: true, counts: { stations: 10, industrial: 1, commercial: 3, nature: 0 } };
  },
});
assert.equal(ok.status, "ready");
assert.equal(ok.modifiers.tendency, "駅前エリア");
assert.ok(ok.modifiers.ammoMul > 1);
assert.equal(locationResourceSessionLooksClean(), true);
assert.equal(serializedLooksLikeLocationLeak(locationResourceSessionJson()), false);
assert.doesNotMatch(locationResourceSessionJson(), /35\.681236|139\.767125|東京|station/);
assert.equal(getLocationResourceSession().status, "ready");

assert.equal(local.writes + sess.writes, writesBefore, "acquire must not write storage");
assert.equal(local.snapshot().includes("35.681236"), false);
assert.equal(sess.snapshot().includes("139.767125"), false);
assert.equal(local.getItem("hub"), "keep");
assert.equal(sess.getItem("flag"), "keep");

resetLocationResourceSession();
assert.equal(getLocationResourceSession().status, "idle");
assert.deepEqual(getLocationResourceModifiers(), neutralLocationResourceModifiers());

console.log("location-resource selftest: ok");
