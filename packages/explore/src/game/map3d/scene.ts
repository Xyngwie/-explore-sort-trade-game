/**
 * 3D sortie map, PR-2a (docs/3D_SORTIE_MAP_V0.md). Pure and DOM-free: turns the World into what the
 * lazy WebGL renderer draws (boxes + flat ground decals) and what the 2D overlay writes (labels).
 * Same visibility rules as render.ts (renderWorld stays the 2D map, unchanged). Reads only.
 * 3D axes: world x → x, world y → z, height → y (ground at y = 0).
 */
import { cameraViewProj, mat4Transform, newOrbitCamera, unprojectToGround, VIEW3D_ELEVATION_RAD, VIEW3D_FOV_RAD, type Mat4, type OrbitCamera } from "@estg/shared";
import { wallEntries } from "../barricades";
import { shieldItem } from "../shieldOperations";
import { groundShieldGroups } from "../../ui/shieldPanel";
import { wreckWasStripped } from "../strippingRuntime";
import { equippedShield } from "../shields";
import { combatFeedback, feedbackLabel } from "../combatFeedback";
import { COLORS, MECH_R, SHAPE_SIZE, type MechShape } from "../mapShapes";
import { fogCols, fogGrey, fogRows, ghostOf, GHOST_ALPHA, lastSeenFade, squadIntel, squadSees, viewRange, type GhostKind, FRONT_HALF_RAD, FRONT_RANGE_MUL, PERIPHERY_HALF_RAD } from "../vision";
import { fieldRectOf } from "../fieldBounds";
import { strayShown, strayStoppedLabel, strayWreckLabel } from "../strayScatter";
import { layoutLabels } from "../labelLayout";
import { extractionProgressPct } from "../../extractProgress";
import { FORCED_RESCUE_RING, forcedRescueRing } from "../rescue";
import { wreckLabel } from "../wrecks";
import { carriedWreckIds, wreckCarrierId } from "../carry";
import { getCoverObjects } from "../coverObjects";
import { STANCE_LABEL, type Unit, type World } from "../types";
import { isWingmanMobileFor } from "../commandUnlock";
import { QUESTION_COLOR, QUESTION_FONT, questionAlpha, wingStanceTagJa } from "../lockedOrder";
import { enemyDisplayNameJa } from "../enemyIdentity";
import { STATUS_BADGE_COLOR, STATUS_BADGE_PX, wingmanStatusLine } from "../statusBadges";
import { activeCommandRings } from "../platoonCommand";
import { isEnemySeen } from "../render";

export type Rgba = [number, number, number, number];
/** Box standing on y0, size w (local x) × d (local z) × h, turned by `rot` (world heading, radians). */
export type Box3 = { x: number; z: number; y0: number; w: number; d: number; h: number; rot: number; color: Rgba };
/** Flat decals on the ground (drawn in order, blended, no depth write). */
export type Decal =
  | { kind: "disc"; x: number; z: number; r: number; color: Rgba; a0?: number; a1?: number }
  | { kind: "ring"; x: number; z: number; r: number; width: number; color: Rgba; dash?: [number, number]; a0?: number; a1?: number }
  | { kind: "rect"; x: number; z: number; w: number; d: number; color: Rgba }
  | { kind: "poly"; pts: [number, number][]; width: number; color: Rgba }
  | { kind: "line"; x0: number; z0: number; x1: number; z1: number; width: number; color: Rgba };
export type Map3dScene = { field: { minX: number; minY: number; maxX: number; maxY: number }; decals: Decal[]; boxes: Box3[]; particles: { x: number; z: number; y: number }[]; /** 4: units fully hidden behind a placed shield, drawn as a faint see-through outline. */ xray: Box3[] };
export type Vec3 = [number, number, number];

/** Segment a→b crosses the placed shield `w` (a box WALL_H high)? Slab test in the wall's own axes. */
export function segmentHitsWall(w: { pos: { x: number; y: number }; heading: number }, a: Vec3, b: Vec3): boolean {
  const c = Math.cos(w.heading), s = Math.sin(w.heading);
  const loc = (p: Vec3): Vec3 => { const x = p[0] - w.pos.x, z = p[2] - w.pos.y; return [x * c + z * s, p[1], -x * s + z * c]; };
  const p = loc(a), q = loc(b), lo = [-4, 0, -30], hi = [4, WALL_H, 30];
  let t0 = 0, t1 = 1;
  for (let i = 0; i < 3; i++) {
    const d = q[i]! - p[i]!;
    if (Math.abs(d) < 1e-9) { if (p[i]! < lo[i]! || p[i]! > hi[i]!) return false; continue; }
    let ta = (lo[i]! - p[i]!) / d, tb = (hi[i]! - p[i]!) / d;
    if (ta > tb) [ta, tb] = [tb, ta];
    t0 = Math.max(t0, ta); t1 = Math.min(t1, tb);
    if (t0 > t1) return false;
  }
  return true;
}
/** 4 = A: a rover is fully hidden when every sample point on its body (top, sides, front, back) is behind some placed shield as seen from the eye. */
export function fullyHiddenBehindWalls(walls: { pos: { x: number; y: number }; heading: number }[], eye: Vec3, pos: { x: number; y: number }, r: number): boolean {
  if (walls.length === 0) return false;
  const pts: Vec3[] = [[pos.x, ROVER_H, pos.y], [pos.x - r * 0.7, ROVER_H * 0.6, pos.y], [pos.x + r * 0.7, ROVER_H * 0.6, pos.y], [pos.x, ROVER_H * 0.6, pos.y - r * 0.7], [pos.x, ROVER_H * 0.6, pos.y + r * 0.7]];
  return pts.every((p) => walls.some((w) => segmentHitsWall(w, eye, p)));
}

/* ---- sizes (docs/3D_SORTIE_MAP_V0.md §2, 神宮決定 2026-11-28) ---- */
export const ROVER_H = MECH_R * 1.6; // rover body height (2× radius ≈ 28 → a little lower reads better at 50°)
export const RUBBLE_MAX_H = ROVER_H * 0.6; // 2: lower than a rover
export const WALL_H = ROVER_H; // 3 = B: as high as a rover (神宮決定 2026-11-28)
export const CONTAINER = { w: 16, h: 9 }; // 5: low box, 16px
export const SUPPLY = { w: MECH_R * SHAPE_SIZE.supply * 2, h: 7 }; // 6
export const CIRCUIT = { w: 8, h: 5 }; // 6: one size smaller, white
export const WRECK_H = ROVER_H * 0.35; // 6: squashed rover
export const SHOT = 4;
export const POST_H = ROVER_H * 0.4; // 15 = B: low posts // 10: small 3D bead
export const MARKER_Y = 0; // decals lie on the ground

export function rgba(hex: string, a = 1): Rgba {
  const h = hex.replace("#", "");
  const n = (i: number) => parseInt(h.slice(i, i + 2), 16) / 255;
  const al = h.length >= 8 ? n(6) : 1;
  return [n(0), n(2), n(4), al * a];
}
const withA = (c: Rgba, a: number): Rgba => [c[0], c[1], c[2], c[3] * a];

/* ---- camera (shared by the renderer, the overlay and taps) ---- */
/**
 * PR-2a static camera: looks at the centre of the 2D view rectangle (`world.camera` under the zoom),
 * 50° elevation, yaw 0 (screen up = world north, like 2D; N1 神宮決定 2026-11-28 — modes come in PR-2b), and a distance
 * that fits the view width at the target.
 */
export function mapCamera3d(cam: { x: number; y: number; w: number; h: number }, aspect: number): OrbitCamera {
  const a = aspect > 0 ? aspect : 720 / 420;
  const d = cam.w / (2 * Math.tan(VIEW3D_FOV_RAD / 2) * a);
  const c = newOrbitCamera([cam.x + cam.w / 2, 0, cam.y + cam.h / 2], d, { elevation: VIEW3D_ELEVATION_RAD, yaw: 0 });
  c.distance = d;
  return c;
}
export function mapViewProj(cam: { x: number; y: number; w: number; h: number }, aspect: number): Mat4 { return cameraViewProj(mapCamera3d(cam, aspect), aspect); }
/** World point (x, height, y) → point inside rect `r` (CSS px); null when behind the eye. */
export function projectMap(vp: Mat4, r: { x: number; y: number; w: number; h: number }, x: number, h: number, y: number): { x: number; y: number } | null {
  const p = mat4Transform(vp, x, h, y, 1);
  if (p[3] <= 1e-6) return null;
  return { x: r.x + ((p[0] / p[3] + 1) / 2) * r.w, y: r.y + ((1 - p[1] / p[3]) / 2) * r.h };
}
/** Point inside rect `r` → world ground point (taps in 3D). */
export function unprojectMap(vp: Mat4, r: { x: number; y: number; w: number; h: number }, px: number, py: number): { x: number; y: number } | null {
  if (r.w <= 0 || r.h <= 0) return null;
  const g = unprojectToGround(vp, ((px - r.x) / r.w) * 2 - 1, 1 - ((py - r.y) / r.h) * 2);
  return g ? { x: g[0], y: g[1] } : null;
}

/* ---- scene ---- */
const shapePts = (shape: MechShape, x: number, z: number, r: number): [number, number][] => {
  const n = shape === "hexagon" ? 6 : 3;
  const a0 = shape === "hexagon" ? 0 : shape === "triangle" ? -Math.PI / 2 : Math.PI / 2;
  return Array.from({ length: n }, (_, i) => { const a = a0 + (Math.PI * 2 * i) / n; return [x + Math.cos(a) * r, z + Math.sin(a) * r] as [number, number]; });
};

export function buildMap3dScene(world: World, view: { x: number; y: number; w: number; h: number } = world.camera, eye: Vec3 | null = null): Map3dScene {
  const decals: Decal[] = [], boxes: Box3[] = [], particles: Map3dScene["particles"] = [], xray: Box3[] = [];
  const walls = eye ? wallEntries(world).filter(([key, b]) => squadSees(world, b.pos) && shieldItem(world, key)).map(([, b]) => b) : [];
  const field = fieldRectOf(world.balance);
  const shadow = (x: number, z: number, r: number, a = 1) => decals.push({ kind: "disc", x: x + r * 0.18, z: z + r * 0.12, r: r * 1.05, color: [0, 0, 0, 0.22 * a] });
  const seenOrGhost = (kind: GhostKind, id: string, pos: { x: number; y: number }) => {
    if (squadSees(world, pos)) return { pos, alpha: 1 };
    const g = ghostOf(world, kind, id);
    return g ? { pos: g.pos, alpha: GHOST_ALPHA } : null;
  };
  const rover = (x: number, z: number, r: number, body: Rgba, heading: number | null, alpha = 1) => {
    shadow(x, z, r, alpha);
    const from = boxes.length;
    const rot = heading ?? 0, c = withA(body, alpha), dark: Rgba = [body[0] * 0.55, body[1] * 0.55, body[2] * 0.55, body[3] * alpha];
    boxes.push({ x, z, y0: 0, w: r * 1.7, d: r * 1.5, h: ROVER_H * 0.35, rot, color: dark }); // tracks
    boxes.push({ x, z, y0: ROVER_H * 0.35, w: r * 1.4, d: r * 1.2, h: ROVER_H * 0.4, rot, color: c }); // hull
    boxes.push({ x: x - Math.cos(rot) * r * 0.15, z: z - Math.sin(rot) * r * 0.15, y0: ROVER_H * 0.75, w: r * 0.8, d: r * 0.75, h: ROVER_H * 0.25, rot, color: c }); // turret
    if (heading != null) boxes.push({ x: x + Math.cos(rot) * r * 0.65, z: z + Math.sin(rot) * r * 0.65, y0: ROVER_H * 0.8, w: r * 0.9, d: r * 0.18, h: r * 0.18, rot, color: dark }); // gun
    // 4 = A: fully hidden behind placed shields → the same boxes again as a faint see-through outline.
    if (eye && fullyHiddenBehindWalls(walls, eye, { x, y: z }, r)) for (const b of boxes.slice(from)) xray.push({ ...b, color: [b.color[0], b.color[1], b.color[2], 0.3 * alpha] });
  };
  const markers = (u: { pos: { x: number; y: number }; heading: number }, r: number, color: string, shape: MechShape, facing: boolean) => {
    const c = rgba(color);
    decals.push({ kind: "poly", pts: shapePts(shape, u.pos.x, u.pos.y, r), width: 2, color: c });
    if (facing) decals.push({ kind: "line", x0: u.pos.x, z0: u.pos.y, x1: u.pos.x + Math.cos(u.heading) * r * 1.6, z1: u.pos.y + Math.sin(u.heading) * r * 1.6, width: 2, color: c });
  };
  const wreck = (x: number, z: number, r: number, alpha: number, own: boolean, scale = 1, y0 = 0) => {
    if (y0 === 0) shadow(x, z, r, alpha);
    const g = withA(rgba(COLORS.wreck), alpha);
    boxes.push({ x, z, y0, w: r * 1.6 * scale, d: r * 1.4 * scale, h: WRECK_H * scale, rot: 0.35, color: g });
    boxes.push({ x: x + r * 0.2, z: z - r * 0.1, y0: y0 + WRECK_H * scale, w: r * 0.7 * scale, d: r * 0.6 * scale, h: WRECK_H * 0.5 * scale, rot: -0.3, color: g });
    if (own && y0 === 0) decals.push({ kind: "ring", x, z, r, width: 2, color: withA(rgba(COLORS.ownWreckOutline), alpha) });
  };
  const equipped = (u: Unit) => {
    const e = equippedShield(world, u);
    if (!e) return;
    const a = Math.min(1, e.shield.hp / e.shield.maxHp), rr = u.radius + 4;
    boxes.push({ x: u.pos.x + Math.cos(u.heading) * rr, z: u.pos.y + Math.sin(u.heading) * rr, y0: 0, w: 3, d: u.radius * 2, h: ROVER_H * 0.7, rot: u.heading, color: withA(rgba("#9aa4ae"), a) });
  };

  // 15 = B: low posts with a light on top, only at the camp and the return (boarding) circle.
  const posts = (x: number, z: number, r: number, light: Rgba) => {
    const n = 6;
    for (let i = 0; i < n; i++) {
      const a = (Math.PI * 2 * i) / n - Math.PI / 2, px = x + Math.cos(a) * r, pz = z + Math.sin(a) * r;
      boxes.push({ x: px, z: pz, y0: 0, w: 3, d: 3, h: POST_H, rot: 0, color: rgba("#59636e") });
      boxes.push({ x: px, z: pz, y0: POST_H, w: 4, d: 4, h: 3, rot: 0, color: light });
    }
  };
  // Cover objects (2): dashed boundary + a low heap of broken boxes.
  for (const cv of getCoverObjects(world)) {
    decals.push({ kind: "ring", x: cv.pos.x, z: cv.pos.y, r: cv.radius, width: 1, color: rgba("#8fa7b544"), dash: [5, 5] });
    shadow(cv.pos.x, cv.pos.y, cv.radius * 0.7);
    let seed = 0; for (const ch of cv.id) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
    const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    for (let i = 0; i < 7; i++) {
      const a = (Math.PI * 2 * i) / 7 + rnd() * 0.5, rr = cv.radius * (0.2 + 0.4 * rnd());
      const s = cv.radius * (0.28 + 0.18 * rnd());
      boxes.push({ x: cv.pos.x + Math.cos(a) * rr, z: cv.pos.y + Math.sin(a) * rr, y0: 0, w: s, d: s * (0.7 + 0.4 * rnd()), h: RUBBLE_MAX_H * (0.45 + 0.55 * rnd()), rot: rnd() * Math.PI, color: rgba(i % 2 ? "#66737a" : "#566168") });
    }
  }
  const warn = forcedRescueRing(world);
  if (warn) decals.push({ kind: "ring", x: warn.center.x, z: warn.center.y, r: warn.radius, width: 1, color: rgba(FORCED_RESCUE_RING) });
  if (world.boarding) {
    const b = world.boarding, arrived = b.cargoArrived;
    decals.push({ kind: "disc", x: b.center.x, z: b.center.y, r: b.radius, color: rgba(arrived ? "#3dd68c33" : "#3d8bfd22") });
    decals.push({ kind: "ring", x: b.center.x, z: b.center.y, r: b.radius, width: 2, color: rgba(arrived ? "#3dd68c" : "#3d8bfd"), dash: [8, 6] });
    const liftEta = Math.max(0, world.balance.boardingCargoDelaySec + world.balance.boardingLiftOffDelaySec - (world.elapsed - b.requestedAt));
    const pct = extractionProgressPct(liftEta, world.balance.boardingCargoDelaySec, world.balance.boardingLiftOffDelaySec);
    posts(b.center.x, b.center.y, b.radius, rgba(arrived ? "#3dd68c" : "#3d8bfd"));
    if (pct > 0) decals.push({ kind: "ring", x: b.center.x, z: b.center.y, r: Math.max(4, b.radius - 5), width: 4, color: rgba(arrived ? "#3dd68c" : "#7eb6ff"), a0: -Math.PI / 2, a1: -Math.PI / 2 + Math.PI * 2 * (pct / 100) });
  }
  if (world.camp) {
    const c = world.camp;
    if (c.stashedCount > 0) {
      decals.push({ kind: "disc", x: c.pos.x, z: c.pos.y, r: world.balance.campAuraRadius, color: rgba("#c9a22722") });
      decals.push({ kind: "ring", x: c.pos.x, z: c.pos.y, r: world.balance.campAuraRadius, width: 1, color: rgba("#e8c54755") });
    }
    decals.push({ kind: "disc", x: c.pos.x, z: c.pos.y, r: 22, color: rgba("#c9a22744") });
    decals.push({ kind: "ring", x: c.pos.x, z: c.pos.y, r: 22, width: 2, color: rgba("#e8c547"), dash: [4, 4] });
    posts(c.pos.x, c.pos.y, 22, rgba("#e8c547"));
  }
  // Fog (12): same cells and greys as 2D, as a grey film on the ground. Range = the view plus a margin (perspective shows a bit more).
  {
    const cell = world.balance.fogCell, cols = fogCols(world), rows = fogRows(world);
    const mx = view.w * 0.6, my = view.h * 0.9;
    const c0 = Math.max(0, Math.floor((view.x - mx - field.minX) / cell)), c1 = Math.min(cols - 1, Math.floor((view.x + view.w + mx - field.minX) / cell));
    const r0 = Math.max(0, Math.floor((view.y - my - field.minY) / cell)), r1 = Math.min(rows - 1, Math.floor((view.y + view.h + my * 0.4 - field.minY) / cell));
    for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) {
      const g = fogGrey(world, r * cols + c);
      if (g <= 0.01) continue;
      decals.push({ kind: "rect", x: field.minX + c * cell, z: field.minY + r * cell, w: cell, d: cell, color: [74 / 255, 80 / 255, 88 / 255, 0.88 * g] });
    }
  }
  // Containers (5) and the DROP glow (8).
  for (const c of world.containers) {
    if (!c.discovered) continue;
    const v = seenOrGhost("container", c.id, c.pos);
    if (!v || (v.alpha === 1 && c.taken)) continue;
    const glow = c.glowT > 0;
    if (glow) {
      const pulse = 0.55 + 0.45 * Math.sin(world.elapsed * 8), r = 14 + pulse * 6;
      decals.push({ kind: "disc", x: v.pos.x, z: v.pos.y, r: r * 0.85, color: withA(rgba(COLORS.dropGlow), (0.12 + pulse * 0.18) * v.alpha) });
      decals.push({ kind: "ring", x: v.pos.x, z: v.pos.y, r, width: 2, color: withA(rgba(COLORS.dropGlow), (0.35 + pulse * 0.45) * v.alpha) });
    }
    shadow(v.pos.x, v.pos.y, 8, v.alpha);
    boxes.push({ x: v.pos.x, z: v.pos.y, y0: 0, w: CONTAINER.w, d: CONTAINER.w, h: CONTAINER.h, rot: 0, color: withA(rgba(glow ? COLORS.dropGlow : COLORS.container), v.alpha) });
  }
  // Enemies (7): red body, triangle frame, facing line.
  for (const e of world.enemies) {
    if (!e.alive || !isEnemySeen(world, e)) continue;
    const r = MECH_R * SHAPE_SIZE.enemy;
    rover(e.pos.x, e.pos.y, r, rgba(COLORS.enemy), e.heading);
    markers(e, r, COLORS.enemy, "triangle", true);
    equipped(e);
  }
  for (const e of world.enemies) {
    if (wreckWasStripped(world, e.id) || e.alive || e.enemyState?.recovered || wreckCarrierId(world, e.id)) continue;
    const v = seenOrGhost("enemyWreck", e.id, e.pos); if (!v) continue;
    wreck(v.pos.x, v.pos.y, MECH_R * SHAPE_SIZE.wreck, v.alpha, false);
  }
  for (const g of Object.values(squadIntel(world).ghosts)) {
    if (wreckWasStripped(world, g.id)) continue;
    if ((g.kind !== "enemyWreck" && g.kind !== "allyWreck") || squadSees(world, g.pos)) continue;
    const u = g.kind === "enemyWreck" ? world.enemies.find((x) => x.id === g.id) : [world.leader, ...world.wingmen].find((x) => x.id === g.id);
    const drawnAbove = g.kind === "enemyWreck"
      ? u && !u.alive && !u.enemyState?.recovered && !wreckCarrierId(world, u.id)
      : u && !u.alive && !(world.recoveredWreckUnitIds ?? []).includes(u.id) && wreckCarrierId(world, u.id) == null;
    if (drawnAbove) continue;
    wreck(g.pos.x, g.pos.y, MECH_R * SHAPE_SIZE.wreck, GHOST_ALPHA, g.kind === "allyWreck");
  }
  const supplyBox = (x: number, z: number, color: string, alpha: number) => {
    shadow(x, z, SUPPLY.w / 2, alpha);
    boxes.push({ x, z, y0: 0, w: SUPPLY.w, d: SUPPLY.w, h: SUPPLY.h, rot: 0, color: withA(rgba(color), alpha) });
  };
  const supplyColor = (kind: string) => (kind === "armor" ? COLORS.armorDrop : kind === "power" ? COLORS.powerDrop : COLORS.ammoDrop);
  const liveSupplyIds = new Set((world.enemySupplies ?? []).map((d) => d.id));
  for (const g of Object.values(squadIntel(world).ghosts)) {
    if (g.kind !== "supply" || liveSupplyIds.has(g.id) || squadSees(world, g.pos)) continue;
    supplyBox(g.pos.x, g.pos.y, supplyColor(g.id.endsWith("-armor") ? "armor" : g.id.endsWith("-power") ? "power" : "ammo"), GHOST_ALPHA);
  }
  for (const d of world.enemySupplies ?? []) {
    const v = seenOrGhost("supply", d.id, d.pos); if (!v) continue;
    supplyBox(v.pos.x, v.pos.y, supplyColor(d.kind ?? "ammo"), v.alpha);
  }
  for (const { pos, keys, reserved } of groundShieldGroups(world)) {
    boxes.push({ x: pos.x, z: pos.y, y0: 0, w: 18, d: 14, h: 3, rot: 0, color: withA(rgba(COLORS.wreck), reserved === keys.length ? 0.5 : 1) });
  }
  // Placed shields (3): thin wall, half a rover high.
  for (const [key, b] of wallEntries(world)) {
    if (!squadSees(world, b.pos) || !shieldItem(world, key)) continue;
    boxes.push({ x: b.pos.x, z: b.pos.y, y0: 0, w: 8, d: 60, h: WALL_H, rot: b.heading, color: rgba(COLORS.wreck) });
  }
  // Shots (10): small beads at muzzle height.
  for (const b of world.bullets) if (b.alive) particles.push({ x: b.pos.x, z: b.pos.y, y: ROVER_H * 0.85 });
  const recoveredLost = new Set(world.recoveredLostMechIds ?? []);
  for (const m of world.strandedMechs ?? []) {
    if (wreckWasStripped(world, `s:${m.instanceId}`) || recoveredLost.has(m.instanceId)) continue;
    if (wreckCarrierId(world, `s:${m.instanceId}`) != null || !strayShown(m)) continue;
    const sv = seenOrGhost("stray", m.instanceId, m.pos) ?? (m.found === undefined ? { pos: m.pos, alpha: GHOST_ALPHA } : null);
    if (!sv) continue;
    if (m.wreck) wreck(sv.pos.x, sv.pos.y, MECH_R * SHAPE_SIZE.wreck, sv.alpha, true);
    else {
      rover(sv.pos.x, sv.pos.y, MECH_R * SHAPE_SIZE.wingman, rgba(COLORS.wreck), null, sv.alpha);
      decals.push({ kind: "poly", pts: shapePts("invertedTriangle", sv.pos.x, sv.pos.y, MECH_R * SHAPE_SIZE.wingman), width: 2, color: withA(rgba(COLORS.wreck), sv.alpha) });
    }
  }
  for (const u of [world.leader, ...world.wingmen]) {
    if (wreckWasStripped(world, u.id) || u.alive || !u.instanceId) continue;
    if ((world.recoveredWreckUnitIds ?? []).includes(u.id) || wreckCarrierId(world, u.id) != null) continue;
    const v = seenOrGhost("allyWreck", u.id, u.pos); if (!v) continue;
    wreck(v.pos.x, v.pos.y, MECH_R * SHAPE_SIZE.wreck, v.alpha, true);
  }
  const recoveredDrops = new Set(world.recoveredDropIds ?? []);
  for (const d of world.strandedDrops ?? []) {
    if (recoveredDrops.has(d.dropId) || !strayShown(d)) continue;
    const dv = seenOrGhost("drop", d.dropId, d.pos) ?? (d.found === undefined ? { pos: d.pos, alpha: GHOST_ALPHA } : null);
    if (!dv) continue;
    shadow(dv.pos.x, dv.pos.y, CIRCUIT.w / 2, dv.alpha);
    boxes.push({ x: dv.pos.x, z: dv.pos.y, y0: 0, w: CIRCUIT.w, d: CIRCUIT.w, h: CIRCUIT.h, rot: 0, color: withA(rgba(COLORS.circuitDrop), dv.alpha) });
  }
  // Wingmen (7).
  for (const w of world.wingmen) {
    if (!w.alive) continue;
    const r = MECH_R * SHAPE_SIZE.wingman;
    if (w.inCover) decals.push({ kind: "ring", x: w.pos.x, z: w.pos.y, r: w.radius + 6, width: 2, color: rgba("#8fd3ffaa"), dash: [3, 3] });
    rover(w.pos.x, w.pos.y, r, rgba(COLORS.wingman), w.heading);
    markers(w, r, COLORS.wingman, "invertedTriangle", true);
    equipped(w);
    if (w.stance === "patrol" && w.waypoint) decals.push({ kind: "ring", x: w.waypoint.x, z: w.waypoint.y, r: world.balance.patrolRadius, width: 1, color: rgba("#f0b42955") });
  }
  const play = world.circuitPlay;
  if (play) {
    for (const id of play.wingSelect?.ids ?? []) {
      const w = world.wingmen.find((u) => u.id === id);
      if (!w || !w.alive) continue;
      const s = w.radius + 5;
      decals.push({ kind: "poly", pts: [[w.pos.x - s, w.pos.y - s], [w.pos.x + s, w.pos.y - s], [w.pos.x + s, w.pos.y + s], [w.pos.x - s, w.pos.y + s]], width: 2, color: rgba("#ffd166") });
    }
    for (const [id, pt] of Object.entries(play.wingMove ?? {})) {
      if (!world.wingmen.some((u) => u.id === id && u.alive)) continue;
      decals.push({ kind: "poly", pts: [[pt.x, pt.y - 6], [pt.x + 6, pt.y], [pt.x, pt.y + 6], [pt.x - 6, pt.y]], width: 1, color: rgba("#ffd166") });
    }
  }
  // Leader (7): darker blue, hexagon, a little larger.
  if (world.leader.alive) {
    const L = world.leader, r = MECH_R * SHAPE_SIZE.leader;
    if (L.inCover) decals.push({ kind: "ring", x: L.pos.x, z: L.pos.y, r: L.radius + 6, width: 2, color: rgba("#8fd3ffaa"), dash: [3, 3] });
    rover(L.pos.x, L.pos.y, r, rgba(COLORS.leader), L.heading);
    markers(L, r, COLORS.leader, "hexagon", true);
    equipped(L);
  }
  for (const u of [world.leader, ...world.wingmen]) {
    if (!u.alive || carriedWreckIds(world, u.id).length <= 0) continue;
    wreck(u.pos.x, u.pos.y, MECH_R * SHAPE_SIZE.wreck, 1, false, 0.55, ROVER_H);
  }
  // Vision cones (13): very faint blue, flat on the ground.
  for (const u of [world.leader, ...world.wingmen]) {
    if (!u.alive) continue;
    const R = viewRange(world, u);
    for (const [half, r] of [[PERIPHERY_HALF_RAD, R], [FRONT_HALF_RAD, R * FRONT_RANGE_MUL]] as const) {
      decals.push({ kind: "disc", x: u.pos.x, z: u.pos.y, r, color: [126 / 255, 182 / 255, 1, 0.035], a0: u.heading - half, a1: u.heading + half });
    }
  }
  for (const m of Object.values(squadIntel(world).lastSeen)) {
    const a = lastSeenFade(world, m.t);
    if (a > 0) decals.push({ kind: "ring", x: m.pos.x, z: m.pos.y, r: world.balance.unitRadius, width: 1.5, color: [1, 107 / 255, 107 / 255, 0.85 * a] });
  }
  if (world.phase === "sortie") for (const ring of activeCommandRings(world)) decals.push({ kind: "ring", x: ring.x, z: ring.y, r: ring.radius, width: 2, color: rgba(COLORS.wingman) });
  return { field, decals, boxes, particles, xray };
}

/* ---- labels (11): written by the 2D overlay at today's sizes, never hidden ---- */
export type MapLabel = { text: string; x: number; y: number; color: string; font: string; alpha: number; kind: "text" | "status" | "feedback" };
type Project = (x: number, h: number, y: number) => { x: number; y: number } | null;

function quirkShort(q: "cling" | "decoy" | "sniper"): string { return q === "cling" ? "密着" : q === "decoy" ? "囮" : "遠射"; }

/**
 * Same texts, colours and visibility as render.ts, anchored on the projected top of each thing.
 * `k` = CSS px per world unit at the target (offsets that 2D scales with the map), `measure` = text width (11px).
 */
export function map3dLabels(world: World, project: Project, k: number, measure: (text: string) => number): MapLabel[] {
  const out: MapLabel[] = [];
  const F = "11px sans-serif";
  const at = (x: number, h: number, y: number, dx: number, dy: number, text: string, color: string, alpha = 1, font = F, kind: MapLabel["kind"] = "text") => {
    const p = project(x, h, y);
    if (p) out.push({ text, x: p.x + dx, y: p.y + dy, color, font, alpha, kind });
  };
  const seenOrGhost = (kind: GhostKind, id: string, pos: { x: number; y: number }) => {
    if (squadSees(world, pos)) return { pos, alpha: 1 };
    const g = ghostOf(world, kind, id);
    return g ? { pos: g.pos, alpha: GHOST_ALPHA } : null;
  };
  if (world.boarding) {
    const b = world.boarding;
    at(b.center.x, 0, b.center.y - b.radius, -48, -6, b.cargoArrived ? "BOARDING · CARGO" : "BOARDING", b.cargoArrived ? "#3dd68ccc" : "#7eb6ffcc", 1, "12px sans-serif");
  }
  if (world.camp) {
    const c = world.camp, dr = Math.round((1 - world.balance.campDamageTakenMul) * 100);
    at(c.pos.x, 0, c.pos.y - 22, -44, -6, c.stashedCount > 0 ? `CAMP · ${c.stashedCount} · 防衛−${dr}%` : `CAMP · ${c.stashedCount}`, "#ffe08acc");
  }
  for (const c of world.containers) {
    if (!c.discovered || c.glowT <= 0) continue;
    const v = seenOrGhost("container", c.id, c.pos);
    if (!v || (v.alpha === 1 && c.taken)) continue;
    at(v.pos.x, CONTAINER.h, v.pos.y, -14, -6, "DROP", "#ffc98a", v.alpha, "10px sans-serif");
  }
  for (const e of world.enemies) {
    if (!e.alive || !isEnemySeen(world, e) || world.enemyTag?.enemyId !== e.id) continue;
    at(e.pos.x, ROVER_H, e.pos.y, -22, -6, enemyDisplayNameJa(e), "#ffb3b3");
  }
  for (const e of world.enemies) {
    if (wreckWasStripped(world, e.id) || e.alive || e.enemyState?.recovered || wreckCarrierId(world, e.id)) continue;
    const v = seenOrGhost("enemyWreck", e.id, e.pos); if (!v) continue;
    at(v.pos.x, WRECK_H * 1.5, v.pos.y, 0, -6, "残骸", "#c3c8cf", v.alpha);
  }
  for (const d of world.enemySupplies ?? []) {
    if (d.kind !== "armor") continue;
    const v = seenOrGhost("supply", d.id, d.pos); if (!v) continue;
    at(v.pos.x, SUPPLY.h, v.pos.y, 0, -6, `装甲パーツ ${d.armor ?? 0}`, COLORS.armorDrop, v.alpha);
  }
  for (const { pos, keys, reserved } of groundShieldGroups(world)) at(pos.x, 3, pos.y, 0, 0, `盾 ×${keys.length}${reserved ? `（回収中${reserved}）` : ""}`, COLORS.wreck, reserved === keys.length ? 0.5 : 1);
  for (const [key, b] of wallEntries(world)) {
    if (!squadSees(world, b.pos)) continue;
    const item = shieldItem(world, key); if (!item) continue;
    at(b.pos.x, WALL_H, b.pos.y, 0, -8, `設置盾 ${Number(item.hp.toFixed(1))}/${Number(item.maxHp.toFixed(1))}`, COLORS.wreck);
  }
  const recoveredLost = new Set(world.recoveredLostMechIds ?? []);
  for (const m of world.strandedMechs ?? []) {
    if (wreckWasStripped(world, `s:${m.instanceId}`) || recoveredLost.has(m.instanceId)) continue;
    if (wreckCarrierId(world, `s:${m.instanceId}`) != null || !strayShown(m)) continue;
    const sv = seenOrGhost("stray", m.instanceId, m.pos) ?? (m.found === undefined ? { pos: m.pos, alpha: GHOST_ALPHA } : null);
    if (!sv) continue;
    at(sv.pos.x, m.wreck ? WRECK_H * 1.5 : ROVER_H, sv.pos.y, -34, -8, m.wreck ? strayWreckLabel(m.instanceId) : strayStoppedLabel(m.instanceId), COLORS.wingman, sv.alpha);
  }
  for (const u of [world.leader, ...world.wingmen]) {
    if (wreckWasStripped(world, u.id) || u.alive || !u.instanceId) continue;
    if ((world.recoveredWreckUnitIds ?? []).includes(u.id) || wreckCarrierId(world, u.id) != null) continue;
    const v = seenOrGhost("allyWreck", u.id, u.pos); if (!v) continue;
    at(v.pos.x, WRECK_H * 1.5, v.pos.y, -30, -8, wreckLabel(u.kind === "leader" ? "隊長機" : u.name), "#c3c8cf", v.alpha);
  }
  const recoveredDrops = new Set(world.recoveredDropIds ?? []);
  for (const d of world.strandedDrops ?? []) {
    if (recoveredDrops.has(d.dropId) || !strayShown(d)) continue;
    const dv = seenOrGhost("drop", d.dropId, d.pos) ?? (d.found === undefined ? { pos: d.pos, alpha: GHOST_ALPHA } : null);
    if (!dv) continue;
    at(dv.pos.x, CIRCUIT.h, dv.pos.y, -30, -8, `落とし物 回路 ${d.circuitId}`, COLORS.circuitDrop, dv.alpha);
  }
  // Wingman names (overlaps shifted up a line, as 2D), state line, 「？」.
  const wingText = (w: Unit) => `${w.name}·${isWingmanMobileFor(world, w.id) ? wingStanceTagJa(w, STANCE_LABEL[w.stance]) : "自衛のみ"}${w.quirk ? `·${quirkShort(w.quirk)}` : ""}${w.inCover ? "·カバー" : ""}`;
  const top = (u: Unit) => project(u.pos.x, ROVER_H, u.pos.y);
  const live = world.wingmen.filter((w) => w.alive && top(w));
  const lp = world.leader.alive ? top(world.leader) : null;
  const leaderText = world.leader.inCover ? "隊長·カバー" : "隊長";
  const leaderBox = lp ? [{ x: lp.x - 18, y: lp.y - 10, w: measure(leaderText), h: 12 }] : [];
  const ys = layoutLabels(live.map((u) => { const p = top(u)!; return { x: p.x - 28, y: p.y - 8, w: measure(wingText(u)), h: 12 }; }), leaderBox);
  live.forEach((w, i) => {
    const p = top(w)!, x = p.x - 28, y = ys[i]!;
    out.push({ text: wingText(w), x, y, color: "#9ecbff", font: F, alpha: 1, kind: "text" });
    const status = wingmanStatusLine(world, w);
    let topY = y;
    if (status) { topY = y - STATUS_BADGE_PX - 2; out.push({ text: status, x, y: topY, color: STATUS_BADGE_COLOR, font: `bold ${STATUS_BADGE_PX}px sans-serif`, alpha: 1, kind: "status" }); }
    const qa = questionAlpha(w);
    if (qa > 0) out.push({ text: "？", x: p.x - 5, y: topY - 13, color: QUESTION_COLOR, font: QUESTION_FONT, alpha: qa, kind: "text" });
  });
  if (lp) out.push({ text: leaderText, x: lp.x - 18, y: lp.y - 10, color: "#9ecbff", font: F, alpha: 1, kind: "text" });
  for (const u of [world.leader, ...world.wingmen]) {
    if (!u.alive) continue;
    const n = carriedWreckIds(world, u.id).length;
    if (n > 0) at(u.pos.x, ROVER_H + WRECK_H, u.pos.y, u.radius * k * 0.8, 4, n > 1 ? `積載中 残骸×${n}` : "積載中 残骸", "#e6d3a3");
  }
  // Hit / friendly fire / resupply text (10): straight on screen, no explosion.
  for (const ev of combatFeedback(world)) {
    const unit = [world.leader, ...world.wingmen, ...world.enemies].find((u) => u.id === ev.unitId);
    if (!unit || (!unit.alive && ev.kind !== "friendly_fire") || (unit.kind === "enemy" && !isEnemySeen(world, unit))) continue;
    const px = 12, dy = -px * (2 + (1.8 - ev.ttl) + (ev.kind === "friendly_fire" ? 3.2 : ev.kind === "power" ? 1.4 : 0));
    const color = ev.kind === "friendly_fire" ? COLORS.feedbackFriendlyFire : ev.kind === "empty" ? COLORS.feedbackEmpty : ev.kind === "ammo" ? COLORS.feedbackAmmo : COLORS.feedbackPower;
    at(unit.pos.x, ROVER_H * 0.5, unit.pos.y, 0, dy, feedbackLabel(ev), color, Math.min(1, ev.ttl * 2), `bold ${px}px sans-serif`, "feedback");
  }
  return out;
}
