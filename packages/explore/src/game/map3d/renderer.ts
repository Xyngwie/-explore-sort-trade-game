/**
 * Lazy WebGL renderer of the 3D sortie map (PR-2a, docs/3D_SORTIE_MAP_V0.md). Loaded only when 3D is
 * chosen and the sortie map is on screen. Draws what `buildMap3dScene` lists: a white shell ground with
 * shallow grid grooves, flat decals, lit boxes and shot beads. One light from above at a slant (9).
 */
import { compileProgram, type GlContext, type View3dRenderer, type View3dRendererFactory } from "@estg/shared";
import type { World } from "../types";
import { cameraEye } from "@estg/shared";
import { buildMap3dScene, mapCamera3d, mapViewProj, type Box3, type Decal, type Rgba } from "./scene";

export type Map3dSource = () => { world: World; view: { x: number; y: number; w: number; h: number } } | null;

const GRID = 80; // same grid as 2D
const GROUND_VS = `attribute vec3 aPos; uniform mat4 uVP; varying vec2 vW; void main(){ vW = aPos.xz; gl_Position = uVP * vec4(aPos, 1.0); }`;
// 1: white shell, shallow grooves on the 2D grid (shading only; depth ≤ 0.3 × rover radius reads as a thin dark line + a lit lip).
const GROUND_FS = `precision mediump float; varying vec2 vW; uniform float uGrid;
void main(){
  vec2 g = fract(vW / uGrid) * uGrid;
  float d = min(g.x, g.y);
  float groove = 1.0 - smoothstep(0.6, 2.2, d);
  float lip = smoothstep(2.2, 3.2, d) * (1.0 - smoothstep(3.2, 4.4, d));
  vec3 base = vec3(0.80, 0.83, 0.86);
  vec3 c = base * (1.0 - 0.22 * groove) + vec3(0.05) * lip;
  gl_FragColor = vec4(c, 1.0);
}`;
const LIT_VS = `attribute vec3 aPos; attribute vec3 aNrm; attribute vec4 aCol; uniform mat4 uVP; uniform vec3 uLight; varying vec4 vC;
void main(){ float l = 0.42 + 0.58 * max(dot(normalize(aNrm), uLight), 0.0); vC = vec4(aCol.rgb * l, aCol.a); gl_Position = uVP * vec4(aPos, 1.0); }`;
const FLAT_VS = `attribute vec3 aPos; attribute vec4 aCol; uniform mat4 uVP; varying vec4 vC; void main(){ vC = aCol; gl_Position = uVP * vec4(aPos, 1.0); }`;
const COL_FS = `precision mediump float; varying vec4 vC; void main(){ gl_FragColor = vC; }`;
const LIGHT = (() => { const v = [-0.45, 0.8, -0.4], n = Math.hypot(v[0]!, v[1]!, v[2]!); return [v[0]! / n, v[1]! / n, v[2]! / n] as const; })();

/** Growable float list (one per pass, reused every frame). */
class Floats {
  a = new Float32Array(4096); n = 0;
  reset(): void { this.n = 0; }
  need(k: number): void { if (this.n + k > this.a.length) { const b = new Float32Array(Math.max(this.a.length * 2, this.n + k)); b.set(this.a.subarray(0, this.n)); this.a = b; } }
}

const FACES: [number[], number[], number[]][] = [
  [[0, 1, 0], [1, 0, 0], [0, 0, 1]], [[0, -1, 0], [1, 0, 0], [0, 0, -1]],
  [[1, 0, 0], [0, 0, 1], [0, 1, 0]], [[-1, 0, 0], [0, 0, -1], [0, 1, 0]],
  [[0, 0, 1], [0, 1, 0], [1, 0, 0]], [[0, 0, -1], [0, 1, 0], [-1, 0, 0]],
];
export function pushBox(f: Floats, b: Box3): void {
  const c = Math.cos(b.rot), s = Math.sin(b.rot), hw = b.w / 2, hd = b.d / 2, hh = b.h / 2, cy = b.y0 + hh;
  // local (lx, ly, lz) → world: lx along heading (cos, sin), lz across (−sin, cos)
  const W = (lx: number, ly: number, lz: number): [number, number, number] => [b.x + lx * c - lz * s, cy + ly, b.z + lx * s + lz * c];
  f.need(36 * 10);
  for (const [n, u, v] of FACES) {
    const nw = [n[0]! * c - n[2]! * s, n[1]!, n[0]! * s + n[2]! * c];
    const corner = (su: number, sv: number) => W((n[0]! + u[0]! * su + v[0]! * sv) * hw, (n[1]! + u[1]! * su + v[1]! * sv) * hh, (n[2]! + u[2]! * su + v[2]! * sv) * hd);
    for (const [su, sv] of [[-1, -1], [1, -1], [1, 1], [-1, -1], [1, 1], [-1, 1]] as const) {
      const p = corner(su, sv), a = f.a; let i = f.n;
      a[i++] = p[0]; a[i++] = p[1]; a[i++] = p[2]; a[i++] = nw[0]!; a[i++] = nw[1]!; a[i++] = nw[2]!;
      a[i++] = b.color[0]; a[i++] = b.color[1]; a[i++] = b.color[2]; a[i++] = b.color[3]; f.n = i;
    }
  }
}
function tri(f: Floats, y: number, c: Rgba, x0: number, z0: number, x1: number, z1: number, x2: number, z2: number): void {
  f.need(21); const a = f.a; let i = f.n;
  for (const [x, z] of [[x0, z0], [x1, z1], [x2, z2]]) { a[i++] = x!; a[i++] = y; a[i++] = z!; a[i++] = c[0]; a[i++] = c[1]; a[i++] = c[2]; a[i++] = c[3]; }
  f.n = i;
}
const quad = (f: Floats, y: number, c: Rgba, p: number[]) => { tri(f, y, c, p[0]!, p[1]!, p[2]!, p[3]!, p[4]!, p[5]!); tri(f, y, c, p[0]!, p[1]!, p[4]!, p[5]!, p[6]!, p[7]!); };
function seg(f: Floats, y: number, c: Rgba, x0: number, z0: number, x1: number, z1: number, w: number): void {
  const dx = x1 - x0, dz = z1 - z0, l = Math.hypot(dx, dz) || 1, nx = (-dz / l) * w / 2, nz = (dx / l) * w / 2;
  quad(f, y, c, [x0 + nx, z0 + nz, x1 + nx, z1 + nz, x1 - nx, z1 - nz, x0 - nx, z0 - nz]);
}
export function pushDecal(f: Floats, d: Decal, y: number): void {
  if (d.color[3] <= 0.002) return;
  if (d.kind === "rect") { quad(f, y, d.color, [d.x, d.z, d.x + d.w, d.z, d.x + d.w, d.z + d.d, d.x, d.z + d.d]); return; }
  if (d.kind === "line") { seg(f, y, d.color, d.x0, d.z0, d.x1, d.z1, Math.max(1.5, d.width)); return; }
  if (d.kind === "poly") { const p = d.pts; for (let i = 0; i < p.length; i++) { const a = p[i]!, b = p[(i + 1) % p.length]!; seg(f, y, d.color, a[0], a[1], b[0], b[1], Math.max(1.5, d.width)); } return; }
  const a0 = d.a0 ?? 0, a1 = d.a1 ?? Math.PI * 2, span = a1 - a0;
  const n = Math.max(8, Math.min(96, Math.ceil((Math.abs(span) * d.r) / 6)));
  if (d.kind === "disc") {
    for (let i = 0; i < n; i++) {
      const t0 = a0 + (span * i) / n, t1 = a0 + (span * (i + 1)) / n;
      tri(f, y, d.color, d.x, d.z, d.x + Math.cos(t0) * d.r, d.z + Math.sin(t0) * d.r, d.x + Math.cos(t1) * d.r, d.z + Math.sin(t1) * d.r);
    }
    return;
  }
  const w = Math.max(1.5, d.width), ri = Math.max(0, d.r - w / 2), ro = d.r + w / 2;
  const dash = d.dash, period = dash ? dash[0] + dash[1] : 0;
  for (let i = 0; i < n; i++) {
    const t0 = a0 + (span * i) / n, t1 = a0 + (span * (i + 1)) / n;
    if (dash) { const mid = (((t0 + t1) / 2 - a0) * d.r) % period; if (mid > dash[0]) continue; }
    const c0 = Math.cos(t0), s0 = Math.sin(t0), c1 = Math.cos(t1), s1 = Math.sin(t1);
    quad(f, y, d.color, [d.x + c0 * ri, d.z + s0 * ri, d.x + c0 * ro, d.z + s0 * ro, d.x + c1 * ro, d.z + s1 * ro, d.x + c1 * ri, d.z + s1 * ri]);
  }
}
export { Floats };

class Map3dRenderer implements View3dRenderer {
  lost = false;
  private gp: WebGLProgram; private lp: WebGLProgram; private fp: WebGLProgram;
  private buf: WebGLBuffer;
  private cssW = 1; private cssH = 1;
  private xr = new Floats();
  private lit = new Floats(); private glass = new Floats(); private dec = new Floats(); private beads = new Floats();
  constructor(private readonly gl: GlContext, private readonly canvas: HTMLCanvasElement, private readonly source: Map3dSource) {
    this.gp = compileProgram(gl, GROUND_VS, GROUND_FS);
    this.lp = compileProgram(gl, LIT_VS, COL_FS);
    this.fp = compileProgram(gl, FLAT_VS, COL_FS);
    this.buf = gl.createBuffer()!;
  }
  resize(cssW: number, cssH: number, dpr: number, dprCap: number): void {
    this.cssW = Math.max(1, cssW); this.cssH = Math.max(1, cssH);
    const r = Math.max(0.5, Math.min(dpr || 1, dprCap));
    const w = Math.max(1, Math.round(this.cssW * r)), h = Math.max(1, Math.round(this.cssH * r));
    if (this.canvas.width !== w) this.canvas.width = w;
    if (this.canvas.height !== h) this.canvas.height = h;
  }
  private draw(p: WebGLProgram, f: Floats, stride: number, lit: boolean): void {
    if (f.n === 0) return;
    const gl = this.gl;
    gl.useProgram(p);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buf);
    gl.bufferData(gl.ARRAY_BUFFER, f.a.subarray(0, f.n), gl.DYNAMIC_DRAW);
    const B = 4 * stride, locs: number[] = [];
    const attr = (name: string, size: number, off: number) => { const l = gl.getAttribLocation(p, name); if (l < 0) return; gl.enableVertexAttribArray(l); gl.vertexAttribPointer(l, size, gl.FLOAT, false, B, off * 4); locs.push(l); };
    attr("aPos", 3, 0);
    if (lit) { attr("aNrm", 3, 3); attr("aCol", 4, 6); } else attr("aCol", 4, 3);
    gl.drawArrays(gl.TRIANGLES, 0, f.n / stride);
    for (const l of locs) gl.disableVertexAttribArray(l);
  }
  render(): void {
    const gl = this.gl;
    if (this.lost || gl.isContextLost()) return;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0.043, 0.059, 0.078, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    const src = this.source();
    if (!src) return;
    const vp = mapViewProj(src.view, this.cssW / this.cssH);
    const scene = buildMap3dScene(src.world, src.view, cameraEye(mapCamera3d(src.view, this.cssW / this.cssH)));
    // Ground (field only; outside stays dark like 2D).
    const fl = scene.field;
    gl.enable(gl.DEPTH_TEST); gl.depthMask(true); gl.disable(gl.BLEND);
    gl.useProgram(this.gp);
    gl.uniformMatrix4fv(gl.getUniformLocation(this.gp, "uVP"), false, vp);
    gl.uniform1f(gl.getUniformLocation(this.gp, "uGrid"), GRID);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([fl.minX, 0, fl.minY, fl.maxX, 0, fl.minY, fl.maxX, 0, fl.maxY, fl.minX, 0, fl.minY, fl.maxX, 0, fl.maxY, fl.minX, 0, fl.maxY]), gl.DYNAMIC_DRAW);
    const a = gl.getAttribLocation(this.gp, "aPos"); gl.enableVertexAttribArray(a); gl.vertexAttribPointer(a, 3, gl.FLOAT, false, 12, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 6); gl.disableVertexAttribArray(a);
    // Decals: painter's order on the ground, blended, no depth.
    this.dec.reset();
    for (const d of scene.decals) pushDecal(this.dec, d, 0.05);
    gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.disable(gl.DEPTH_TEST);
    gl.useProgram(this.fp); gl.uniformMatrix4fv(gl.getUniformLocation(this.fp, "uVP"), false, vp);
    this.draw(this.fp, this.dec, 7, false);
    // Boxes: opaque first (depth write), then see-through ones (ghosts, worn shields).
    this.lit.reset(); this.glass.reset(); this.beads.reset();
    for (const b of scene.boxes) pushBox(b.color[3] >= 0.999 ? this.lit : this.glass, b);
    for (const p of scene.particles) pushBox(this.beads, { x: p.x, z: p.z, y0: p.y - 2, w: 4, d: 4, h: 4, rot: 0, color: [0.91, 0.92, 0.93, 1] });
    gl.enable(gl.DEPTH_TEST);
    gl.useProgram(this.lp);
    gl.uniformMatrix4fv(gl.getUniformLocation(this.lp, "uVP"), false, vp);
    gl.uniform3f(gl.getUniformLocation(this.lp, "uLight"), LIGHT[0], LIGHT[1], LIGHT[2]);
    gl.disable(gl.BLEND); gl.depthMask(true);
    this.draw(this.lp, this.lit, 10, true);
    this.draw(this.lp, this.beads, 10, true);
    gl.enable(gl.BLEND); gl.depthMask(false);
    this.draw(this.lp, this.glass, 10, true);
    // 4: units fully hidden behind a placed shield show through faintly (no depth test).
    this.xr.reset();
    for (const b of scene.xray) pushBox(this.xr, b);
    if (this.xr.n) { gl.disable(gl.DEPTH_TEST); this.draw(this.lp, this.xr, 10, true); gl.enable(gl.DEPTH_TEST); }
    gl.depthMask(true); gl.disable(gl.BLEND);
  }
  dispose(): void {
    const gl = this.gl;
    if (gl.isContextLost()) return;
    gl.deleteBuffer(this.buf); gl.deleteProgram(this.gp); gl.deleteProgram(this.lp); gl.deleteProgram(this.fp);
    gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
}

export const map3dFactory = (source: Map3dSource): View3dRendererFactory => (gl, _kind, canvas) => new Map3dRenderer(gl, canvas, source);
