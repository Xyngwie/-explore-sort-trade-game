/**
 * CQB auto combat v0 — docs/CQB_AUTO_COMBAT_V0.md
 */
import assert from "node:assert/strict";
import { createWorld, bootstrapFromSearch, startSortie } from "./game/world";
import { attachCircuitPlay } from "./game/circuitPlay";
import { getCoverObjects } from "./game/coverObjects";
import { wallContact } from "./game/barricadeGeometry";
import { tickWorld } from "./game/sim";
import { LEARNING_ACTION_ORDER } from "./game/learning";
import {
  CQB_MIN_ADVANCE,
  cqbAdjustMove,
  cqbCornerPath,
  cqbDebugMarks,
  cqbPhaseOf,
  cqbRoleOf,
  isCqbUnit,
  setCqbDebugForce,
} from "./game/cqbCombat";
import { renderWorld } from "./game/render";
import { BALANCE } from "./game/balance";
import { updateSquadIntel } from "./game/vision";

const idle = { move: { x: 0, y: 0 }, clickMove: null as { x: number; y: number } | null, fire: false, interact: false };

function fixture(opts?: { leaderAuto?: boolean; wings?: number }) {
  const n = opts?.wings ?? 2;
  const ids = ["cap", "wa", "wb", "wc"].slice(0, 1 + n).join(",");
  const batteries = ["cap", "wa", "wb", "wc"].slice(0, 1 + n).map((id) => `${id}:300:300`).join(";");
  const ammo = ["cap", "wa", "wb", "wc"].slice(0, 1 + n).map((id) => `${id}:28`).join(";");
  const w = createWorld(bootstrapFromSearch(`?deployedInstanceIds=${ids}&mechBattery=${batteries}&mechCurrentAmmo=${ammo}`));
  startSortie(w);
  attachCircuitPlay(w, null, true);
  w.circuitPlay!.captainTrueOne = !!opts?.leaderAuto;
  for (const wing of w.wingmen) w.circuitPlay!.wingTrueOne[wing.id] = true;
  getCoverObjects(w).splice(0);
  w.containers = [];
  for (const e of w.enemies) {
    e.alive = false;
    e.hp = 0;
  }
  w.leader.pos = { x: 400, y: 400 };
  w.leader.heading = 0;
  w.leader.learningAction = "hold";
  w.leader.learningDecisionAt = 0;
  w.wingmen.forEach((u, i) => {
    u.pos = { x: 400, y: 460 + i * 40 };
    u.heading = 0;
    u.stance = "raid";
    u.learningAction = "fight";
    u.learningDecisionAt = 0;
  });
  w.elapsed = 0;
  return w;
}

assert.deepEqual([...LEARNING_ACTION_ORDER], ["drop", "flee", "fight", "carry", "extract", "hold"], "learning action list stays unchanged");
assert.equal(BALANCE.weaponRange, 160, "weapon range unchanged");
assert.equal(BALANCE.visionRange, 220, "vision range unchanged");
assert.equal(BALANCE.leaderHp, 100, "HP unchanged");
assert.equal(BALANCE.bulletDamage != null, true);

{
  const w = fixture({ wings: 1 });
  const wing = w.wingmen[0]!;
  assert.equal(isCqbUnit(w, wing), true, "true 1x1 learning wingman is a CQB unit");
  assert.equal(isCqbUnit(w, w.leader), false, "manual captain is not a CQB unit");
  w.circuitPlay!.captainTrueOne = true;
  assert.equal(isCqbUnit(w, w.leader), true, "autonomous captain is a CQB unit");
  if (w.enemies[0]) assert.equal(isCqbUnit(w, w.enemies[0]), false, "enemies are not CQB units");
}

{
  const w = fixture({ wings: 1 });
  const wing = w.wingmen[0]!;
  wing.pos = { x: 300, y: 400 };
  getCoverObjects(w).push({ id: "rock", pos: { x: 400, y: 400 }, radius: 30 });
  const path = cqbCornerPath(w, wing, { x: 520, y: 400 });
  assert.ok(path.length >= 2, "blocked straight line uses a corner waypoint");
  assert.ok(path.some((p) => Math.hypot(p.x - 400, p.y - 400) > 30), "corner sits outside the cover");
}

{
  const w = fixture({ wings: 1 });
  const wing = w.wingmen[0]!;
  wing.pos = { x: 300, y: 400 };
  wing.radius = 14;
  const wall = { pos: { x: 350, y: 400 }, heading: 0 };
  w.barricades = { walls: { shield: wall }, jobs: {}, built: 1 };
  assert.ok(wallContact(wall, wing.pos, { x: 1100, y: 400 }, wing.radius + 1), "the long segment hits the barricade");
  const path = cqbCornerPath(w, wing, { x: 1100, y: 400 });
  assert.ok(path.length >= 2, "a barricade on a long segment forces a corner route");
}

{
  const w = fixture({ wings: 1 });
  const wing = w.wingmen[0]!;
  wing.pos = { x: 360, y: 400 };
  wing.heading = 0;
  const enemy = w.enemies[0]!;
  enemy.alive = true;
  enemy.hp = enemy.maxHp;
  enemy.pos = { x: 430, y: 400 };
  updateSquadIntel(w);
  const held = cqbAdjustMove(w, wing, { x: 500, y: 400 }, { fireAt: enemy, intent: { moveTarget: { x: 500, y: 400 }, fireAt: enemy, trySalvage: false } });
  assert.equal(held, null, "stop-to-shoot clears the move target while the enemy is in weapon range");
  assert.equal(cqbRoleOf(w, wing.id), "solo", "one CQB ally stays solo");
  const sidestep = { x: 360, y: 436 };
  const kept = cqbAdjustMove(w, wing, sidestep, { preserveMove: true, fireAt: enemy });
  assert.deepEqual(kept, sidestep, "friendly-fire sidestep stays ahead of stop-to-shoot");
}

{
  const w = fixture({ wings: 1 });
  const wing = w.wingmen[0]!;
  wing.pos = { x: 400, y: 448 };
  wing.heading = -Math.PI / 2;
  wing.stance = "raid";
  wing.learningAction = "fight";
  getCoverObjects(w).push({ id: "rock", pos: { x: 400, y: 400 }, radius: 30 });
  const enemy = w.enemies[0]!;
  enemy.alive = true;
  enemy.hp = enemy.maxHp;
  enemy.pos = { x: 400, y: 300 };
  w.leader.pos = { x: 520, y: 300 };
  w.leader.heading = Math.PI;
  updateSquadIntel(w);
  w.squadIntel!.lastSeen[enemy.id] = { pos: { ...enemy.pos }, t: w.elapsed };
  const peek = cqbAdjustMove(w, wing, { x: 400, y: 520 }, { intent: { moveTarget: { x: 400, y: 520 }, fireAt: null, trySalvage: false } });
  const phase = cqbPhaseOf(w, wing.id);
  assert.ok(phase === "peekOut" || peek != null, "solo unit starts a peek from cover when it cannot see the enemy");
  assert.equal(phase, "peekOut");
}

{
  const w = fixture({ wings: 3 });
  const enemy = w.enemies[0]!;
  enemy.alive = true;
  enemy.hp = enemy.maxHp;
  enemy.pos = { x: 520, y: 400 };
  w.wingmen.forEach((u, i) => {
    u.pos = { x: 360 - i * 30, y: 400 };
    u.heading = 0;
    u.learningAction = "fight";
  });
  updateSquadIntel(w);
  for (const u of w.wingmen) cqbAdjustMove(w, u, { x: 500, y: 400 }, { fireAt: null });
  const roles = w.wingmen.map((u) => cqbRoleOf(w, u.id));
  const advance = roles.filter((r) => r === "advance").length;
  const watch = roles.filter((r) => r === "watch").length;
  assert.ok(advance >= CQB_MIN_ADVANCE, `two-man cell keeps at least ${CQB_MIN_ADVANCE} advancing (got ${advance})`);
  assert.ok(watch >= 1, "three wingmen in combat assign a watcher");
}

{
  const w = fixture({ wings: 1, leaderAuto: true });
  const before = { ...w.leader.pos };
  tickWorld(w, 0.2, { ...idle, move: { x: 1, y: 0 } });
  assert.ok(w.leader.pos.x > before.x, "manual input still moves the autonomous captain");
}

{
  const w = fixture({ wings: 1, leaderAuto: true });
  w.leader.learningAction = "hold";
  w.leader.learningDecisionAt = 10;
  w.leader.moveHeading = 0;
  w.leader.heading = 0;
  w.wingmen[0]!.learningAction = "flee";
  w.wingmen[0]!.learningDecisionAt = 10;
  getCoverObjects(w).push({ id: "rock", pos: { x: 460, y: 400 }, radius: 30 });
  for (let i = 0; i < 8; i++) tickWorld(w, 0.05, idle);
  assert.equal(w.leader.moveHeading, 0, "idle CQB facing leaves the captain travel heading");
}

{
  const w = fixture({ wings: 1 });
  const wing = w.wingmen[0]!;
  wing.pos = { x: 300, y: 400 };
  wing.learningAction = "hold";
  wing.learningDecisionAt = 10;
  wing.stance = "raid";
  getCoverObjects(w).push({ id: "rock", pos: { x: 400, y: 400 }, radius: 30 });
  const start = { ...wing.pos };
  tickWorld(w, 0.2, idle);
  const path = cqbCornerPath(w, { ...wing, pos: start }, { x: 520, y: 400 });
  assert.ok(path.length >= 2, "integration fixture still has a corner path");
}

{
  const w = fixture({ wings: 1 });
  setCqbDebugForce(false);
  assert.deepEqual(cqbDebugMarks(w), [], "normal play hides CQB marks");
  const ctx = new Proxy({ canvas: { width: 720, height: 420, clientWidth: 720 }, globalAlpha: 1 }, {
    get(t, p) {
      if (p === "measureText") return (s: string) => ({ width: String(s).length * 6 });
      return p in t ? (t as Record<string, unknown>)[p as string] : () => {};
    },
    set(t, p, v) { (t as Record<string, unknown>)[p as string] = v; return true; },
  }) as unknown as CanvasRenderingContext2D;
  renderWorld(ctx, w, 720, 420);
  setCqbDebugForce(true);
  cqbAdjustMove(w, w.wingmen[0]!, { x: 500, y: 400 }, { fireAt: null });
  assert.ok(cqbDebugMarks(w).length >= 1, "debug marks exist after a CQB tick");
  setCqbDebugForce(null);
}

console.log("cqbCombat selftest passed");
