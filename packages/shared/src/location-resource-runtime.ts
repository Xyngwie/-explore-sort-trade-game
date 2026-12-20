/**
 * In-memory location-resource session (docs/LOCATION_RESOURCE_V0.md §2).
 * Coordinates exist only for the acquire call, then are dropped.
 * Nothing here writes localStorage, sessionStorage, IndexedDB, or the URL.
 */
import { requestBrowserGeolocation, type GeoResult } from "./geolocation";
import {
  modifiersFromSurroundingCounts,
  neutralLocationResourceModifiers,
  serializedLooksLikeLocationLeak,
  type LocationResourceModifiers,
  type SurroundingCounts,
} from "./location-resource";
import {
  fetchSurroundingCounts,
  type SurroundingQueryResult,
} from "./location-surroundings";

export type LocationResourceStatus =
  | "idle"
  | "locating"
  | "querying"
  | "ready"
  | "denied"
  | "unsupported"
  | "timeout"
  | "network"
  | "rate_limited";

export type LocationResourceSession = {
  status: LocationResourceStatus;
  modifiers: LocationResourceModifiers;
};

export type LocationAcquireDeps = {
  requestGeo?: () => Promise<GeoResult>;
  fetchCounts?: (latitude: number, longitude: number) => Promise<SurroundingQueryResult>;
  onProgress?: (session: LocationResourceSession) => void;
};

const IDLE: LocationResourceSession = {
  status: "idle",
  modifiers: neutralLocationResourceModifiers(),
};

let session: LocationResourceSession = { ...IDLE, modifiers: neutralLocationResourceModifiers() };
let acquireSerial = 0;

export function getLocationResourceSession(): LocationResourceSession {
  return session;
}

export function getLocationResourceModifiers(): LocationResourceModifiers {
  return session.modifiers;
}

export function resetLocationResourceSession(): void {
  acquireSerial += 1;
  session = { status: "idle", modifiers: neutralLocationResourceModifiers() };
}

function setSession(next: LocationResourceSession, onProgress?: (s: LocationResourceSession) => void): void {
  session = next;
  onProgress?.(session);
}

function fallbackStatus(reason: string): LocationResourceStatus {
  if (reason === "permission_denied") return "denied";
  if (reason === "unsupported") return "unsupported";
  if (reason === "timeout") return "timeout";
  if (reason === "rate_limited") return "rate_limited";
  return "network";
}

/**
 * One-shot acquire. On any failure, modifiers stay / return to 1.0x.
 * The returned session never contains coordinates.
 */
export async function acquireLocationResourceModifiers(
  deps: LocationAcquireDeps = {},
): Promise<LocationResourceSession> {
  const serial = ++acquireSerial;
  const requestGeo = deps.requestGeo ?? (() => requestBrowserGeolocation({ enableHighAccuracy: false, timeoutMs: 10_000, maximumAgeMs: 0 }));
  const fetchCounts = deps.fetchCounts ?? ((lat, lon) => fetchSurroundingCounts(lat, lon));

  setSession({ status: "locating", modifiers: neutralLocationResourceModifiers() }, deps.onProgress);

  let geo: GeoResult;
  try {
    geo = await requestGeo();
  } catch {
    if (serial !== acquireSerial) return session;
    setSession({ status: "network", modifiers: neutralLocationResourceModifiers() }, deps.onProgress);
    return session;
  }
  if (serial !== acquireSerial) return session;

  if (!geo.ok) {
    setSession({
      status: fallbackStatus(geo.reason),
      modifiers: neutralLocationResourceModifiers(),
    }, deps.onProgress);
    return session;
  }

  let latitude = geo.fix.latitude;
  let longitude = geo.fix.longitude;
  geo = { ok: false, permission: "unavailable", reason: "unknown", message: "discarded" };

  setSession({ status: "querying", modifiers: neutralLocationResourceModifiers() }, deps.onProgress);

  let queried: SurroundingQueryResult;
  try {
    queried = await fetchCounts(latitude, longitude);
  } catch {
    queried = { ok: false, reason: "network" };
  } finally {
    latitude = 0;
    longitude = 0;
  }
  if (serial !== acquireSerial) return session;

  if (!queried.ok) {
    setSession({
      status: fallbackStatus(queried.reason),
      modifiers: neutralLocationResourceModifiers(),
    }, deps.onProgress);
    return session;
  }

  const counts: SurroundingCounts = queried.counts;
  setSession({
    status: "ready",
    modifiers: modifiersFromSurroundingCounts(counts),
  }, deps.onProgress);
  return session;
}

/** Test helper: session JSON must never look like a coordinate dump. */
export function locationResourceSessionJson(): string {
  return JSON.stringify(session);
}

export function locationResourceSessionLooksClean(): boolean {
  return !serializedLooksLikeLocationLeak(locationResourceSessionJson());
}
