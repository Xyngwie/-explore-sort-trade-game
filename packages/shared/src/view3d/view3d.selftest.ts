import assert from "node:assert/strict";
import { mat4Identity, mat4Invert, mat4LookAt, mat4Multiply, mat4Perspective, mat4Transform } from "./mat4";
import { VIEW3D_PRESET_BIRD, VIEW3D_PRESET_DEFAULT, applyCameraPreset, setCameraYawFromHeading, yawForHeading, cameraEye, cameraIsDefaultView, cameraViewProj, cameraZoom, newOrbitCamera, resetCameraView, rotateCamera, setCameraZoom, unprojectToGround, wrapYaw, VIEW3D_ELEVATION_BIRD_RAD, VIEW3D_ELEVATION_RAD } from "./camera";
import {
  FrameGovernor, VIEW3D_FALLBACK_KEY, VIEW3D_PREF_KEY, contextFallback, effectiveView3d, onboardingActive, pickGlKind, readFallback, readView3dPref, toggleVisible, writeFallback, writeView3dPref,
} from "./fallback";
import { probeHole, View3dController } from "./controller";
import { isPlayLogTrackedKey } from "../play-log-browser";

const near = (a: number, b: number, e = 1e-4, m = "") => assert.ok(Math.abs(a - b) <= e, `${m} ${a} vs ${b}`);

// Matrices
{
  const I = mat4Identity();
  const m = mat4Multiply(mat4Perspective(1, 1.5, 1, 100), mat4LookAt([3, 4, 5], [0, 0, 0]));
  const inv = mat4Invert(m)!; assert.ok(inv);
  const p = mat4Multiply(m, inv);
  for (let i = 0; i < 16; i++) near(p[i]!, I[i]!, 1e-3, "M·M⁻¹ = I");
  assert.equal(mat4Invert(new Float32Array(16)), null, "singular → null");
  const t = mat4Transform(mat4LookAt([0, 0, 5], [0, 0, 0]), 0, 0, 0); near(t[2], -5, 1e-5, "target is 5 in front"); near(t[0], 0);
}
// Camera
{
  const c = newOrbitCamera([100, 0, 50], 600);
  assert.equal(c.elevation, VIEW3D_ELEVATION_RAD); near(c.elevation, (50 * Math.PI) / 180);
  assert.ok(cameraIsDefaultView(c));
  const e0 = cameraEye(c); near(e0[0], 100, 1e-6, "yaw 0 default: eye on the +z side of the target"); assert.ok(e0[2] > 50 && e0[1] > 0);
  near(Math.hypot(e0[0] - 100, e0[1], e0[2] - 50), 600, 1e-6, "distance");
  rotateCamera(c, Math.PI / 2); assert.ok(!cameraIsDefaultView(c));
  const e1 = cameraEye(c); assert.ok(e1[0] > 100 && Math.abs(e1[2] - 50) < 1e-6, "yaw 90°: eye east");
  rotateCamera(c, Math.PI * 2 * 3.25); near(c.yaw, wrapYaw(Math.PI / 2 + Math.PI / 2), 1e-3, "yaw wrap");
  assert.ok(c.yaw >= 0 && c.yaw < Math.PI * 2, "yaw wraps");
  assert.equal(wrapYaw(NaN), 0);
  setCameraZoom(c, 2); near(cameraZoom(c), 2); setCameraZoom(c, 9); near(cameraZoom(c), 2.5, 1e-9, "zoom max 2.5"); setCameraZoom(c, 0.1); near(cameraZoom(c), 1, 1e-9, "zoom min 1");
  setCameraZoom(c, 2); const d = c.distance; resetCameraView(c);
  assert.ok(cameraIsDefaultView(c)); assert.equal(c.distance, d, "「視点を戻す」 keeps the zoom");
}
// Room for the later car-navigation modes (not implemented in PR-1): several independent cameras, a heading-follow yaw, a bird-view preset
{
  const board = newOrbitCamera([0, 0, 0], 600), mini = newOrbitCamera([0, 0, 0], 300, { yaw: 1, elevation: 1.2 });
  rotateCamera(board, 0.5); assert.equal(mini.yaw, 1, "instances do not share state"); assert.equal(mini.defaultYaw, 1);
  resetCameraView(mini); assert.equal(mini.yaw, 1, "reset returns to this camera's default yaw (nothing is hard-coded)"); near(mini.elevation, 1.2);
  for (const h of [0, 0.7, Math.PI / 2, 2.4, 4, -1]) {
    const c = newOrbitCamera([100, 0, 100], 500); setCameraYawFromHeading(c, h); near(c.yaw, yawForHeading(h), 1e-9);
    const vp = cameraViewProj(c, 1), a = mat4Transform(vp, 100, 0, 100), f = mat4Transform(vp, 100 + Math.cos(h) * 60, 0, 100 + Math.sin(h) * 60);
    const ax = a[0] / a[3], ay = a[1] / a[3], fx = f[0] / f[3], fy = f[1] / f[3];
    assert.ok(fy > ay + 1e-3 && Math.abs(fx - ax) < 1e-3, `heading ${h} points up the screen`);
  }
  const bird = newOrbitCamera([0, 0, 0], 600); setCameraZoom(bird, 2); applyCameraPreset(bird, VIEW3D_PRESET_BIRD);
  near(bird.elevation, VIEW3D_ELEVATION_BIRD_RAD); near(VIEW3D_PRESET_BIRD.elevation, (35 * Math.PI) / 180); near(cameraZoom(bird), 2, 1e-9, "preset keeps the zoom"); near(bird.baseDistance, VIEW3D_PRESET_DEFAULT.baseDistance, 1e-9, "bird view keeps the same distance");
  resetCameraView(bird); near(bird.elevation, VIEW3D_PRESET_BIRD.elevation, 1e-9, "reset keeps the preset elevation");
  applyCameraPreset(bird, VIEW3D_PRESET_DEFAULT); near(bird.elevation, VIEW3D_ELEVATION_RAD);
}
// Ground picking round trip (ray through the target's NDC centre hits the target)
{
  const c = newOrbitCamera([100, 0, 50], 600), vp = cameraViewProj(c, 1.6);
  const g = unprojectToGround(vp, 0, 0)!; near(g[0], 100, 1e-2); near(g[1], 50, 1e-2);
  for (const yaw of [0, 1, 2.5, 4]) {
    const cc = newOrbitCamera([10, 0, -20], 400); rotateCamera(cc, yaw);
    const vp2 = cameraViewProj(cc, 1.2), p = mat4Transform(vp2, 37, 0, 12), ndc = [p[0] / p[3], p[1] / p[3]];
    const back = unprojectToGround(vp2, ndc[0]!, ndc[1]!)!; near(back[0], 37, 1e-2, `yaw ${yaw} x`); near(back[1], 12, 1e-2, `yaw ${yaw} z`);
  }
  const sky = newOrbitCamera([0, 0, 0], 500); sky.elevation = 0.05; assert.equal(unprojectToGround(cameraViewProj(sky, 1), 0, 0.9), null, "ray above the horizon misses the ground");
}
// Preferences (default 2D; only "3d" counts)
{
  const mem = () => { const d = new Map<string, string>(); return { getItem: (k: string) => d.get(k) ?? null, setItem: (k: string, v: string) => void d.set(k, v), removeItem: (k: string) => void d.delete(k), d }; };
  const s = mem(); assert.equal(readView3dPref(s), "2d", "default 2D"); assert.equal(readView3dPref(null), "2d");
  writeView3dPref(s, "3d"); assert.equal(s.d.get(VIEW3D_PREF_KEY), "3d"); assert.equal(readView3dPref(s), "3d");
  s.d.set(VIEW3D_PREF_KEY, "garbage"); assert.equal(readView3dPref(s), "2d");
  const ss = mem(); assert.equal(readFallback(ss), null); writeFallback(ss, "slow"); assert.equal(ss.d.get(VIEW3D_FALLBACK_KEY), "slow"); assert.equal(readFallback(ss), "slow");
  writeFallback(ss, null); assert.equal(readFallback(ss), null); ss.d.set(VIEW3D_FALLBACK_KEY, "bogus"); assert.equal(readFallback(ss), null);
  assert.equal(VIEW3D_PREF_KEY, "estg.view3d");
  const thrower = { getItem: () => { throw new Error("x"); }, setItem: () => { throw new Error("x"); }, removeItem: () => { throw new Error("x"); } };
  assert.equal(readView3dPref(thrower), "2d"); writeView3dPref(thrower, "3d"); writeFallback(thrower, "slow");
}
// Fallback decisions
{
  assert.equal(effectiveView3d("2d", null), "2d"); assert.equal(effectiveView3d("3d", null), "3d"); assert.equal(effectiveView3d("3d", "slow"), "2d", "failed session draws 2D");
  assert.equal(contextFallback({ webgl2: false, webgl1: false, softwareOnly: false }), "unavailable");
  assert.equal(contextFallback({ webgl2: false, webgl1: false, softwareOnly: true }), "perf_caveat");
  assert.equal(contextFallback({ webgl2: false, webgl1: true, softwareOnly: false }), null);
  assert.equal(pickGlKind({ webgl2: true, webgl1: true }), "webgl2"); assert.equal(pickGlKind({ webgl2: false, webgl1: true }), "webgl1"); assert.equal(pickGlKind({ webgl2: false, webgl1: false }), null);
  // Governor: median over 33 ms for 3 s → lower DPR tier twice (2 → 1.5 → 1), then fall back.
  const feed = (g: FrameGovernor, ms: number, secs: number) => { let last = "none"; for (let t = 0; t < secs * 1000; t += ms) { const a = g.feed(ms); if (a !== "none") last = a; } return last; };
  let g = new FrameGovernor(); assert.equal(g.dprCap, 2);
  assert.equal(feed(g, 16.7, 10), "none", "60 fps never trips"); assert.equal(g.dprCap, 2);
  assert.equal(feed(g, 33, 6), "none", "exactly 33 ms is not over");
  g = new FrameGovernor(); assert.equal(feed(g, 40, 3.1), "lower_quality"); assert.equal(g.dprCap, 1.5);
  assert.equal(feed(g, 40, 3.1), "lower_quality"); assert.equal(g.dprCap, 1);
  assert.equal(feed(g, 40, 3.1), "fallback", "lowest tier slow → fall back");
  g = new FrameGovernor(); assert.equal(feed(g, 40, 2.5), "none", "under 3 s of slowness does not trip");
  g = new FrameGovernor(); for (let i = 0; i < 60; i++) g.feed(50); g.reset(); assert.equal(feed(g, 16, 3.1), "none");
  // A lower DPR takes effect at once, without waiting for a 2D redraw (a still screen; #381 audit).
  {
    const el = (): Record<string, unknown> => ({ style: { cssText: "" }, dataset: {}, hidden: false, textContent: "", setAttribute() {}, appendChild() {}, addEventListener() {}, querySelectorAll: () => [], remove() {} });
    const doc = { createElement: el, body: { append() {}, prepend() {} }, getElementById: () => null, visibilityState: "visible", defaultView: { setTimeout: () => 0, requestAnimationFrame: () => 0, cancelAnimationFrame() {} } } as unknown as Document;
    const ctl = new View3dController({ doc, storage: null, session: null, probe: true, onboarding: () => false, invalidate: () => {} });
    const sizes: number[] = []; let renders = 0, disposed = 0;
    const fake = { lost: false, resize: (_w: number, _h: number, _d: number, cap: number) => { sizes.push(cap); }, render: () => { renders++; }, dispose: () => { disposed++; } };
    const raw = ctl as unknown as Record<string, unknown>;
    raw.view = fake; raw.glCanvas = el(); raw.box = { x: 0, y: 0, w: 300, h: 200 }; raw.frame = { width: 800, height: 600, dpr: 2 };
    const run = (secs: number) => { for (let t = 0; t < secs * 1000; t += 40) if (!ctl.frameStep(40)) return false; return true; };
    assert.equal(run(3.1), true); assert.deepEqual(sizes, [1.5], "DPR 2 → 1.5 resized right away (no layout call)");
    assert.equal(run(3.1), true); assert.deepEqual(sizes, [1.5, 1], "then 1.5 → 1");
    assert.equal(run(3.1), false); assert.equal(ctl.fallbackReason, "slow"); assert.equal(disposed, 1);
    assert.ok(renders > 100);
  }
  // Median, not mean: occasional spikes in a 60 fps run do not trip it.
  g = new FrameGovernor(); let a = "none"; for (let i = 0; i < 400; i++) { const r = g.feed(i % 10 === 0 ? 120 : 16); if (r !== "none") a = r; } assert.equal(a, "none");
  assert.equal(g.feed(5000), "none", "a long gap (hidden tab) is not a frame"); assert.equal(g.feed(NaN), "none");
}
// Toggle visibility: never during onboarding; only on screens that offer 3D
{
  assert.equal(toggleVisible({ screenHas3d: true, onboarding: true }), false, "#332 onboarding: no toggle");
  assert.equal(toggleVisible({ screenHas3d: false, onboarding: false }), false);
  assert.equal(toggleVisible({ screenHas3d: true, onboarding: false }), true);
  assert.equal(onboardingActive(null), false); assert.equal(onboardingActive({}), false); assert.equal(onboardingActive({ newGameIntro: { initialOpened: 0 } }), true); assert.equal(onboardingActive({ newGameIntro: { firstSortie: { nonce: "n" } } }), false, "intro finished stays in the save");
}
// The preference is a device setting: never part of the game record (play log), like 「♪」.
assert.equal(isPlayLogTrackedKey(VIEW3D_PREF_KEY), false); assert.equal(isPlayLogTrackedKey(VIEW3D_FALLBACK_KEY), false);
// Hole stays inside the frame
{ const h = probeHole({ width: 390, height: 844, dpr: 3 }); assert.ok(h.x >= 0 && h.y >= 0 && h.x + h.w <= 390 && h.y + h.h <= 844 && h.w > 100 && h.h > 100); }
console.log("shared view3d.selftest ok");
