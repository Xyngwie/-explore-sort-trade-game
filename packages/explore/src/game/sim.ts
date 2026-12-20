import { fireSfxOf, raiseSfx } from "./sfxQueue";
import { dropFriendlyWreckSupplies } from "./wreckSupplies";
import { barricadeWorking, interruptBarricade, tickBarricades, damageBarricade } from "./barricades";
import { settleReturnedShields } from "./shieldReturn";
import { tickShieldOperations } from "./shieldOperations";
import { activeStripping, interruptStripping, tickStripping, wreckWasStripped } from "./strippingRuntime";
import { absorbShieldHit, resolvePiercingProjectileHit } from "./shields";
import { incomingDamage } from "./incomingDamage";
import { boardingAssemblyTarget } from "./boardingMovement";
import { firstShotContact, friendlyFireRisk, clearFiringLine, lineClearTarget, spreadRadians } from "./projectiles";
import { recordFriendlyFire } from "./friendlyFireHistory";
import { showCombatFeedback, enemyAmmoFeedback, tickCombatFeedback } from "./combatFeedback";
import { canSee, enemyVisibleToSquad, squadSees, updateSquadIntel, updateSquadMemory } from "./vision";
import { revealStrays } from "./strayScatter";
import { aimAt, noteMoveHeading, updateFacing } from "./facing";
import { beginMovementPowerTick, consumeMovementPower, expireEmptyBatteries, movementTimeAvailable } from "./power";
import { backfillEnemyState, nearestEnemyTarget, enemyDestination, enemySpeed, lootEnemy, moveEnemy, enemyRate, enemyDamageMultiplier, handleEnemyDeaths, collectSupplies, scheduleRecall, spawnRecall } from "./enemyBehavior";
import { tickEnemyTag } from "./enemyIdentity";
import { leaderLearningIntent, wingmanIntent } from "./brain";
import { isAutonomousLeader, isLearningUnit } from "./learning";
import { checkEliminationInterrupts, takeEliminationTags } from "./eliminationContainers";
import { captainIsPlatoonLeader, finalizeCommandSortie, noteCommandKill, tickPlatoonCommand, trackCommandCargo } from "./platoonCommand";
import {
  ensureMechLearningWorld,
  finalizeMechLearningSortie,
  noteLearningContainerSalvageAbort,
  noteLearningForUnit,
  trackLearningCargoHeld,
} from "./outcome";
import { recoverStrandedAtLiftOff } from "./lostMechs";
import { syncWideBoard } from "./boardWatch";
import { recoverStrandedDropsAtLiftOff } from "./circuitDrops";
import { maybeAutoRescue, noteLeaderDown, resolveForcedRescueTimeout } from "./rescue";
import { recoverSortieWrecksAtLiftOff, sortieWreckUnits } from "./wrecks";
import {
  applyOrder,
  isOperationTimedOut,
  onSalvageCompleted,
  pushLog,
  spawnContainersAt,
  unitMoveSpeedMul,
} from "./orders";
import { angleOf, clamp, dist, dist2, norm, type Vec2 } from "./math";
import { FIELD_EDGE, clampToField, clampToRect, fieldRectOf, isWideMap } from "./fieldBounds";
import { enemyMoveRect, enemyNearCaptain, rebindHomeIfDisplaced } from "./enemyBehavior";
import { obstacleMove, updateCoverMovement } from "./coverMovement";
import { applyCqbFacing, cqbAdjustMove, isCqbUnit } from "./cqbCombat";
import { isWingmanMobileFor } from "./commandUnlock";
import {
  applyCollectPress,
  applyLure,
  attackMul,
  bendHoming,
  circuitMoveTarget,
  circuitSpeed,
  circuitTryWeapon, meleeReady,
  abilityOf,
  usableAmmo,
  visionMul,
  enemyEmpMul,
  enemyHeld,
  focusTarget,
  movementLocked,
  noteCircuitExtract,
  noteDamageBreaksSuppress,
  noteEmpHit,
  rangeMul,
  salvageSeconds,
  secondExtractPull,
  stepCircuitPlay,
  tryDodge,
} from "./circuitPlay";
import type { Bullet, Unit, World } from "./types";
import { captainActive, wingRecoverWantsSalvage, wreckChannelOf } from "./circuitPlay";
import { canTakeContainer, wreckCarrierId } from "./carry";
import { placeCarried, captainRescuer } from "./circuitPlay";
import { dropUnitCargoToField } from "./orders";

export { isOperationTimedOut } from "./orders";

function friendlyUnits(world: World): Unit[] {
  return [world.leader, ...world.wingmen];
}

function circuitLocomotion(world: World, unit: Unit, fallback: Vec2 | null, fallbackSpeed: number): { target: Vec2 | null; speed: number } {
  const play = world.circuitPlay;
  if (!play?.rules) return { target: fallback, speed: fallbackSpeed };
  const ct = circuitMoveTarget(world, unit);
  if (ct) return { target: ct, speed: circuitSpeed(world, unit) ?? fallbackSpeed };
  if (unit.kind === "leader" && movementLocked(world)) return { target: null, speed: 0 };
  return { target: fallback, speed: fallbackSpeed };
}

function moveToward(unit: Unit, target: Vec2 | null, speed: number, dt: number, world: World): void {
  if (!target || !unit.alive || speed <= 0 || wreckCarrierId(world, unit.id) || Object.values(world.circuitPlay?.wreckChannel ?? {}).some(ch => ch.id === unit.id)) {
    unit.vel = { x: 0, y: 0 };
    return;
  }
  const d = dist(unit.pos, target);
  if (d < 4) {
    unit.vel = { x: 0, y: 0 };
    return;
  }
  const dir = norm({ x: target.x - unit.pos.x, y: target.y - unit.pos.y });
  const travelTime = Math.min(d / speed, movementTimeAvailable(world, unit, dt));
  const before = { ...unit.pos };
  const stepped = clampToField(world.balance, before.x + dir.x * speed * travelTime, before.y + dir.y * speed * travelTime, FIELD_EDGE);
  unit.pos.x = stepped.x;
  unit.pos.y = stepped.y;
  unit.pos = obstacleMove(world, { ...unit, pos: before }, unit.pos);
  updateCoverMovement(world, unit, {x:0,y:0}, dt);
  const moved = dist(before, unit.pos);
  unit.vel = moved > 0 ? { x: dir.x * speed, y: dir.y * speed } : { x: 0, y: 0 };
  if (moved > 0) noteMoveHeading(unit, Math.atan2(dir.y, dir.x));
  consumeMovementPower(world, unit, moved / speed);
}

function revealVision(world: World): void {
  revealStrays(world, (pos) => squadSees(world, pos)); // PR2: same cones as everything else
  for (const u of friendlyUnits(world)) {
    if (!u.alive) continue;
    for (const c of world.containers) {
      if (c.discovered || c.taken) continue;
      if (canSee(world, u, c.pos)) {
        c.discovered = true;
        raiseSfx(world, "container-found");
        pushLog(world, `発見：コンテナ ${c.id} を確認。`);
      }
    }
  }
}

function inCamera(world: World, pos: Vec2): boolean {
  const c = world.camera;
  return (
    pos.x >= c.x &&
    pos.x <= c.x + c.w &&
    pos.y >= c.y &&
    pos.y <= c.y + c.h
  );
}

function spawnBullet(world: World, from: Unit, to: Unit, fromEnemy: boolean): void {
  const angle = from.heading + spreadRadians("normal");
  const dir = { x: Math.cos(angle), y: Math.sin(angle) };
  const speed = world.balance.bulletSpeed * (fromEnemy ? 1 : abilityOf(world, from.id).bulletSpeed);
  const b: Bullet = {
    alive: true,
    pos: { ...from.pos },
    vel: { x: dir.x * speed, y: dir.y * speed },
    ttl: world.balance.bulletTtlSec,
    damage: fromEnemy ? world.balance.enemyDamage * enemyDamageMultiplier(from) : world.balance.bulletDamage * attackMul(world, from.id),
    fromEnemy,
    ownerId: from.id,
    ...(fromEnemy ? { aimUnitId: to.id } : {}),
  };
  world.bullets.push(b);
  raiseSfx(world, fireSfxOf(from));
}

function retireBullet(world: World, b: Bullet): void {
  if (!b.alive) return;
  b.alive = false;
  if (b.fromEnemy && b.aimUnitId && !b.aimUnitHit) {
    const aim = friendlyUnits(world).find((w) => w.id === b.aimUnitId);
    if (aim && isLearningUnit(world, aim)) {
      noteLearningForUnit(world, aim, { kind: "dodged", subject: "normal" });
    }
  }
}

function tryFire(world: World, from: Unit, target: Unit, fromEnemy: boolean, commanded = false): void {
  if (barricadeWorking(world,from.id) || activeStripping(world,from.id) || !from.alive || !target.alive) return;
  if (!aimAt(from, target) && !meleeReady(world, from, target)) return; // guns need the 3° arc; melee the ±135° arc
  if (!fromEnemy && !commanded && !meleeReady(world, from, target) && friendlyFireRisk(world, from, target)) { clearFiringLine(world, from); return; }
  if (fromEnemy && from.cooldown > 0) return;
  const previousEnemyAmmo = from.enemyState?.ammo ?? 0;
  if (fromEnemy) {
    from.instanceId = from.id;
    world.currentAmmo[from.id] = from.enemyState?.ammo ?? 0;
  }
  if (circuitTryWeapon(world, from, target)) {
    if (fromEnemy && from.enemyState) {
      from.enemyState.ammo = world.currentAmmo[from.id] ?? 0;
      enemyAmmoFeedback(world, from, previousEnemyAmmo);
    }
    return;
  }
  if (from.cooldown > 0) return;
  const range = world.balance.weaponRange * (fromEnemy ? 1 + enemyRate(from,"escort_range") : rangeMul(world, from.id));
  if (dist(from.pos, target.pos) > range) return;
  if (fromEnemy) {
    if (!from.enemyState || from.enemyState.ammo <= 0) return;
    from.enemyState.ammo -= 1;
    enemyAmmoFeedback(world, from, previousEnemyAmmo);
  }
  if (!fromEnemy) {
    if (from.instanceId == null) return;
    const currentAmmo = world.currentAmmo[from.instanceId];
    if (currentAmmo == null || currentAmmo <= 0 || usableAmmo(world, from) <= 0) return;
    world.currentAmmo[from.instanceId] = currentAmmo - 1;
  }
  from.cooldown = world.balance.fireCooldown * (fromEnemy ? 1 : abilityOf(world, from.id).fireInterval);
  if (from.kind === "wingman") from.engageWarnT = world.balance.wingEngageWarnSec;
  spawnBullet(world, from, target, fromEnemy);
}

function reportBattle(world: World, text: string, at: Vec2): void {
  const tag = inCamera(world, at) ? "" : "（画面外）";
  pushLog(world, `戦報: ${text}${tag}`, "battle");
}

export function updateBullets(world: World, dt: number): void {
  for (const b of world.bullets) {
    if (!b.alive) continue;
    const travel=Math.min(dt,Math.max(0,b.ttl));
    if(travel<=0){retireBullet(world,b);continue;}
    bendHoming(world,b,travel);
    let start={...b.pos};
    const end={x:start.x+b.vel.x*travel,y:start.y+b.vel.y*travel};
    b.ttl-=dt;
    // A dodge leaves the projectile in flight: check the rest of the segment too.
    for(let pass=0;pass<world.wingmen.length+world.enemies.length+3;pass++){
      const contact=firstShotContact(world,b.ownerId,start,end);
      if(!contact){b.pos=end;break;}
      b.pos={x:start.x+(end.x-start.x)*contact.t,y:start.y+(end.y-start.y)*contact.t};
      const t=contact.unit;
      if(!t){if(contact.barricadeKey)damageBarricade(world,contact.barricadeKey,b.damage);retireBullet(world,b);break;}
      if(tryDodge(world,t,b,end)){
        const dx=end.x-start.x,dy=end.y-start.y,len=Math.hypot(dx,dy)||1;
        start={x:b.pos.x+dx/len*.001,y:b.pos.y+dy/len*.001};continue;
      }
      raiseSfx(world, t.kind === "enemy" ? "hit-enemy" : "hit-self");
      if (b.fromEnemy && isLearningUnit(world, t)) {
        noteLearningForUnit(world, t, { kind: "struck", subject: "normal" });
        if (b.aimUnitId === t.id) b.aimUnitHit = true;
      }
      retireBullet(world, b);
      const shooter=[...friendlyUnits(world),...world.enemies].find(u=>u.id===b.ownerId);
      const friendly=!b.fromEnemy && t.kind!=="enemy";
      const hitDmg = incomingDamage(world, t, b.damage);
      const incomingAngle = Math.hypot(b.vel.x, b.vel.y) > 0 ? Math.atan2(-b.vel.y, -b.vel.x) : Number.NaN;
      const pierce = b.pierce;
      if (pierce != null && pierce > 0) {
        const armorDmg = resolvePiercingProjectileHit(world, t, incomingAngle, hitDmg, pierce);
        if(t.kind!=="enemy" && b.fromEnemy) world.combatHitsTaken+=1;
        noteEmpHit(world,t,b);
        if(!b.fromEnemy)noteDamageBreaksSuppress(world,t);
        t.hp = Math.max(0, t.hp - armorDmg);
      } else {
        const shielded = absorbShieldHit(world, t, incomingAngle, hitDmg);
        if(t.kind!=="enemy" && b.fromEnemy) world.combatHitsTaken+=1;
        noteEmpHit(world,t,b);
        if(!b.fromEnemy)noteDamageBreaksSuppress(world,t);
        if (!shielded) t.hp=Math.max(0,t.hp-hitDmg);
      }
      if(t.kind==="wingman")t.hitWarnT=world.balance.wingHitWarnSec;
      if(friendly){
        recordFriendlyFire(world,shooter?.instanceId??b.ownerId);
        showCombatFeedback(world,t,"friendly_fire");
        pushLog(world,`誤射：${shooter?.name??b.ownerId} → ${t.name}（−${Math.round(hitDmg)}）`);
      }
      if (!b.fromEnemy && t.kind === "enemy" && shooter && isLearningUnit(world, shooter)) {
        noteLearningForUnit(world, shooter, { kind: "hit", subject: "normal" });
      }
      if(t.hp<=0){
        if(t.kind!=="enemy")dropFriendlyWreckSupplies(world,t);
        t.alive=false;
        raiseSfx(world, t.kind === "enemy" ? "enemy-down" : "ally-wrecked");
        reportBattle(world,friendly ? `${shooter?.name??b.ownerId} の誤射で ${t.name} 大破` : `${b.fromEnemy?"敵":shooter?.name??"分隊"} が ${t.name} を撃破`,t.pos);
        if(t.kind==="enemy"){
          if (!b.fromEnemy && shooter && isLearningUnit(world, shooter)) {
            noteLearningForUnit(world, shooter, { kind: "kill", subject: "normal" });
          }
          if (!b.fromEnemy && shooter) noteCommandKill(world, shooter);
          handleEnemyDeaths(world);
        }
      }else if(!inCamera(world,t.pos) || !inCamera(world,b.pos))reportBattle(world,`${t.name} が被弾 (−${Math.round(hitDmg)})`,t.pos);
      break;
    }
    if(b.ttl<=0 && b.alive){
      if(!b.fromEnemy){
        const shooter=friendlyUnits(world).find(u=>u.id===b.ownerId);
        if(shooter && isLearningUnit(world, shooter)) noteLearningForUnit(world, shooter, { kind: "miss", subject: "normal" });
      }
      retireBullet(world, b);
    }
  }
  world.bullets=world.bullets.filter(b=>b.alive);
}

export function updateSalvage(world: World, unit: Unit, want: boolean, dt: number): void {
  if (!unit.alive) return;
  if (!want && !unit.salvageId) return;
  // 項目4-1: no container pickup while an 8 s wreck pickup runs, or when full (C4).
  if (wreckChannelOf(world, unit.id) || !canTakeContainer(world, unit)) {
    noteLearningContainerSalvageAbort(world, unit);
    unit.salvageId = null;
    unit.salvageT = 0;
    return;
  }
  let crate = unit.salvageId
    ? world.containers.find((c) => c.id === unit.salvageId)
    : world.containers.find((c) => c.discovered && !c.taken && dist(unit.pos, c.pos) < world.balance.interactRadius);
  if (!crate || crate.taken || !crate.discovered) {
    noteLearningContainerSalvageAbort(world, unit);
    unit.salvageId = null;
    unit.salvageT = 0;
    return;
  }
  if (dist(unit.pos, crate.pos) > world.balance.interactRadius) {
    noteLearningContainerSalvageAbort(world, unit);
    unit.salvageId = null;
    unit.salvageT = 0;
    return;
  }
  if (!unit.salvageId && unit.kind === "leader") raiseSfx(world, "salvage-start");
  unit.salvageId = crate.id;
  unit.salvageT += dt;
  const salvageNeed = salvageSeconds(world) ?? world.balance.salvageSeconds;
  if (unit.salvageT >= salvageNeed) {
    crate.taken = true;
    const eliminated = takeEliminationTags(crate);
    raiseSfx(world, "salvage-done");
    if (isLearningUnit(world, unit)) {
      noteLearningForUnit(world, unit, { kind: "quizSuccess", subject: "container" });
      if (eliminated > 0) noteLearningForUnit(world, unit, { kind: "eliminatedContainer", count: eliminated });
    }
    onSalvageCompleted(world, unit);
    trackLearningCargoHeld(world, unit);
  }
}

export function updateEnemies(world: World, dt: number): void {
  backfillEnemyState(world);
  const wide = isWideMap(world.balance);
  for (const e of world.enemies) {
    if (!e.alive) continue;
    if (wide) rebindHomeIfDisplaced(e);
    if (wide && !enemyNearCaptain(world, e)) {
      e.vel = { x: 0, y: 0 };
      continue;
    }
    e.cooldown = Math.max(0, e.cooldown - dt);
    const before = {...e.pos};
    const st = e.enemyState!;
    const nearest = nearestEnemyTarget(world, e);
    const emp = enemyEmpMul(world,e);
    const leash = wide ? enemyMoveRect(world, e, nearest) : null;
    if (st.activity > st.capacity*.1 && applyLure(world,e,dt)) {
      e.pos = obstacleMove(world, {...e,pos:before}, e.pos);
      if (leash) e.pos = clampToRect(e.pos.x, e.pos.y, leash, FIELD_EDGE);
      updateCoverMovement(world,e,{x:0,y:0},dt);
      if (Math.hypot(e.vel.x,e.vel.y)>0) st.activity = Math.max(st.capacity*.1, st.activity - .5*dt);
    } else if (!enemyHeld(world,e)) {
      const speed = enemySpeed(world,e)*emp.speed;
      if (!lootEnemy(world,e,dt,speed,leash)) moveEnemy(world,e,enemyDestination(world,e,nearest),speed,dt,leash);
    } else e.vel = {x:0,y:0};
    // Stationary / full / low-power enemies can still return fire.
    if (nearest) {
      const cd=e.cooldown;
      tryFire(world,e,nearest,true);
      if(e.cooldown!==cd)e.cooldown*=emp.interval;
    }
  }
}

function updateCamera(world: World): void {
  const lead = world.leader.pos;
  const rect = fieldRectOf(world.balance);
  const maxX = Math.max(rect.minX, rect.maxX - world.camera.w);
  const maxY = Math.max(rect.minY, rect.maxY - world.camera.h);
  world.camera.x = clamp(lead.x - world.camera.w * world.balance.cameraLeadXFrac, rect.minX, maxX);
  world.camera.y = clamp(lead.y - world.camera.h * world.balance.cameraLeadYFrac, rect.minY, maxY);
}

export type PlayerInput = { move: Vec2; clickMove: Vec2 | null; fire: boolean; interact: boolean };

export function isInsideBoarding(world: World, unit: Unit): boolean {
  const b = world.boarding;
  if (!b) return false;
  return dist(unit.pos, b.center) <= b.radius;
}

export function boardingElapsed(world: World): number { if (!world.boarding) return 0; return Math.max(0, world.elapsed - world.boarding.requestedAt); }
export function boardingCargoEta(world: World): number | null { if (!world.boarding || world.boarding.cargoArrived) return null; return Math.max(0, world.balance.boardingCargoDelaySec - boardingElapsed(world)); }
export function boardingLiftOffEta(world: World): number | null { if (!world.boarding) return null; return Math.max(0, world.balance.boardingLiftOffDelaySec - boardingElapsed(world)); }

export function spawnEnemyDeathDrops(world: World, at: Vec2, forcedCount?: number): number {
  const max = world.balance.enemyDeathDropMax;
  const count = forcedCount != null ? Math.max(0, Math.min(max, Math.floor(forcedCount))) : Math.floor(Math.random() * (max + 1));
  if (count <= 0) return 0;
  const spawned = spawnContainersAt(world, at, count, { discovered: true, idPrefix: "drop" });
  for (const c of spawned) c.glowT = world.balance.deathDropGlowSec;
  pushLog(world, `敵撃破ドロップ：コンテナ ${spawned.length} 出現！（発光マーカー）`, "battle");
  return spawned.length;
}

export type BoardingRequirementsHud = { active: boolean; liftOffEta: number | null; cargoEta: number | null; cargoArrived: boolean; mustBeIn: string; captainInside: boolean; aliveCount: number; insideCount: number; outsideCount: number; outsideNames: string[]; insideNames: string[]; lines: string[] };

export function boardingRequirementsHud(world: World): BoardingRequirementsHud {
  const mustBeIn = world.leader.alive ? "隊長が搭乗円内" : "隊長の残骸が搭乗円内";
  if (!world.boarding) return { active: false, liftOffEta: null, cargoEta: null, cargoArrived: false, mustBeIn, captainInside: false, aliveCount: friendlyUnits(world).filter((u) => u.alive).length, insideCount: 0, outsideCount: 0, outsideNames: [], insideNames: [], lines: ["帰還要件", "未要請 — X で搭乗円を展開", `必須: ${mustBeIn}（離昇時）`, `貨物 ${world.balance.boardingCargoDelaySec}s → 離昇 ${world.balance.boardingLiftOffDelaySec}s`] };
  const alive = friendlyUnits(world).filter((u) => u.alive);
  const inside = alive.filter((u) => isInsideBoarding(world, u));
  const outside = alive.filter((u) => !isInsideBoarding(world, u));
  // 項目5-2 10(b): a wreck inside the circle that was opened before the captain fell still counts.
  const captainInside = isInsideBoarding(world, world.leader);
  const liftOffEta = boardingLiftOffEta(world);
  const cargoEta = boardingCargoEta(world);
  const cargoArrived = world.boarding.cargoArrived;
  const lines = ["帰還要件", liftOffEta != null ? `離昇まで ${liftOffEta.toFixed(1)}s` : "離昇直前", `必須: ${mustBeIn} → ${captainInside ? "円内 OK" : "円外！戻れ"}`, `円内 ${inside.length} / 生存 ${alive.length}` + (outside.length > 0 ? `（円外: ${outside.map((u) => u.name).join("・")}）` : "（全員円内）")];
  if (!cargoArrived && cargoEta != null) lines.splice(2, 0, `貨物到着まで ${cargoEta.toFixed(1)}s`); else if (cargoArrived) lines.splice(2, 0, "貨物到着済 — 円内で離昇待機");
  return { active: true, liftOffEta, cargoEta, cargoArrived, mustBeIn, captainInside, aliveCount: alive.length, insideCount: inside.length, outsideCount: outside.length, outsideNames: outside.map((u) => u.name), insideNames: inside.map((u) => u.name), lines };
}

export function requestExtract(world: World): boolean {
  // 項目4-2 C2: a wingman carrying the captain's wreck can call the circle too.
  if (world.phase !== "sortie" || !captainActive(world)) return false;
  if (isOperationTimedOut(world)) { pushLog(world, "時間切れのため新規の帰還要請は不可。進行中の搭乗円の完了を待つ。"); return false; }
  if (world.boarding) {
    if (secondExtractPull(world)) return true;
    pushLog(world, "帰還シーケンス進行中。キャンセル不可。");
    return false;
  }
  const center = { ...world.leader.pos };
  const radius = world.balance.boardingRadius;
  world.boarding = { center, radius, requestedAt: world.elapsed, cargoArrived: false };
  raiseSfx(world, "extract-request");
  scheduleRecall(world);
  world.extract = { pos: { ...center }, radius };
  pushLog(world, `帰還要請。搭乗円展開（半径 ${radius}）。個別指示のない僚機は円内へ集合。貨物 ${world.balance.boardingCargoDelaySec}s／離昇 ${world.balance.boardingLiftOffDelaySec}s。`);
  return true;
}

export function tryExtract(world: World): boolean { return requestExtract(world); }

function resolveBoardingLiftOff(world: World): void {
  const boarding = world.boarding;
  if (!boarding) return;
  const alive = friendlyUnits(world).filter((u) => u.alive);
  const inside = alive.filter((u) => dist(u.pos, boarding.center) <= boarding.radius);
  const outside = alive.filter((u) => dist(u.pos, boarding.center) > boarding.radius);
  // Alive captain, or the captain's wreck, inside the circle (項目5-2 10(b)).
  const captainIn = isInsideBoarding(world, world.leader);
  world.leftBehind = outside
    .filter((u) => u.kind === "wingman")
    .map((u) => ({ id: u.id, name: u.name, reason: isWingmanMobileFor(world, u.id) ? "outside_circle" : "no_circuit" }));
  if (outside.length > 0) pushLog(world, `置き去り：${outside.map((u) => u.name).join("・")}（搭乗円外のため回収せず）。`);
  if (inside.length > 0) pushLog(world, `回収完了：${inside.map((u) => u.name).join("・")}。`);
  const strandedById = new Map((world.strandedMechs ?? []).map((m) => [m.instanceId, m]));
  const recoveredLost = recoverStrandedAtLiftOff(world, boarding, captainIn);
  const recoveredLostMechs = recoveredLost.filter((id) => !strandedById.get(id)?.wreck);
  const recoveredOldWrecks = recoveredLost.filter((id) => strandedById.get(id)?.wreck);
  if (recoveredLostMechs.length > 0) pushLog(world, `置き去りだった機体を回収：${recoveredLostMechs.join("・")}（部隊に復帰）。`);
  // 項目5-1b W2 B: wrecks inside the circle (this sortie's and earlier ones) come home destroyed.
  const recoveredWrecks = recoverSortieWrecksAtLiftOff(world, boarding, captainIn);
  const wreckNames = [
    ...sortieWreckUnits(world).filter((u) => recoveredWrecks.includes(u.id)).map((u) => u.name),
    ...recoveredOldWrecks,
  ];
  if (wreckNames.length > 0) pushLog(world, `残骸を回収：${wreckNames.join("・")}（大破のまま格納庫へ）。`);
  world.recoveredEnemyUnits = world.enemies.filter(e => !wreckWasStripped(world,e.id) && !e.alive && e.hp <= 0 && dist(e.pos, boarding.center) <= boarding.radius && captainIn);
  for (const e of world.recoveredEnemyUnits) if (e.enemyState) e.enemyState.recovered = true;
  const recoveredDrops = recoverStrandedDropsAtLiftOff(world, boarding, captainIn);
  if (recoveredDrops.length > 0) pushLog(world, `落とし物の回路を回収：${recoveredDrops.length}件。`);
  noteCircuitExtract(world, captainIn);
  world.boarding = null; world.camp = null; settleReturnedShields(world); finalizeMechLearningSortie(world); finalizeCommandSortie(world); world.phase = "result";
  if (captainIn) {
    let circleCrates = 0;
    for (const c of world.containers) {
      if (c.taken) continue;
      if (dist(c.pos, boarding.center) <= boarding.radius) { c.taken = true; c.discovered = true; c.glowT = 0; circleCrates += 1; world.salvaged += 1; }
    }
    world.extracted = true; world.failReason = null; raiseSfx(world, "liftoff");
    if (!world.leader.alive) {
      pushLog(world, circleCrates > 0
        ? `帰還成功（隊長の残骸を回収）。搭乗円内コンテナ ${circleCrates} を全回収（合計サルベージ ${world.salvaged}）。`
        : `帰還成功（隊長の残骸を回収）。サルベージ ${world.salvaged} を保持。`);
    } else {
      pushLog(world, circleCrates > 0 ? `帰還成功（隊長搭乗）。搭乗円内コンテナ ${circleCrates} を全回収（合計サルベージ ${world.salvaged}）。` : `帰還成功（隊長搭乗）。サルベージ ${world.salvaged} を保持。`);
    }
  } else { world.extracted = false; world.failReason = "extract_missed"; world.salvaged = 0; pushLog(world, "帰還失敗：隊長が搭乗円外のため離昇せず。"); }
}

function updateBoarding(world: World): void {
  const boarding = world.boarding;
  if (!boarding || world.phase !== "sortie") return;
  const elapsed = boardingElapsed(world);
  if (!boarding.cargoArrived && elapsed >= world.balance.boardingCargoDelaySec) { boarding.cargoArrived = true; pushLog(world, "貨物到着。離昇まで搭乗円内へ。"); }
  if (elapsed >= world.balance.boardingLiftOffDelaySec) resolveBoardingLiftOff(world);
}

function leaderAbortSalvageOnTimeout(world: World): void { for (const u of friendlyUnits(world)) { interruptStripping(world,u.id); u.salvageId = null; u.salvageT = 0; } }

export function tickWorld(world: World, dt: number, input: PlayerInput): void {
  if (world.phase === "sortie") ensureMechLearningWorld(world);
  // 2026-11-11 C2: a living captain-小隊長 has no manual move / fire / collect; its controls are the
  // four missions (plus 帰還要請 and 航空支援). A wrecked captain keeps today's contract (C4).
  if (world.phase === "sortie" && world.leader.alive && captainIsPlatoonLeader(world)) {
    input = { move: { x: 0, y: 0 }, clickMove: null, fire: false, interact: false };
  }
  tickEnemyTag(world, dt); // Enemy PR1: the 「所属不明」 tag fades out
  if (world.phase !== "sortie") { tickStripping(world,0); return; }
  const livingBeforeTick=friendlyUnits(world).filter(u=>u.alive);
  for(const u of livingBeforeTick)delete u.wreckSuppliesDropped;
  const dropNewDeaths=()=>{for(const u of livingBeforeTick)if(!u.alive)dropFriendlyWreckSupplies(world,u);};
  tickBarricades(world,0);
  if(input.move.x || input.move.y || input.clickMove || input.interact)interruptBarricade(world,world.leader.id);
  if(input.move.x || input.move.y){const carrier=captainRescuer(world);if(carrier)interruptBarricade(world,carrier.id);}
  tickStripping(world,0); // release a dead/moved worker even if rescue returns early
  if (input.move.x || input.move.y || input.clickMove || input.fire || input.interact) interruptStripping(world, world.leader.id);
  tickCombatFeedback(world, dt);
  beginMovementPowerTick(world);
  const timeBefore = world.timeLeft;
  world.elapsed += dt; world.timeLeft = Math.max(0, world.timeLeft - dt);
  if (timeBefore > 30 && world.timeLeft <= 30 && world.timeLeft > 0) raiseSfx(world, "time-warning");
  updateSquadIntel(world); // PR2: what the squad sees before anyone decides
  if (world.timeLeft <= 0 && !world.operationTimedOut) {
    world.operationTimedOut = true;
    leaderAbortSalvageOnTimeout(world);
    // A circle already out finishes as today's extract. Otherwise the sortie ends now.
    if (!world.boarding) {
      resolveForcedRescueTimeout(world);
      return;
    }
  }
  for(const u of [...friendlyUnits(world),...world.enemies]) if(u.alive && !wreckCarrierId(world,u.id)) {
    u.pos=obstacleMove(world,u,u.pos); // repair old embedded checkpoints before movement/power accounting
    updateCoverMovement(world,u,{x:0,y:0},0);
  }
  const workingPositions=new Map([world.leader,...world.wingmen].filter(u=>barricadeWorking(world,u.id)).map(u=>[u.id,{...u.pos}]));
  const beforeCircuit=new Map([...friendlyUnits(world),...world.enemies].map(u=>[u.id,{...u.pos}]));
  stepCircuitPlay(world, dt);
  for(const u of [...friendlyUnits(world),...world.enemies]){
    const before=beforeCircuit.get(u.id);
    if(before && u.alive && !wreckCarrierId(world,u.id) && (before.x!==u.pos.x || before.y!==u.pos.y))u.pos=obstacleMove(world,{...u,pos:before},u.pos);
  }
  for(const u of [world.leader,...world.wingmen]){const at=workingPositions.get(u.id);if(at){u.pos=at;u.vel={x:0,y:0};}}
  expireEmptyBatteries(world);
  dropNewDeaths();
  const timedOut = isOperationTimedOut(world);
  const waitingBoarding = timedOut && world.boarding != null;
  const leader = world.leader;
  // clickMove is persistent input, not a one-frame event. A fresh manual
  // direction cancels it even when the captain is riding another mech.
  const manualMove = input.move.x !== 0 || input.move.y !== 0;
  if (manualMove || (input.clickMove && dist(leader.pos, input.clickMove) < 4)) input.clickMove = null;
  leader.playerMoveTarget = input.clickMove ? { ...input.clickMove } : null;
  // 項目5-2: a downed captain does not fail the sortie. A total wipe rescues at once.
  // While a timeout is waiting on a circle, that circle resolves the sortie (5-2b).
  syncWideBoard(world);
  if (!waitingBoarding && maybeAutoRescue(world)) return;
  const leaderDown = !leader.alive;
  if (leaderDown) noteLeaderDown(world);
  leader.cooldown = Math.max(0, leader.cooldown - dt);
  // S3 (D1 ★A 暫定): the captain with the true 1×1 「4」 is autonomous while none of the five
  // basic manual inputs is held; any manual input this frame wins. Orders to wingmen and air
  // support stay as they are.
  const manualInput = !!(input.move.x || input.move.y || input.clickMove || input.fire || input.interact);
  const autoIntent =
    !manualInput && !leaderDown && !timedOut && isAutonomousLeader(world, leader) && !wreckCarrierId(world, leader.id)
      ? leaderLearningIntent(world, leader)
      : null;
  if (leaderDown || timedOut || activeStripping(world,leader.id) || barricadeWorking(world,leader.id) || wreckCarrierId(world, leader.id)) { leader.moveTarget = null; leader.vel = { x: 0, y: 0 }; }
  else {
    // moveTarget is this frame's resolved AI/manual target, never retained input.
    let fallback: Vec2 | null = input.clickMove ? { ...input.clickMove } : null;
    if (input.move.x !== 0 || input.move.y !== 0) { const n = norm(input.move); const reach = Math.max(world.balance.wasdMoveLookahead, world.balance.moveSpeed * unitMoveSpeedMul(leader, world) * abilityOf(world, leader.id).moveSpeed * dt); fallback = { x: leader.pos.x + n.x * reach, y: leader.pos.y + n.y * reach }; }
    else if (input.clickMove) fallback = { ...input.clickMove };
    else if (autoIntent?.moveTarget) fallback = { ...autoIntent.moveTarget };
    const locked = movementLocked(world);
    const speed = world.balance.moveSpeed * unitMoveSpeedMul(leader, world) * abilityOf(world, leader.id).moveSpeed;
    const cruise = manualMove || input.clickMove
      ? { target: locked ? null : fallback, speed }
      : circuitLocomotion(world, leader, locked ? null : fallback, speed);
    leader.moveTarget = !input.move.x && !input.move.y && !input.clickMove && !input.fire && !input.interact ? lineClearTarget(world,leader) ?? cruise.target : cruise.target;
    if (!manualInput && isCqbUnit(world, leader)) {
      const focusing = world.circuitPlay?.rules === true && world.circuitPlay.order?.kind === "focus";
      let cqbFire: Unit | null = autoIntent?.fireAt ?? null;
      if (!autoIntent && !focusing) {
        let best: number = world.balance.engageRange * rangeMul(world, leader.id);
        for (const e of world.enemies) { if (!e.alive || !enemyVisibleToSquad(world, e)) continue; const d = dist(leader.pos, e.pos); if (d <= best) { best = d; cqbFire = e; } }
        const weaponReach = world.balance.weaponRange * rangeMul(world, leader.id);
        if (!(cqbFire && best <= weaponReach)) cqbFire = null;
      }
      const preserveMove = !!(lineClearTarget(world, leader) || circuitMoveTarget(world, leader));
      leader.moveTarget = cqbAdjustMove(world, leader, leader.moveTarget, { preserveMove, fireAt: cqbFire, intent: autoIntent });
    }
    moveToward(leader, leader.moveTarget, cruise.speed, dt, world);
    if (input.clickMove && dist(leader.pos, input.clickMove) < 4) {
      input.clickMove = null;
      leader.playerMoveTarget = null;
      leader.moveTarget = null;
    }
  }
  placeCarried(world);
  if (!leaderDown) {
    const focusing = world.circuitPlay?.rules === true && world.circuitPlay.order?.kind === "focus";
    const focus = focusTarget(world, leader);
    if (focusing) {
      if (focus) tryFire(world, leader, focus, false, true);
    } else {
      let leadTarget: Unit | null = null; let best: number = world.balance.engageRange * rangeMul(world, leader.id);
      for (const e of world.enemies) { if (!e.alive || !enemyVisibleToSquad(world, e)) continue; const d = dist(leader.pos, e.pos); if (d <= best) { best = d; leadTarget = e; } }
      const weaponReach = world.balance.weaponRange * rangeMul(world, leader.id);
      if (autoIntent) { if (autoIntent.fireAt) tryFire(world, leader, autoIntent.fireAt, false); }
      else if (leadTarget && (input.fire || best <= weaponReach)) tryFire(world, leader, leadTarget, false, input.fire);
    }
    if (!barricadeWorking(world,leader.id) && !activeStripping(world,leader.id) && !timedOut && !wreckCarrierId(world, leader.id) && !movementLocked(world)) {
      const playEdge = world.circuitPlay;
      if (playEdge?.rules) {
        if (input.interact && !playEdge.collectDown) applyCollectPress(world);
        playEdge.collectDown = input.interact;
      }
      const leaderWantSalvage = input.interact || !!autoIntent?.trySalvage || world.containers.some((c) => c.discovered && !c.taken && dist(leader.pos, c.pos) < world.balance.interactRadius);
      updateSalvage(world, leader, leaderWantSalvage, dt);
    }
  }
  tickPlatoonCommand(world); // 小隊長: E1, the wingman split, and delivery of orders that were out of range. placeCarried has already run (T5 暫定).
  for (const w of world.wingmen) {
    if (!w.alive) continue;
    w.cooldown = Math.max(0, w.cooldown - dt);
    const riding = wreckCarrierId(world, w.id) != null;
    if(barricadeWorking(world,w.id)){w.moveTarget=null;w.vel={x:0,y:0};continue;}
    trackLearningCargoHeld(world, w);
    trackCommandCargo(world, w);
    const intent = wingmanIntent(world, w, dt);
    const cruise = circuitLocomotion(world, w, intent.moveTarget, world.balance.moveSpeed * unitMoveSpeedMul(w, world) * abilityOf(world, w.id).moveSpeed /* 項目4-1: load 0 is 120 for wingmen too (2026-10-07 7:36 神宮) */);
    const assembly = boardingAssemblyTarget(world, w);
    w.moveTarget = timedOut || riding ? null : assembly ?? lineClearTarget(world,w) ?? cruise.target;
    // A living captain riding a wingman controls that carrier with WASD too.
    const carrierManualMove = !timedOut && captainRescuer(world)?.id === w.id && !!(input.move.x || input.move.y);
    if (carrierManualMove) {
      const play = world.circuitPlay;
      if (play) {
        delete play.wingMove[w.id];
        delete play.wingRecover?.[w.id];
        w.individualOrder = false;
      }
      const direction = norm(input.move);
      const reach = Math.max(world.balance.wasdMoveLookahead, cruise.speed * dt);
      w.moveTarget = { x: w.pos.x + direction.x * reach, y: w.pos.y + direction.y * reach };
    }
    if (timedOut) w.vel = { x: 0, y: 0 };
    else {
      if (!carrierManualMove && isCqbUnit(world, w)) {
        const preserveMove = !!(assembly || lineClearTarget(world, w) || circuitMoveTarget(world, w));
        w.moveTarget = cqbAdjustMove(world, w, w.moveTarget, { preserveMove, fireAt: intent.fireAt, intent });
      }
      moveToward(w, w.moveTarget, cruise.speed, dt, world);
    }
    if (carrierManualMove && world.circuitPlay) {
      world.circuitPlay.wingHold ??= {};
      world.circuitPlay.wingHold[w.id] = { ...w.pos, manual: true };
    }
    placeCarried(world);
    const focusing = world.circuitPlay?.rules === true && world.circuitPlay.order?.kind === "focus";
    const focus = focusTarget(world, w);
    if (focusing) {
      if (focus) { w.engageWarnT = Math.max(w.engageWarnT, world.balance.wingEngageWarnSec * 0.75); tryFire(world, w, focus, false, true); }
    } else if (intent.fireAt) { w.engageWarnT = Math.max(w.engageWarnT, world.balance.wingEngageWarnSec * 0.75); tryFire(world, w, intent.fireAt, false); }
    if (!timedOut && !riding && !assembly && !movementLocked(world)) updateSalvage(world, w, intent.trySalvage || wingRecoverWantsSalvage(world, w), dt);
  }
  placeCarried(world);
  spawnRecall(world);
  updateEnemies(world, dt); updateBullets(world, dt); dropNewDeaths(); handleEnemyDeaths(world); collectSupplies(world); revealVision(world);
  checkEliminationInterrupts(world); // 中隊功績: a tagged container whose salvage stopped loses its tags
  // 項目4-1 C6: a destroyed carrier drops its containers on the spot (wrecks: circuitPlay placeCarried).
  for (const u of friendlyUnits(world)) if (!u.alive && u.salvagedCount > 0) { const n = dropUnitCargoToField(world, u); if (n > 0) pushLog(world, `${u.kind === "leader" ? "隊長機" : u.name}が大破：積載していたコンテナ ${n} をその場に落とした。`); }
  for (const c of world.containers) if (c.glowT > 0) c.glowT = Math.max(0, c.glowT - dt);
  for (const w of world.wingmen) { if (w.hitWarnT > 0) w.hitWarnT = Math.max(0, w.hitWarnT - dt); if (w.engageWarnT > 0) w.engageWarnT = Math.max(0, w.engageWarnT - dt); if ((w.questionT ?? 0) > 0) w.questionT = Math.max(0, (w.questionT ?? 0) - dt); }
  tickShieldOperations(world);
  tickStripping(world, dt);
  tickBarricades(world,dt);
  applyCqbFacing(world);
  updateFacing(world, dt);
  updateSquadIntel(world);
  updateSquadMemory(world);
  syncWideBoard(world);
  placeCarried(world);
  if (!world.leader.alive) noteLeaderDown(world);
  // A wipe during this tick rescues before a boarding circle can lift off (6A),
  // except a timeout that is already waiting on that circle (5-2b).
  if (!(isOperationTimedOut(world) && world.boarding) && maybeAutoRescue(world)) return;
  updateCamera(world); updateBoarding(world);
}

export function isWingmanOffscreen(world: World, wing: Unit): boolean { return !inCamera(world, wing.pos); }
