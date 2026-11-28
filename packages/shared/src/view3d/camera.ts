import { mat4Invert, mat4LookAt, mat4Multiply, mat4Perspective, mat4Transform, type Mat4, type Vec3 } from "./mat4";

/**
 * Orbit camera over the ground (y = 0 plane, y up). 神宮決定 2026-11-28 (3D_RENDERING_PLAN_V0 §10-6・表示モード):
 * Built as several independent instances (board and minimap each own their state) and to take the later car-navigation
 * modes without changing this type: 自機正面 (elevation 50°, yaw follows the leader's heading; the later default),
 * 北が上 (elevation 50°, yaw held at 0), バードビュー (elevation 35°, yaw follows the leader's heading).
 * PR-1 implements none of the modes. `defaultYaw` / `defaultElevation` are data so 「視点を戻す」 is not hard-coded
 * north-up; the later PR will set them to the current mode's default.
 */
export const VIEW3D_ELEVATION_RAD = (50 * Math.PI) / 180;
/** Bird-view elevation (表示モードの細部 1 = C、神宮決定 2026-11-28): closer to the horizon than 50°, same zoom/distance. */
export const VIEW3D_ELEVATION_BIRD_RAD = (35 * Math.PI) / 180;
export const VIEW3D_ZOOM_MIN = 1;
export const VIEW3D_ZOOM_MAX = 2.5;
export const VIEW3D_FOV_RAD = (45 * Math.PI) / 180;

export const wrapYaw = (y: number): number => { const t = Math.PI * 2; return Number.isFinite(y) ? ((y % t) + t) % t : 0; };
export const clampCameraZoom = (z: number): number => Math.min(VIEW3D_ZOOM_MAX, Math.max(VIEW3D_ZOOM_MIN, Number.isFinite(z) ? z : 1));
/** Elevation and distance of a view (zoom 1 = `baseDistance`). */
export type CameraPreset = { elevation: number; baseDistance: number };
export const VIEW3D_PRESET_DEFAULT: CameraPreset = { elevation: VIEW3D_ELEVATION_RAD, baseDistance: 600 };
/** Later bird view: same base distance (zoom 1 = same window size); elevation 35°. */
export const VIEW3D_PRESET_BIRD: CameraPreset = { elevation: VIEW3D_ELEVATION_BIRD_RAD, baseDistance: VIEW3D_PRESET_DEFAULT.baseDistance };

export type OrbitCamera = { target: Vec3; yaw: number; elevation: number; distance: number; baseDistance: number; defaultYaw: number; defaultElevation: number };

export function newOrbitCamera(target: Vec3 = [0, 0, 0], baseDistance = VIEW3D_PRESET_DEFAULT.baseDistance, opts: { elevation?: number; yaw?: number } = {}): OrbitCamera {
  const elevation = opts.elevation ?? VIEW3D_ELEVATION_RAD, yaw = wrapYaw(opts.yaw ?? 0);
  return { target, yaw, elevation, distance: baseDistance, baseDistance, defaultYaw: yaw, defaultElevation: elevation };
}
/** Switch preset (keeps the zoom level); also the new 「戻す」 elevation. */
export function applyCameraPreset(c: OrbitCamera, p: CameraPreset): void {
  const z = c.baseDistance / c.distance;
  c.elevation = c.defaultElevation = p.elevation; c.baseDistance = p.baseDistance; c.distance = p.baseDistance / clampCameraZoom(z);
}
/** Yaw that puts a world heading (radians in the 2D world: atan2(dy, dx); world x → 3D x, world y → 3D z) straight up the screen. */
export const yawForHeading = (headingRad: number): number => wrapYaw(Math.atan2(-Math.cos(headingRad), -Math.sin(headingRad)));
/** Follow a heading (heading-up) or hold a yaw (fixed): the caller picks per frame; the camera only stores the result. */
export function setCameraYawFromHeading(c: OrbitCamera, headingRad: number): void { c.yaw = yawForHeading(headingRad); }
/** Zoom z = camera closer by z (zoom 1 = base distance). */
export function setCameraZoom(c: OrbitCamera, zoom: number): void { c.distance = c.baseDistance / clampCameraZoom(zoom); }
export const cameraZoom = (c: OrbitCamera): number => c.baseDistance / c.distance;
export function rotateCamera(c: OrbitCamera, dYaw: number): void { c.yaw = wrapYaw(c.yaw + dYaw); }
/** 「視点を戻す」: yaw and elevation back to the default; zoom is not changed (plan §10-7). */
export function resetCameraView(c: OrbitCamera): void { c.yaw = c.defaultYaw; c.elevation = c.defaultElevation; }
export const cameraIsDefaultView = (c: OrbitCamera): boolean => c.yaw === c.defaultYaw && c.elevation === c.defaultElevation;

export function cameraEye(c: OrbitCamera): Vec3 {
  const h = Math.cos(c.elevation) * c.distance;
  return [c.target[0] + Math.sin(c.yaw) * h, c.target[1] + Math.sin(c.elevation) * c.distance, c.target[2] + Math.cos(c.yaw) * h];
}
export function cameraViewProj(c: OrbitCamera, aspect: number): Mat4 {
  const view = mat4LookAt(cameraEye(c), c.target);
  return mat4Multiply(mat4Perspective(VIEW3D_FOV_RAD, aspect, Math.max(1, c.distance * 0.05), c.distance * 6), view);
}
/** NDC (x, y in −1..1, y up) → point on the ground plane y = 0 as [x, z]; null when the ray misses it. */
export function unprojectToGround(viewProj: Mat4, ndcX: number, ndcY: number): [number, number] | null {
  const inv = mat4Invert(viewProj);
  if (!inv) return null;
  const n = mat4Transform(inv, ndcX, ndcY, -1), f = mat4Transform(inv, ndcX, ndcY, 1);
  const n3 = [n[0] / n[3], n[1] / n[3], n[2] / n[3]], f3 = [f[0] / f[3], f[1] / f[3], f[2] / f[3]];
  const dy = f3[1]! - n3[1]!;
  if (Math.abs(dy) < 1e-9) return null;
  const t = -n3[1]! / dy;
  if (t < 0) return null;
  return [n3[0]! + (f3[0]! - n3[0]!) * t, n3[2]! + (f3[2]! - n3[2]!) * t];
}
