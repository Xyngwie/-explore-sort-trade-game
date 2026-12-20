import { validBarricadeCheckpoint } from "./barricades";
import { settleReturnedShields } from "./shieldReturn";
import { fieldCellReport } from "./fieldPersistence";
import { backfillEnemyState, backfillSplitSupplies } from "./enemyBehavior";
import { backfillEnemyIdentities } from "./enemyIdentity";
/**
 * Sortie / result snapshots for the one shared checkpoint key.
 * Enemies, bullets, and terrain (cover) are omitted from an operation result.
 */
import { MECH_BATTERY_DEFAULT_CAPACITY } from "@estg/shared";
import type { World } from "./types";
import { backfillCircuitPlayState, type CircuitPlayState } from "./circuitPlay";
import { fieldRectOf } from "./fieldBounds";

/** Wide-map fogSeen is one entry per seen cell. A large opening writes 100k+ keys and the play-log journal then exceeds the browser storage quota. Pack equal-time runs; restore expands them. Old checkpoints keep the object form. */
function packFogSeen(seen: Record<string, number> | undefined): unknown {
  if (!seen) return seen;
  const ids = Object.keys(seen).map(Number).filter((n) => Number.isInteger(n) && n >= 0).sort((a, b) => a - b);
  const runs: number[] = [];
  for (const id of ids) {
    const t = seen[String(id)]!;
    const n = runs.length;
    if (n >= 3 && runs[n - 3]! + runs[n - 2]! === id && runs[n - 1] === t) runs[n - 2]! += 1;
    else runs.push(id, 1, t);
  }
  return { v: 1, runs };
}

function unpackFogSeen(raw: unknown, limit: number): Record<string, number> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const pack = raw as { v?: unknown; runs?: unknown };
  if (pack.v !== 1 || !Array.isArray(pack.runs)) return null;
  const out: Record<string, number> = {};
  const runs = pack.runs;
  for (let i = 0; i + 2 < runs.length; i += 3) {
    const start = runs[i], count = runs[i + 1], t = runs[i + 2];
    if (!Number.isInteger(start) || !Number.isInteger(count) || typeof t !== "number" || start < 0 || count <= 0) continue;
    const end = Math.min(limit, start + count);
    for (let id = start; id < end; id++) out[String(id)] = t;
  }
  return out;
}

function packWorldFog(copy: World): void {
  const intel = copy.squadIntel;
  if (!intel?.fogSeen || typeof intel.fogSeen !== "object" || Array.isArray(intel.fogSeen)) return;
  if ((intel.fogSeen as { v?: unknown }).v === 1) return;
  intel.fogSeen = packFogSeen(intel.fogSeen) as Record<string, number>;
}

export function snapshotSortieWorld(world: World): unknown {
  const copy = JSON.parse(JSON.stringify(world)) as World;
  delete copy.sfx; // pending effects are this frame's, not part of the sortie
  packWorldFog(copy);
  return copy as unknown;
}

export function snapshotResultWorld(world: World): unknown {
  const copy = JSON.parse(JSON.stringify(world)) as World;
  copy.fieldReturnReport = fieldCellReport(world);
  copy.enemies = [];
  // Recovered enemy identities survive the result checkpoint for a refused-write retry.
  copy.recoveredEnemyUnits = world.recoveredEnemyUnits ?? [];
  copy.bullets = [];
  copy.coverObjects = [];
  copy.phase = "result";
  packWorldFog(copy);
  return copy;
}

export function worldFromCheckpointBody(body: unknown): World | null {
  if (!body || typeof body !== "object") return null;
  const world = body as World;
  if (!world.leader || !world.balance) return null;
  if (world.phase !== "briefing" && world.phase !== "sortie" && world.phase !== "result") {
    return null;
  }
  world.wingmen = world.wingmen ?? [];
  world.enemies = world.enemies ?? [];
  const packed = world.squadIntel?.fogSeen;
  if (packed && typeof packed === "object" && (packed as { v?: unknown }).v === 1) {
    const rect = fieldRectOf(world.balance);
    const cell = world.balance.fogCell || 40;
    const cols = Math.max(1, Math.ceil((rect.maxX - rect.minX) / cell));
    const rows = Math.max(1, Math.ceil((rect.maxY - rect.minY) / cell));
    const expanded = unpackFogSeen(packed, cols * rows);
    if (expanded) world.squadIntel!.fogSeen = expanded;
  }
  world.containers = world.containers ?? [];
  world.bullets = world.bullets ?? [];
  world.logs = world.logs ?? [];
  world.friendlyFire ??= { count: 0, byShooter: {} };
  // Enemy PR1: an old checkpoint has enemies without identity data.
  backfillEnemyIdentities(world);
  backfillEnemyState(world);
  backfillSplitSupplies(world); // 10/17: combined supply drops → ammo + power side by side
  // #270: JSON turns the circuit fog Uint8Array into a plain object; rebuild it.
  const play = world.circuitPlay as { fogOpen?: unknown } | undefined;
  if (play && play.fogOpen != null && !(play.fogOpen instanceof Uint8Array)) {
    const raw = play.fogOpen;
    const vals = Array.isArray(raw)
      ? raw
      : typeof raw === "object"
        ? Object.keys(raw as object)
            .sort((x, y) => Number(x) - Number(y))
            .map((k) => (raw as Record<string, unknown>)[k])
        : [];
    play.fogOpen = Uint8Array.from(vals.map((v) => (v ? 1 : 0)));
  }
  // PR-B: fill the release-scale / wing-move state a pre-PR-B checkpoint lacks.
  backfillCircuitPlayState(world.circuitPlay as Partial<CircuitPlayState> | undefined);
  restorePreBoostBattery(world);
  if(!validBarricadeCheckpoint(world))return null;
  if(world.phase==="result")settleReturnedShields(world);
  return world;
}

/**
 * fix/circuit-ammo-activity-refill: a checkpoint written before the fix holds
 * the circuit-boosted battery capacity in world.mechBattery (syncCaps used to
 * write it). Put the pre-boost value back (circuitPlay.baseBattery) so the
 * return does not save the boost; an over-300 value from a save that was
 * already inflated goes back to 300 (same one-time repair as HubSave M6).
 * Idempotent for checkpoints written after the fix.
 */
export function restorePreBoostBattery(world: World): void {
  const base = (world.circuitPlay as { baseBattery?: Record<string, number> } | undefined)?.baseBattery;
  const bats = world.mechBattery;
  if (!bats || typeof bats !== "object") return;
  for (const [inst, b] of Object.entries(bats)) {
    if (!b) continue;
    const pre = base?.[inst];
    let cap = typeof pre === "number" && pre > 0 ? Math.floor(pre) : b.capacity;
    if (cap > MECH_BATTERY_DEFAULT_CAPACITY) cap = MECH_BATTERY_DEFAULT_CAPACITY;
    if (base && typeof pre === "number") base[inst] = cap;
    b.capacity = cap; // activity is clamped to the capacity when the return is saved
  }
}
