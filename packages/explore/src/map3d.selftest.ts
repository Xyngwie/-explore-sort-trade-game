// 3D sortie map (PR-2a, docs/3D_SORTIE_MAP_V0.md): scene extraction, camera, occlusion, labels; reading never changes the world or its checkpoint.
import assert from "node:assert/strict";
import { createWorld, bootstrapFromSearch, startSortie } from "./game/world";
import { snapshotSortieWorld } from "./game/checkpoint";
import { buildMap3dScene, fullyHiddenBehindWalls, map3dLabels, mapCamera3d, mapViewProj, projectMap, rgba, segmentHitsWall, unprojectMap, POST_H, ROVER_H, WALL_H, type Vec3 } from "./game/map3d/scene";
import { cameraEye } from "@estg/shared";
import { COLORS } from "./game/mapShapes";
import { getCoverObjects } from "./game/coverObjects";
import { pushBox, pushDecal, Floats } from "./game/map3d/renderer";

const w = createWorld(bootstrapFromSearch("?sectorX=1&sectorY=2&density=0.2"));
startSortie(w);
const same = (a: number[], b: number[]) => a.every((x, i) => Math.abs(x - b[i]!) < 1e-6);
const leaderC = rgba(COLORS.leader), enemyC = rgba(COLORS.enemy);

// Leader: boxes in its colour, hexagon frame + facing line in its colour (7, 8).
let s = buildMap3dScene(w);
assert.ok(s.boxes.some((b) => same(b.color, leaderC) && Math.hypot(b.x - w.leader.pos.x, b.z - w.leader.pos.y) < 20), "leader body");
assert.ok(s.decals.some((d) => d.kind === "poly" && d.pts.length === 6 && same(d.color, leaderC)), "leader hexagon");
assert.ok(s.decals.some((d) => d.kind === "line" && same(d.color, leaderC)), "leader facing line");
assert.ok(s.decals.some((d) => d.kind === "disc" && d.a0 != null), "vision cones (13)");
// Enemies: unseen → nothing; seen → red body + triangle.
for (const e of w.enemies) { e.pos = { x: w.leader.pos.x + 5000, y: w.leader.pos.y }; }
s = buildMap3dScene(w);
assert.ok(!s.boxes.some((b) => same(b.color, enemyC)), "unseen enemy not drawn");
const e0 = w.enemies[0]!; e0.alive = true; e0.pos = { x: w.leader.pos.x + Math.cos(w.leader.heading) * 60, y: w.leader.pos.y + Math.sin(w.leader.heading) * 60 };
s = buildMap3dScene(w);
assert.ok(s.boxes.some((b) => same(b.color, enemyC)), "seen enemy drawn");
assert.ok(s.decals.some((d) => d.kind === "poly" && d.pts.length === 3 && same(d.color, enemyC)), "enemy triangle");
// Camp (15 = B): low posts only there.
w.camp = { pos: { x: w.leader.pos.x + 30, y: w.leader.pos.y }, stashedCount: 0 } as typeof w.camp;
s = buildMap3dScene(w);
assert.equal(s.boxes.filter((b) => b.h === POST_H && b.w === 3).length, 6, "six posts at the camp");
w.camp = null as unknown as typeof w.camp;
// Shots (10): beads.
// Placed shield (3 = B): rover high; 4 = A: fully hidden → see-through outline only then.
assert.equal(WALL_H, ROVER_H);
const wall = { pos: { x: 0, y: 0 }, heading: 0 };
assert.equal(segmentHitsWall(wall, [-50, 10, 0], [50, 10, 0]), true);
assert.equal(segmentHitsWall(wall, [-50, WALL_H + 5, 0], [50, WALL_H + 5, 0]), false, "over the wall");
assert.equal(segmentHitsWall(wall, [-50, 10, 40], [50, 10, 40]), false, "past its end");
const eye: Vec3 = [-300, 20, 0];
assert.equal(fullyHiddenBehindWalls([wall], eye, { x: 20, y: 0 }, 14), true, "right behind a rover-high wall");
assert.equal(fullyHiddenBehindWalls([wall], [-300, 400, 0], { x: 20, y: 0 }, 14), false, "seen from high above");
assert.equal(fullyHiddenBehindWalls([], eye, { x: 20, y: 0 }, 14), false);
// Camera: the view centre lands in the middle of the rect; taps go back to the same ground point.
const view = { x: 100, y: 200, w: 720, h: 420 }, r = { x: 10, y: 20, w: 360, h: 210 };
const vp = mapViewProj(view, r.w / r.h);
const c = projectMap(vp, r, 460, 0, 410)!;
assert.ok(Math.abs(c.x - (r.x + r.w / 2)) < 0.5 && Math.abs(c.y - (r.y + r.h / 2)) < 0.5, "centre");
for (const [px, py] of [[30, 40], [300, 200], [190, 100]] as const) {
  const g = unprojectMap(vp, r, px, py)!; const back = projectMap(vp, r, g.x, 0, g.y)!;
  assert.ok(Math.abs(back.x - px) < 0.01 && Math.abs(back.y - py) < 0.01, "tap round trip");
}
const cam = mapCamera3d(view, r.w / r.h);
assert.equal(cam.yaw, 0, "PR-2a static: screen up = north (modes in PR-2b)");
assert.ok(cameraEye(cam)[2] > 410, "eye on the south side");
const right = projectMap(vp, r, 460 + 50, 0, 410)!; assert.ok(right.x > c.x, "world +x is screen right");
const up = projectMap(vp, r, 460, 0, 410 - 50)!; assert.ok(up.y < c.y, "world north is screen up");
// Labels (11): leader name, no label for unseen enemies.
const proj = (x: number, h: number, y: number) => projectMap(mapViewProj(w.camera, 720 / 420), { x: 0, y: 0, w: 720, h: 420 }, x, h, y);
const labels = map3dLabels(w, proj, 1, (t) => t.length * 6);
assert.ok(labels.some((l) => l.text.startsWith("隊長")), "leader label");
// Renderer geometry helpers: a box = 36 vertices; a dashed ring has gaps.
const f = new Floats(); pushBox(f, { x: 0, z: 0, y0: 0, w: 10, d: 10, h: 10, rot: 0.3, color: [1, 1, 1, 1] }); assert.equal(f.n, 36 * 10);
const full = new Floats(), dashed = new Floats();
pushDecal(full, { kind: "ring", x: 0, z: 0, r: 50, width: 2, color: [1, 1, 1, 1] }, 0);
pushDecal(dashed, { kind: "ring", x: 0, z: 0, r: 50, width: 2, color: [1, 1, 1, 1], dash: [5, 5] }, 0);
assert.ok(dashed.n > 0 && dashed.n < full.n * 0.75, "dash leaves gaps");
// Reading never changes the world / checkpoint (save & checkpoint compat).
e0.pos = { x: w.leader.pos.x + 5000, y: w.leader.pos.y };
const w2 = createWorld(bootstrapFromSearch("?sectorX=1&sectorY=2&density=0.2")); startSortie(w2);
getCoverObjects(w2); // generated once on first use (2D drawing and the sim do the same)
const b2 = JSON.stringify(snapshotSortieWorld(w2));
buildMap3dScene(w2); map3dLabels(w2, proj, 1, (t) => t.length * 6);
assert.equal(JSON.stringify(snapshotSortieWorld(w2)), b2, "checkpoint unchanged by the 3D scene");
console.log("explore map3d.selftest ok");
