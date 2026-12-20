/**
 * CQB overlay for autonomous Explore combat (docs/CQB_AUTO_COMBAT_V0.md).
 * Provisional ★ answers: corners, facing, stop-to-shoot, peek, watch roles.
 * Does not change hit / damage / range / HP, learning actions, or mechLearning.
 * Runtime path/peek/role live off the World object so checkpoints stay unchanged.
 */
import { canvasDebugEnabled } from "@estg/shared";
import { barricadeWorking, wallEntries } from "./barricades";
import { WALL_HALF_THICKNESS, WALL_HALF_WIDTH, worldVector, type Barricade } from "./barricadeGeometry";
import { wreckCarrierId } from "./carry";
import { isWingmanMobileFor } from "./commandUnlock";
import { COVER_RADIUS, getCoverObjects } from "./coverObjects";
import { segmentCircle } from "./geometry";
import { isAutonomousLeader, isLearningWingman, readLearningAction } from "./learning";
import { dist, type Vec2 } from "./math";
import { rangeMul } from "./circuitPlay";
import type { Unit, WingmanIntent, World } from "./types";
import { canSee, enemyVisibleToSquad, LAST_SEEN_SEC, squadIntel } from "./vision";
import { activeStripping } from "./strippingRuntime";

/** Body clearance past a cover rim / wall corner. Connection detail, not a combat stat. */
export const CQB_CORNER_GAP = 8;
/** Corner pause and peek exposure, matching the research peek window. */
export const CQB_CORNER_PAUSE_SEC = 0.2;
export const CQB_PEEK_SEC = 0.2;
export const CQB_PEEK_GAP_SEC = 0.4;
export const CQB_PEEK_STEP = 10;
export const CQB_MIN_ADVANCE = 2;
const PATH_REPLAN_DIST = 12;
const ARRIVE = 6;
const CIRCLE_CORNERS = 8;

export type CqbRole = "solo" | "advance" | "watch";

export type CqbDebugMark = {
  unitId: string;
  role: CqbRole;
  peeking: boolean;
  corner: Vec2 | null;
};

type CqbPhase = "idle" | "cornerPause" | "peekOut" | "peekBack";

type CqbUnitMem = {
  role: CqbRole;
  phase: CqbPhase;
  path: Vec2[];
  goal: Vec2 | null;
  pauseUntil: number;
  peekHome: Vec2 | null;
  peekOut: Vec2 | null;
  peekUntil: number;
  peekReadyAt: number;
  corner: Vec2 | null;
  faceWant: number | null;
};

type CqbWorldMem = {
  units: Map<string, CqbUnitMem>;
  rolesTick: number;
};

const worlds = new WeakMap<World, CqbWorldMem>();
let debugForce: boolean | null = null;

export function setCqbDebugForce(value: boolean | null): void {
  debugForce = value;
}

export function cqbDebugVisible(): boolean {
  if (debugForce != null) return debugForce;
  try {
    const loc = (globalThis as { location?: { search?: string; hostname?: string } }).location;
    if (!loc) return false;
    return canvasDebugEnabled(loc.search ?? "", loc.hostname ?? "");
  } catch {
    return false;
  }
}

function memOf(world: World): CqbWorldMem {
  let m = worlds.get(world);
  if (!m) {
    m = { units: new Map(), rolesTick: -1 };
    worlds.set(world, m);
  }
  return m;
}

function unitMem(world: World, id: string): CqbUnitMem {
  const m = memOf(world);
  let u = m.units.get(id);
  if (!u) {
    u = {
      role: "solo",
      phase: "idle",
      path: [],
      goal: null,
      pauseUntil: 0,
      peekHome: null,
      peekOut: null,
      peekUntil: 0,
      peekReadyAt: 0,
      corner: null,
      faceWant: null,
    };
    m.units.set(id, u);
  }
  return u;
}

export function isCqbUnit(world: World, unit: Unit): boolean {
  if (!unit.alive || unit.kind === "enemy") return false;
  if (wreckCarrierId(world, unit.id)) return false;
  if (barricadeWorking(world, unit.id) || activeStripping(world, unit.id)) return false;
  if (unit.kind === "leader") return isAutonomousLeader(world, unit);
  if (!isLearningWingman(unit) || unit.holdOrder) return false;
  if (!world.circuitPlay?.wingTrueOne[unit.id]) return false;
  return isWingmanMobileFor(world, unit.id);
}

function livingCqbAllies(world: World): Unit[] {
  return [world.leader, ...world.wingmen].filter((u) => u?.alive && isCqbUnit(world, u));
}

function inCombat(world: World): boolean {
  if (world.enemies.some((e) => e.alive && enemyVisibleToSquad(world, e))) return true;
  const last = squadIntel(world).lastSeen;
  return Object.values(last).some((m) => world.elapsed - m.t <= LAST_SEEN_SEC);
}

function threatPos(world: World, unit: Unit): Vec2 | null {
  let best: Vec2 | null = null;
  let bestD = Infinity;
  for (const e of world.enemies) {
    if (!e.alive) continue;
    if (!(enemyVisibleToSquad(world, e) || canSee(world, unit, e.pos))) continue;
    const d = dist(unit.pos, e.pos);
    if (d < bestD) {
      bestD = d;
      best = e.pos;
    }
  }
  if (best) return best;
  const last = squadIntel(world).lastSeen;
  for (const m of Object.values(last)) {
    if (world.elapsed - m.t > LAST_SEEN_SEC) continue;
    const d = dist(unit.pos, m.pos);
    if (d < bestD) {
      bestD = d;
      best = m.pos;
    }
  }
  return best;
}

function coverCorners(world: World, unit: Unit): Vec2[] {
  const gap = unit.radius + CQB_CORNER_GAP;
  const out: Vec2[] = [];
  for (const c of getCoverObjects(world)) {
    const r = c.radius + gap;
    for (let i = 0; i < CIRCLE_CORNERS; i++) {
      const a = (Math.PI * 2 * i) / CIRCLE_CORNERS;
      out.push({ x: c.pos.x + Math.cos(a) * r, y: c.pos.y + Math.sin(a) * r });
    }
  }
  for (const [, wall] of wallEntries(world)) {
    out.push(...wallCorners(wall, gap));
  }
  return out;
}

function wallCorners(wall: Barricade, gap: number): Vec2[] {
  const hx = WALL_HALF_THICKNESS + gap;
  const hy = WALL_HALF_WIDTH + gap;
  return [
    [-hx, -hy],
    [-hx, hy],
    [hx, -hy],
    [hx, hy],
  ].map(([x, y]) => {
    const v = worldVector(wall, { x: x!, y: y! });
    return { x: wall.pos.x + v.x, y: wall.pos.y + v.y };
  });
}

function segmentHitsCover(world: World, a: Vec2, b: Vec2, inflate: number): boolean {
  for (const c of getCoverObjects(world)) {
    const t = segmentCircle(a, b, c.pos, c.radius + inflate);
    if (t != null && t > 1e-4 && t < 1 - 1e-4) return true;
  }
  for (const [, wall] of wallEntries(world)) {
    if (wallSegmentHit(wall, a, b, inflate)) return true;
  }
  return false;
}

function wallSegmentHit(wall: Barricade, a: Vec2, b: Vec2, inflate: number): boolean {
  const steps = 8;
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    const p = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
    const c = Math.cos(wall.heading);
    const s = Math.sin(wall.heading);
    const lx = (p.x - wall.pos.x) * c + (p.y - wall.pos.y) * s;
    const ly = -(p.x - wall.pos.x) * s + (p.y - wall.pos.y) * c;
    const dx = Math.max(0, Math.abs(lx) - WALL_HALF_THICKNESS);
    const dy = Math.max(0, Math.abs(ly) - WALL_HALF_WIDTH);
    if (Math.hypot(dx, dy) < inflate) return true;
  }
  return false;
}

function blocked(world: World, unit: Unit, a: Vec2, b: Vec2): boolean {
  return segmentHitsCover(world, a, b, unit.radius + 1);
}

/** Corner graph; edge cost is squared length, as in the research boundRoute. */
export function cqbCornerPath(world: World, unit: Unit, goal: Vec2): Vec2[] {
  if (!blocked(world, unit, unit.pos, goal)) return [{ ...goal }];
  const nodes: Vec2[] = [{ ...unit.pos }, ...coverCorners(world, unit), { ...goal }];
  const n = nodes.length;
  const distN = new Float64Array(n).fill(Infinity);
  const prev = new Int32Array(n).fill(-1);
  const done = new Uint8Array(n);
  distN[0] = 0;
  for (;;) {
    let u = -1;
    for (let i = 0; i < n; i++) if (!done[i] && (u < 0 || distN[i]! < distN[u]!)) u = i;
    if (u < 0 || distN[u] === Infinity || u === n - 1) break;
    done[u] = 1;
    for (let v = 0; v < n; v++) {
      if (done[v] || u === v) continue;
      if (blocked(world, unit, nodes[u]!, nodes[v]!)) continue;
      const dx = nodes[v]!.x - nodes[u]!.x;
      const dy = nodes[v]!.y - nodes[u]!.y;
      const d = distN[u]! + dx * dx + dy * dy;
      if (d < distN[v]!) {
        distN[v] = d;
        prev[v] = u;
      }
    }
  }
  if (distN[n - 1] === Infinity) return [{ ...goal }];
  const path: Vec2[] = [];
  for (let v = prev[n - 1]!; v > 0; v = prev[v]!) path.unshift({ ...nodes[v]! });
  path.push({ ...goal });
  return path;
}

function nearestCover(world: World, pos: Vec2): { pos: Vec2; radius: number } | null {
  let best: { pos: Vec2; radius: number } | null = null;
  let bestD = Infinity;
  for (const c of getCoverObjects(world)) {
    const d = dist(pos, c.pos) - c.radius;
    if (d < bestD) {
      bestD = d;
      best = c;
    }
  }
  for (const [, wall] of wallEntries(world)) {
    const d = dist(pos, wall.pos) - WALL_HALF_WIDTH;
    if (d < bestD) {
      bestD = d;
      best = { pos: wall.pos, radius: WALL_HALF_WIDTH };
    }
  }
  return best;
}

function nearCover(world: World, unit: Unit): boolean {
  const c = nearestCover(world, unit.pos);
  if (!c) return false;
  return dist(unit.pos, c.pos) <= c.radius + unit.radius + 16;
}

function deadAngleFace(world: World, unit: Unit): number | null {
  const threat = threatPos(world, unit);
  if (threat) return Math.atan2(threat.y - unit.pos.y, threat.x - unit.pos.x);
  const c = nearestCover(world, unit.pos);
  if (!c) return null;
  return Math.atan2(c.pos.y - unit.pos.y, c.pos.x - unit.pos.x) + Math.PI;
}

function watchCorner(world: World, unit: Unit, threat: Vec2): Vec2 | null {
  const corners = coverCorners(world, unit);
  let best: Vec2 | null = null;
  let bestScore = Infinity;
  for (const p of corners) {
    if (blocked(world, unit, p, threat) && dist(p, threat) > COVER_RADIUS) continue;
    const score = dist(unit.pos, p) + dist(p, threat) * 0.15;
    if (score < bestScore) {
      bestScore = score;
      best = p;
    }
  }
  return best;
}

function assignRoles(world: World): void {
  const mem = memOf(world);
  if (mem.rolesTick === world.elapsed) return;
  mem.rolesTick = world.elapsed;
  const allies = livingCqbAllies(world);
  for (const u of allies) unitMem(world, u.id).role = "solo";
  if (allies.length < 2 || !inCombat(world)) return;
  const threat =
    allies.map((u) => threatPos(world, u)).find((p) => p != null) ??
    world.enemies.find((e) => e.alive)?.pos ??
    null;
  if (!threat) return;
  const ranked = allies.slice().sort((a, b) => dist(a.pos, threat) - dist(b.pos, threat) || (a.id < b.id ? -1 : 1));
  const advanceN = Math.min(ranked.length, Math.max(CQB_MIN_ADVANCE, 1));
  ranked.forEach((u, i) => {
    unitMem(world, u.id).role = i < advanceN ? "advance" : "watch";
  });
  const advance = ranked.filter((u) => unitMem(world, u.id).role === "advance");
  if (advance.length < CQB_MIN_ADVANCE) {
    for (const u of ranked) {
      if (advance.length >= CQB_MIN_ADVANCE) break;
      if (unitMem(world, u.id).role === "watch") {
        unitMem(world, u.id).role = "advance";
        advance.push(u);
      }
    }
  }
}

function wantsPeek(world: World, unit: Unit, intent: WingmanIntent | null): boolean {
  if (unit.salvageId) return false;
  if (intent?.trySalvage) return false;
  if (unit.kind === "leader") {
    const a = readLearningAction(unit);
    return a === "fight" || a === "hold";
  }
  if (isLearningWingman(unit)) {
    const a = readLearningAction(unit);
    if (a === "fight") return true;
    if (a === "hold") return unit.stance === "raid" || unit.stance === "patrol";
    return false;
  }
  return false;
}

function seesAnyEnemy(world: World, unit: Unit): boolean {
  return world.enemies.some((e) => e.alive && canSee(world, unit, e.pos));
}

function fireHold(world: World, unit: Unit, fireAt: Unit | null): boolean {
  if (!fireAt?.alive) return false;
  const reach = world.balance.weaponRange * rangeMul(world, unit.id);
  if (dist(unit.pos, fireAt.pos) > reach) return false;
  return canSee(world, unit, fireAt.pos) || enemyVisibleToSquad(world, fireAt);
}

function ensurePath(world: World, unit: Unit, goal: Vec2, mem: CqbUnitMem): void {
  const stale = !mem.goal || dist(mem.goal, goal) > PATH_REPLAN_DIST || mem.path.length === 0;
  if (!stale) return;
  mem.goal = { ...goal };
  mem.path = cqbCornerPath(world, unit, goal);
  mem.corner = mem.path.length > 1 ? { ...mem.path[0]! } : null;
}

function followPath(world: World, unit: Unit, mem: CqbUnitMem): Vec2 | null {
  if (world.elapsed < mem.pauseUntil) return null;
  while (mem.path.length > 0 && dist(unit.pos, mem.path[0]!) <= ARRIVE) {
    const reached = mem.path.shift()!;
    const more = mem.path.length > 0;
    if (more) {
      mem.pauseUntil = world.elapsed + CQB_CORNER_PAUSE_SEC;
      mem.phase = "cornerPause";
      mem.corner = { ...reached };
      const next = mem.path[0]!;
      mem.faceWant = Math.atan2(next.y - unit.pos.y, next.x - unit.pos.x);
      return null;
    }
    mem.phase = "idle";
    mem.corner = null;
  }
  if (mem.phase === "cornerPause" && world.elapsed >= mem.pauseUntil) mem.phase = "idle";
  const next = mem.path[0] ?? mem.goal;
  if (next) mem.corner = mem.path.length > 1 ? { ...next } : mem.corner;
  return next ? { ...next } : null;
}

function peekTarget(world: World, unit: Unit, mem: CqbUnitMem, dt: number): Vec2 | null {
  void dt;
  const threat = threatPos(world, unit);
  if (mem.phase === "peekOut") {
    if (!mem.peekOut || world.elapsed >= mem.peekUntil || dist(unit.pos, mem.peekOut) <= ARRIVE) {
      mem.phase = "peekBack";
      mem.peekUntil = world.elapsed + CQB_PEEK_SEC;
    } else {
      mem.faceWant = threat ? Math.atan2(threat.y - unit.pos.y, threat.x - unit.pos.x) : mem.faceWant;
      return { ...mem.peekOut };
    }
  }
  if (mem.phase === "peekBack") {
    if (!mem.peekHome || dist(unit.pos, mem.peekHome) <= ARRIVE || world.elapsed >= mem.peekUntil + CQB_PEEK_SEC) {
      mem.phase = "idle";
      mem.peekHome = null;
      mem.peekOut = null;
      mem.peekReadyAt = world.elapsed + CQB_PEEK_GAP_SEC;
      return null;
    }
    return { ...mem.peekHome };
  }
  if (world.elapsed < mem.peekReadyAt) return null;
  if (!nearCover(world, unit) || seesAnyEnemy(world, unit) || !threat) return null;
  const cover = nearestCover(world, unit.pos);
  if (!cover) return null;
  const away = Math.atan2(unit.pos.y - cover.pos.y, unit.pos.x - cover.pos.x);
  const side = Math.atan2(threat.y - cover.pos.y, threat.x - cover.pos.x);
  const ang = away + Math.sign(Math.sin(side - away) || 1) * 0.7;
  const out = {
    x: cover.pos.x + Math.cos(ang) * (cover.radius + unit.radius + CQB_PEEK_STEP),
    y: cover.pos.y + Math.sin(ang) * (cover.radius + unit.radius + CQB_PEEK_STEP),
  };
  mem.phase = "peekOut";
  mem.peekHome = { ...unit.pos };
  mem.peekOut = out;
  mem.peekUntil = world.elapsed + CQB_PEEK_SEC;
  mem.faceWant = Math.atan2(threat.y - unit.pos.y, threat.x - unit.pos.x);
  mem.corner = { ...out };
  return out;
}

export type CqbMoveOpts = {
  preserveMove?: boolean;
  fireAt?: Unit | null;
  intent?: WingmanIntent | null;
};

/**
 * Rewrite this frame's move target. `preserveMove` keeps an existing safety /
 * order target and only applies stop-to-shoot.
 */
export function cqbAdjustMove(
  world: World,
  unit: Unit,
  moveTarget: Vec2 | null,
  opts: CqbMoveOpts = {},
): Vec2 | null {
  if (!isCqbUnit(world, unit)) return moveTarget;
  assignRoles(world);
  const mem = unitMem(world, unit.id);
  const fireAt = opts.fireAt ?? opts.intent?.fireAt ?? null;
  if (fireHold(world, unit, fireAt)) {
    mem.faceWant = fireAt ? Math.atan2(fireAt.pos.y - unit.pos.y, fireAt.pos.x - unit.pos.x) : mem.faceWant;
    return null;
  }
  if (opts.preserveMove) return moveTarget;

  if (mem.role === "watch") {
    const threat = threatPos(world, unit);
    if (threat) {
      const hold = watchCorner(world, unit, threat) ?? moveTarget;
      mem.faceWant = Math.atan2(threat.y - unit.pos.y, threat.x - unit.pos.x);
      if (hold && dist(unit.pos, hold) <= ARRIVE + 4) {
        mem.corner = { ...hold };
        return null;
      }
      if (hold) {
        if (!blocked(world, unit, unit.pos, hold)) return { ...hold };
        ensurePath(world, unit, hold, mem);
        return followPath(world, unit, mem);
      }
    }
  }

  if (wantsPeek(world, unit, opts.intent ?? null) && mem.role !== "watch") {
    const peek = peekTarget(world, unit, mem, 0);
    if (peek) return peek;
  } else if (mem.phase === "peekOut" || mem.phase === "peekBack") {
    mem.phase = "idle";
    mem.peekHome = null;
    mem.peekOut = null;
  }

  if (!moveTarget) {
    mem.faceWant = deadAngleFace(world, unit);
    return null;
  }
  // Open ground: keep the live intent target. Caching it made patrol / escort
  // stall when the goal drifted a few units (moveToward stops inside 4).
  if (!blocked(world, unit, unit.pos, moveTarget)) {
    mem.path = [];
    mem.goal = { ...moveTarget };
    mem.corner = null;
    mem.faceWant = Math.atan2(moveTarget.y - unit.pos.y, moveTarget.x - unit.pos.x);
    return { ...moveTarget };
  }
  ensurePath(world, unit, moveTarget, mem);
  const next = followPath(world, unit, mem);
  if (next) mem.faceWant = Math.atan2(next.y - unit.pos.y, next.x - unit.pos.x);
  else mem.faceWant = deadAngleFace(world, unit);
  return next;
}

/** After movement and fire, set idle muzzle direction. Aim still wins in updateFacing. */
export function applyCqbFacing(world: World): void {
  for (const u of livingCqbAllies(world)) {
    const mem = unitMem(world, u.id);
    const moving = Math.hypot(u.vel.x, u.vel.y) > 1;
    if (moving) continue;
    const want = mem.faceWant ?? deadAngleFace(world, u);
    if (want == null) continue;
    // Formation uses moveHeading. Idle muzzle aim must not rewrite the travel heading.
    if (u.aimWant == null) u.aimWant = want;
  }
}

export function cqbDebugMarks(world: World): CqbDebugMark[] {
  if (!cqbDebugVisible()) return [];
  const out: CqbDebugMark[] = [];
  for (const u of livingCqbAllies(world)) {
    const mem = memOf(world).units.get(u.id);
    if (!mem) continue;
    out.push({
      unitId: u.id,
      role: mem.role,
      peeking: mem.phase === "peekOut" || mem.phase === "peekBack",
      corner: mem.corner ? { ...mem.corner } : null,
    });
  }
  return out;
}

export function cqbRoleOf(world: World, unitId: string): CqbRole {
  return memOf(world).units.get(unitId)?.role ?? "solo";
}

export function cqbPhaseOf(world: World, unitId: string): CqbPhase {
  return memOf(world).units.get(unitId)?.phase ?? "idle";
}
