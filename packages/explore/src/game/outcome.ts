import { fieldCellReport } from "./fieldPersistence";
import { strippingReport, wreckWasStripped } from "./strippingRuntime";
import { enemyWreckReturns } from "./enemyRecovery";
import {
  applyDurabilityBufferToWear,
  buildExploreToHubWearUrl,
  buildExploreToSortUrl,
  copyMechCommandForInstance,
  copyMechLearningForInstance,
  createExpeditionState,
  createExploreSortieOutcome,
  createOwnedMech,
  ENEMY_BASE_REWARD,
  loadHubSaveFromLocalStorage,
  normalizeHubSnapshot,
  resolveModuleBaseUrl,
  settleMechLearningOnHub,
  statusFromDurability,
  getLocationResourceModifiers,
  scaledStockFromContainers,
  toExploreToHubWearPayload,
  type ExploreResult,
  type ExploreSortieOutcome,
  type SortieReturnKind,
  type LostMechReturnState,
  type ExploreToHubWearPayload,
  type HubSnapshot,
  type MechLearningCell,
} from "@estg/shared";
import { buildLearningStage } from "./brain";
import { finalizeCommandSortie, isPlatoonLeaderUnit } from "./platoonCommand";
import {
  highestCargoSubjectForUnit,
  isLearningUnit,
  noteLearningEvent,
  readLearningAction,
} from "./learning";
import type { World } from "./types";
import { strandedNotRecovered } from "./lostMechs";
import { isAliveForcedRescue } from "./rescue";
import { abandonedWreckInstanceIds, sortieWreckRows } from "./wrecks";

export function returnKindFromWorld(world: World): SortieReturnKind {
  if (world.extracted) return "extract";
  // Clock expiry is a forced rescue: alive → abort (wear 20, cargo kept below),
  // downed → rescue abort. "timeout" remains only for legacy/manual fail wear.
  if (
    world.failReason === "timeout" ||
    world.failReason === "leader_down" ||
    world.failReason === "extract_missed"
  ) {
    return "fail";
  }
  return "abort";
}

export function toExploreResult(world: World): ExploreResult {
  // Alive-captain timeout is abort (not extracted) but keeps in-radius containers.
  const salvaged = world.extracted || isAliveForcedRescue(world) ? world.salvaged : 0;
  const state = createExpeditionState({
    carrierCapacity: world.carrierCapacity,
    maxOperationTimeSec: world.maxOperationTimeSec,
    ammoStock: world.ammoStock,
    isExtracted: world.extracted,
    salvagedContainers: salvaged,
    totalStockPieces: scaledStockFromContainers(salvaged, getLocationResourceModifiers().containerStockMul),
  });
  return {
    carrierCapacity: state.carrierCapacity,
    maxOperationTimeSec: state.maxOperationTimeSec,
    ammoStock: state.ammoStock,
    isExtracted: state.isExtracted,
    salvagedContainers: state.salvagedContainers,
    totalStockPieces: state.totalStockPieces,
  };
}

/**
 * I/O v2 scaffold: flat returnKind wear via shared helpers for the mechs
 * that survived; a mech shot down during the sortie returns destroyed
 * (項目5-1). Per-hit wear accumulation is deferred (see EXPLORE_BEHAVIOR_V0 §9).
 */
export function buildSortieOutcome(world: World): ExploreSortieOutcome | null {
  if (world.deployedInstanceIds.length === 0) return null;
  const result = toExploreResult(world);
  const kind = returnKindFromWorld(world);
  // Rebuild a minimal fleet snapshot from deploy-time durability (hub is SoT).
  const fleet = world.deployedInstanceIds.map((id) => {
    const durability = world.deployedDurability[id] ?? 100;
    const currentAmmo = world.currentAmmo[id];
    const mech = createOwnedMech(
      "mech_gen1",
      currentAmmo == null
        ? { instanceId: id, durability }
        : { instanceId: id, durability, currentAmmo },
    );
    // Carry the remaining battery through (including fractional movement cost);
    // never report createOwnedMech's default 300/300 for a mech we were not given.
    const battery = world.mechBattery[id];
    return battery ? { ...mech, battery: { ...battery } } : mech;
  });
  const created = createExploreSortieOutcome({
    result,
    returnKind: kind,
    fleet,
    deployedInstanceIds: world.deployedInstanceIds,
  });
  const outcome: ExploreSortieOutcome = {
    ...created,
    mechBattery: (created.mechBattery ?? []).filter((row) => world.mechBattery[row.instanceId] != null),
  };
  const buffer = Math.max(0, Math.floor(world.circuitDurabilityBuffer ?? 0));
  const downed = downedInstanceIds(world);
  // Absorb circuit durability buffer from flat returnKind wear (per mech).
  const buffered =
    buffer <= 0
      ? outcome.mechWear
      : outcome.mechWear.map((w) => {
          const reduced = applyDurabilityBufferToWear(w.wearApplied, buffer);
          const durabilityAfter = w.durabilityBefore - reduced;
          const after = Math.max(0, durabilityAfter);
          return {
            ...w,
            durabilityAfter: after,
            wearApplied: reduced,
            statusAfter: statusFromDurability(after),
          };
        });
  if (buffer <= 0 && downed.size === 0) return outcome;
  // 項目5-1: a mech shot down during the sortie (Unit.alive=false) comes back
  // destroyed whatever the ending; the flat returnKind wear above stays for
  // the surviving mechs only (their values are unchanged).
  return {
    ...outcome,
    mechWear: buffered.map((w) =>
      downed.has(w.instanceId)
        ? {
            ...w,
            durabilityAfter: 0,
            wearApplied: Math.max(0, w.durabilityBefore),
            statusAfter: statusFromDurability(0),
          }
        : w,
    ),
  };
}

/**
 * Deployed mechs whose Unit was shot down this sortie (`alive=false` at the
 * end): leader and wingmen alike (項目5-1). They return as wrecks.
 */
export function downedInstanceIds(world: World): Set<string> {
  const deployed = new Set(world.deployedInstanceIds);
  const out = new Set<string>();
  for (const u of [world.leader, ...world.wingmen]) {
    const id = u.instanceId?.trim() ?? "";
    if (id && !u.alive && deployed.has(id)) out.add(id);
  }
  return out;
}

export function sortHandoffUrl(world: World): string {
  const result = toExploreResult(world);
  const craft = world.circuitCraftMultiplier;
  return buildExploreToSortUrl(
    {
      salvagedContainers: result.salvagedContainers,
      totalStockPieces: result.totalStockPieces,
      isExtracted: result.isExtracted,
      ...(isAliveForcedRescue(world) ? { forcedRescueRecovered: true as const } : {}),
      ...(craft != null && Number.isFinite(craft) && craft > 1
        ? { craftMultiplier: craft }
        : {}),
    },
    resolveModuleBaseUrl("sort"),
  );
}

export function sortieIdForWorld(world: World, kind: SortieReturnKind): string {
  const source = JSON.stringify({
    ids: world.deployedInstanceIds,
    kind,
    elapsed: Math.round(world.elapsed * 1000),
    salvaged: world.salvaged,
    ammo: JSON.stringify(world.currentAmmo),
    nonce: world.sortieNonce ?? "",
  });
  let hash = 2166136261;
  for (let i = 0; i < source.length; i += 1) {
    hash ^= source.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `explore_${(hash >>> 0).toString(16)}`;
}

/** instanceIds of the wingmen left behind at lift-off this sortie. */
function leftBehindInstanceIds(world: World): Array<{ unitId: string; instanceId: string }> {
  const out: Array<{ unitId: string; instanceId: string }> = [];
  const seen = new Set<string>();
  for (const entry of world.leftBehind ?? []) {
    const unit = world.wingmen.find((w) => w.id === entry.id);
    const instanceId = unit?.instanceId?.trim() ?? "";
    if (!instanceId || seen.has(instanceId)) continue;
    seen.add(instanceId);
    out.push({ unitId: entry.id, instanceId });
  }
  return out;
}

/**
 * lostMechs rows of the return (CIRCUIT_DATA_MODEL_V0 §5.6). Only for a
 * sortie via Invade (`world.sortieLocation`): the wingmen left behind this
 * sortie, plus reappeared mechs that were not recovered (same row, updated
 * with this sortie's place). Each row carries `frontSeed` + `cell`.
 */
function lostMechsFromWorld(world: World): LostMechReturnState[] {
  const loc = world.sortieLocation ?? null;
  if (!loc) return [];
  const place = { frontSeed: loc.frontSeed, cell: { sx: loc.cell.sx, sy: loc.cell.sy } };
  const out: LostMechReturnState[] = [];
  for (const { unitId, instanceId } of leftBehindInstanceIds(world)) {
    const battery = world.mechBattery[instanceId];
    if (!battery) continue;
    out.push({
      instanceId,
      currentAmmo: world.currentAmmo[instanceId],
      battery: { ...battery },
      circuitIds: [...(world.circuitIdsByUnit[unitId] ?? [])],
      ...place,
    });
  }
  // 項目5-1b: this sortie's wrecks left on the field (kind "wreck" + pos).
  for (const row of sortieWreckRows(world)) {
    if (out.some((m) => m.instanceId === row.instanceId)) continue;
    out.push(row);
  }
  const seen = new Set(out.map((m) => m.instanceId));
  for (const m of strandedNotRecovered(world)) {
    if (seen.has(m.instanceId)) continue;
    seen.add(m.instanceId);
    out.push({
      instanceId: m.instanceId,
      currentAmmo: m.row.currentAmmo,
      battery: { ...m.row.battery },
      circuitIds: [...m.row.circuitIds],
      // a reappeared wreck stays a wreck at its saved coordinates (W3 C)
      ...(m.row.kind ? { kind: m.row.kind } : {}),
      ...(m.row.pos ? { pos: { x: m.row.pos.x, y: m.row.pos.y, ...(m.row.pos.wide ? { wide: true as const } : {}) } } : {}),
      ...place,
    });
  }
  return out;
}

/** Not via Invade: the wingmen left behind are lost outright with their circuits (#206 leftover). */
function abandonedFromWorld(world: World): string[] {
  if (world.sortieLocation) return [];
  const ids = leftBehindInstanceIds(world).map((r) => r.instanceId);
  // 項目5-1b W4 A: wrecks of a sortie not via Invade are lost with their circuits.
  for (const id of abandonedWreckInstanceIds(world)) if (!ids.includes(id)) ids.push(id);
  return ids;
}

/**
 * The sortie return (U9). Explore writes it to HubSave at sortie end
 * (`hubDirectSave.ts`) and also puts it in the 格納庫 return URL, which trade
 * still reads (applied once by sortieId; skipped when already saved).
 */
export function ensureMechLearningWorld(world: World): void {
  if (world.mechLearningReady) return;
  world.mechLearningReady = true;
  world.mechLearningWork ??= {};
  const loaded = loadHubSaveFromLocalStorage();
  const hub = loaded?.hub ? normalizeHubSnapshot(loaded.hub) : null;
  // 小隊長 (2026-11-11 P2, 2026-11-12 B5): every 小隊長's command cells, captain or wingman, load from that instanceId.
  for (const unit of [world.leader, ...world.wingmen]) {
    if (!isPlatoonLeaderUnit(world, unit)) continue;
    const id = unit.instanceId!.trim();
    world.mechCommandWork ??= {};
    world.mechCommandWork[id] = hub != null ? copyMechCommandForInstance(hub.mechLearning, id) : (world.mechCommandWork[id] ?? []);
  }
  // S3: the captain's ledger is loaded too; it only grows while the captain is autonomous.
  for (const w of [world.leader, ...world.wingmen]) {
    const id = w.instanceId?.trim() ?? "";
    if (!id) continue;
    world.mechLearningWork[id] =
      hub != null
        ? copyMechLearningForInstance(hub.mechLearning, id)
        : (world.mechLearningWork[id] ?? []);
    w.learningDecisionCount = w.learningDecisionCount ?? 0;
    w.learningAction = w.learningAction ?? "hold";
    w.learningDecisionAt = w.learningDecisionAt ?? world.elapsed;
    w.droppedThisSortie = w.droppedThisSortie ?? false;
  }
}

function mechCells(world: World, unit: import("./types").Unit): MechLearningCell[] {
  const id = unit.instanceId?.trim() ?? "";
  if (!id) return [];
  world.mechLearningWork ??= {};
  if (!world.mechLearningWork[id]) world.mechLearningWork[id] = [];
  return world.mechLearningWork[id]!;
}

function setMechCells(world: World, unit: import("./types").Unit, cells: MechLearningCell[]): void {
  const id = unit.instanceId?.trim() ?? "";
  if (!id) return;
  world.mechLearningWork ??= {};
  world.mechLearningWork[id] = cells;
}

export function noteLearningForUnit(
  world: World,
  unit: import("./types").Unit,
  event: Parameters<typeof noteLearningEvent>[3],
): void {
  if (!isLearningUnit(world, unit)) return;
  const stage = buildLearningStage(world, unit);
  const action = readLearningAction(unit);
  setMechCells(world, unit, noteLearningEvent(mechCells(world, unit), stage, action, event));
}

/** In-progress container salvage aborted while `carry` is selected (AUTONOMOUS_LEARNING_V0). */
export function noteLearningContainerSalvageAbort(world: World, unit: import("./types").Unit): void {
  if (!(unit.salvageId != null || unit.salvageT > 0)) return;
  if (!isLearningUnit(world, unit)) return;
  if (readLearningAction(unit) !== "carry") return;
  noteLearningForUnit(world, unit, { kind: "quizFailure", subject: "container" });
}

export function trackLearningCargoHeld(world: World, unit: import("./types").Unit): void {
  if (!isLearningUnit(world, unit)) return;
  const subj = highestCargoSubjectForUnit(world, unit);
  if (subj === "container" || subj === "circuit" || subj === "wreck") {
    unit.learningHeldSubjects ??= {};
    unit.learningHeldSubjects[subj] = true;
  }
}

export function finalizeMechLearningSortie(world: World): void {
  if (world.mechLearningFinalized) return;
  world.mechLearningFinalized = true;
  const leftIds = new Set((world.leftBehind ?? []).map((e) => e.id));
  for (const unit of [world.leader, ...world.wingmen]) {
    if (!isLearningUnit(world, unit)) continue;
    const stage = buildLearningStage(world, unit);
    const action = unit.learningAction ?? "hold";
    if (!unit.alive) {
      setMechCells(world, unit, noteLearningEvent(mechCells(world, unit), stage, action, { kind: "died" }));
      continue;
    }
    if (leftIds.has(unit.id)) {
      setMechCells(world, unit, noteLearningEvent(mechCells(world, unit), stage, action, { kind: "leftBehind" }));
    } else if (world.extracted) {
      setMechCells(world, unit, noteLearningEvent(mechCells(world, unit), stage, action, { kind: "survived" }));
    }
    const held = unit.learningHeldSubjects ?? {};
    for (const subject of ["container", "circuit", "wreck"] as const) {
      if (!held[subject]) continue;
      const still = highestCargoSubjectForUnit(world, unit) === subject;
      const inside = world.extracted && !leftIds.has(unit.id);
      if (inside && still) {
        setMechCells(world, unit, noteLearningEvent(mechCells(world, unit), stage, action, { kind: "broughtHome", subject }));
      } else {
        setMechCells(world, unit, noteLearningEvent(mechCells(world, unit), stage, action, { kind: "abandoned", subject }));
      }
    }
  }
}

export function applyMechLearningHubSide(world: World, hub: HubSnapshot): HubSnapshot {
  const kind = returnKindFromWorld(world);
  const sortieId = sortieIdForWorld(world, kind);
  finalizeMechLearningSortie(world);
  finalizeCommandSortie(world);
  return settleMechLearningOnHub(hub, world.mechLearningWork ?? {}, sortieId, enemyBaseRewardOfSortie(world), world.mechCommandWork ?? {});
}

/**
 * S2 (2026-10-25 神宮): 60 for each enemy wreck brought into the boarding circle at lift-off
 * (撃破 20 + 持ち帰り 40). Wrecks of our own mechs and left-behind mechs never count. A sortie
 * without lift-off (withdrawal, failure) is 0. Saved only; not used to classify enemies.
 */
export function enemyBaseRewardOfSortie(world: World): number {
  if (!world.extracted) return 0;
  const ids = new Set((world.recoveredEnemyUnits ?? []).map((e) => e.id));
  for (const w of world.circuitPlay?.airWrecks ?? []) {
    if (!w.recovered || wreckWasStripped(world, w.id) || wreckWasStripped(world, `a:${w.id}`)) continue;
    ids.add(w.id);
  }
  return ids.size * ENEMY_BASE_REWARD;
}

export function exploreReturnPayload(world: World): ExploreToHubWearPayload | null {
  const outcome = buildSortieOutcome(world);
  if (!outcome) return null;
  const wreckedMechInstanceIds = outcome.mechWear
    .filter((w) => w.durabilityAfter <= 0)
    .map((w) => w.instanceId);
  const loc = world.sortieLocation ?? null;
  const payload = toExploreToHubWearPayload(
    outcome.returnKind,
    outcome.mechWear.map((w) => ({
      instanceId: w.instanceId,
      durabilityAfter: w.durabilityAfter,
    })),
    {
      sortieId: sortieIdForWorld(world, outcome.returnKind),
      wreckedMechInstanceIds,
      mechCurrentAmmo: outcome.mechCurrentAmmo,
      mechBattery: outcome.mechBattery,
      lostMechs: lostMechsFromWorld(world),
      abandonedMechInstanceIds: abandonedFromWorld(world),
      recoveredLostMechInstanceIds: [...(world.recoveredLostMechIds ?? [])],
      recoveredDropIds: [...(world.recoveredDropIds ?? [])],
      ...(loc
        ? { frontSeed: loc.frontSeed, cell: { sx: loc.cell.sx, sy: loc.cell.sy } }
        : {}),
      ...(world.rescueAbort
        ? { rescueFeeCredits: Math.max(0, Math.floor(world.rescueFeeCredits ?? 0)) }
        : {}),
    },
  );
  payload.fieldCell = fieldCellReport(world);
  payload.wreckStripping = strippingReport(world);
  payload.enemyWrecks = enemyWreckReturns(world);
  return payload;
}

export { wreckResultLines, wreckResultHtml } from "./wrecks";

export function hubWearHandoffUrl(world: World): string | null {
  const payload = exploreReturnPayload(world);
  if (!payload) return null;
  return buildExploreToHubWearUrl(payload, resolveModuleBaseUrl("trade"));
}

export {
  recoveredCircuitResultLines,
  recoveredCircuitResultHtml,
} from "./circuitDrops";

import { registerMechLearningHubSide } from "./circuitPlay";
registerMechLearningHubSide(applyMechLearningHubSide);
