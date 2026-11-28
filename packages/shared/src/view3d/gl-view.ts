/**
 * Hand-written WebGL base（3D_RENDERING_PLAN_V0 PR-1）. Lazy-loaded: imported only when 3D is on.
 * WebGL2 first, then WebGL1 (shaders are GLSL ES 1.00 so both run them; WebGL2 matters for PR-2 instancing).
 * Draws a minimal scene — the white-shell ground (grooves are a shader pattern) and one box — to prove the base.
 */
import type { Mat4 } from "./mat4";
import { cameraEye, cameraViewProj, type OrbitCamera } from "./camera";
import { contextFallback, type GlKind, type View3dFallbackReason } from "./fallback";

export type OpenResult = { gl: WebGLRenderingContext | WebGL2RenderingContext; kind: GlKind } | { fail: View3dFallbackReason };

/** Open a context. A software-only renderer counts as a major performance caveat unless `allowSoftware` (tests). */
export function openGl(canvas: HTMLCanvasElement, allowSoftware = false): OpenResult {
  const attrs = { alpha: true, premultipliedAlpha: true, antialias: true, depth: true, powerPreference: "high-performance" as const };
  const tryOpen = (c: HTMLCanvasElement, kind: "webgl2" | "webgl", caveat: boolean) => {
    try { return c.getContext(kind, { ...attrs, failIfMajorPerformanceCaveat: caveat }) as WebGLRenderingContext | WebGL2RenderingContext | null; } catch { return null; }
  };
  for (const kind of ["webgl2", "webgl"] as const) {
    const gl = tryOpen(canvas, kind, true);
    if (gl) return { gl, kind: kind === "webgl2" ? "webgl2" : "webgl1" };
  }
  const probe = canvas.ownerDocument.createElement("canvas");
  const soft2 = !!tryOpen(probe, "webgl2", false);
  const soft1 = !soft2 && !!tryOpen(canvas.ownerDocument.createElement("canvas"), "webgl", false);
  if ((soft2 || soft1) && allowSoftware) {
    for (const kind of ["webgl2", "webgl"] as const) {
      const gl = tryOpen(canvas, kind, false);
      if (gl) return { gl, kind: kind === "webgl2" ? "webgl2" : "webgl1" };
    }
  }
  const r = contextFallback({ webgl2: false, webgl1: false, softwareOnly: soft2 || soft1 });
  return { fail: r ?? "unavailable" };
}

const GROUND_VS = `attribute vec3 aPos; uniform mat4 uVP; varying vec3 vW; void main(){ vW = aPos; gl_Position = uVP * vec4(aPos, 1.0); }`;
const GROUND_FS = `precision mediump float; varying vec3 vW; uniform vec3 uEye; uniform float uFar;
void main(){
  vec2 g = abs(fract(vW.xz / 50.0) - 0.5);
  float groove = step(0.47, max(g.x, g.y));
  vec3 shell = mix(vec3(0.93, 0.95, 0.97), vec3(0.62, 0.66, 0.70), groove);
  float f = clamp(length(vW.xz - uEye.xz) / uFar, 0.0, 1.0);
  gl_FragColor = vec4(mix(shell, vec3(0.05, 0.07, 0.09), f * f), 1.0);
}`;
const BOX_VS = `attribute vec3 aPos; attribute vec3 aNrm; uniform mat4 uVP; uniform mat4 uM; varying float vL;
void main(){ vec3 n = normalize(mat3(uM[0].xyz, uM[1].xyz, uM[2].xyz) * aNrm); vL = 0.35 + 0.65 * max(dot(n, normalize(vec3(0.4, 0.8, 0.3))), 0.0); gl_Position = uVP * uM * vec4(aPos, 1.0); }`;
const BOX_FS = `precision mediump float; varying float vL; uniform vec3 uColor; void main(){ gl_FragColor = vec4(uColor * vL, 1.0); }`;

export class ShaderError extends Error {}
function program(gl: WebGLRenderingContext, vs: string, fs: string): WebGLProgram {
  const sh = (type: number, src: string) => {
    const s = gl.createShader(type);
    if (!s) throw new ShaderError("createShader");
    gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new ShaderError(gl.getShaderInfoLog(s) ?? "compile");
    return s;
  };
  const p = gl.createProgram();
  if (!p) throw new ShaderError("createProgram");
  gl.attachShader(p, sh(gl.VERTEX_SHADER, vs)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new ShaderError(gl.getProgramInfoLog(p) ?? "link");
  return p;
}

/** World-sized ground (1400×1000, centred on the origin) and a unit box. */
export const GROUND_W = 1400, GROUND_H = 1000;
const BOX = (() => {
  const f = [[0, 0, 1], [0, 0, -1], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0]] as const, out: number[] = [];
  for (const n of f) {
    const a = n[0] !== 0 ? [0, 1, 0] : [1, 0, 0], b = [n[1] * a[2]! - n[2] * a[1]!, n[2] * a[0]! - n[0] * a[2]!, n[0] * a[1]! - n[1] * a[0]!];
    const c = (s: number, t: number) => [n[0] * 0.5 + a[0]! * s * 0.5 + b[0]! * t * 0.5, n[1] * 0.5 + a[1]! * s * 0.5 + b[1]! * t * 0.5, n[2] * 0.5 + a[2]! * s * 0.5 + b[2]! * t * 0.5];
    for (const [s, t] of [[-1, -1], [1, -1], [1, 1], [-1, -1], [1, 1], [-1, 1]] as const) out.push(...c(s, t), ...n);
  }
  return new Float32Array(out);
})();

export class GlView {
  private gp: WebGLProgram; private bp: WebGLProgram;
  private groundBuf: WebGLBuffer; private boxBuf: WebGLBuffer;
  private cssW = 1; private cssH = 1;
  lost = false;
  constructor(readonly gl: WebGLRenderingContext | WebGL2RenderingContext, readonly kind: GlKind, private readonly canvas: HTMLCanvasElement) {
    this.gp = program(gl, GROUND_VS, GROUND_FS);
    this.bp = program(gl, BOX_VS, BOX_FS);
    const hw = GROUND_W / 2, hh = GROUND_H / 2;
    this.groundBuf = gl.createBuffer()!; gl.bindBuffer(gl.ARRAY_BUFFER, this.groundBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-hw, 0, -hh, hw, 0, -hh, hw, 0, hh, -hw, 0, -hh, hw, 0, hh, -hw, 0, hh]), gl.STATIC_DRAW);
    this.boxBuf = gl.createBuffer()!; gl.bindBuffer(gl.ARRAY_BUFFER, this.boxBuf);
    gl.bufferData(gl.ARRAY_BUFFER, BOX, gl.STATIC_DRAW);
  }
  /** Backing store = CSS size × min(device pixel ratio, cap). */
  resize(cssW: number, cssH: number, dpr: number, dprCap: number): void {
    this.cssW = Math.max(1, cssW); this.cssH = Math.max(1, cssH);
    const r = Math.max(0.5, Math.min(dpr || 1, dprCap));
    const w = Math.max(1, Math.round(this.cssW * r)), h = Math.max(1, Math.round(this.cssH * r));
    if (this.canvas.width !== w) this.canvas.width = w;
    if (this.canvas.height !== h) this.canvas.height = h;
  }
  render(cam: OrbitCamera): void {
    const gl = this.gl;
    if (this.lost || gl.isContextLost()) return;
    const vp: Mat4 = cameraViewProj(cam, this.cssW / this.cssH);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0.05, 0.07, 0.09, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    const eye = cameraEye(cam);
    gl.useProgram(this.gp);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.groundBuf);
    let a = gl.getAttribLocation(this.gp, "aPos"); gl.enableVertexAttribArray(a); gl.vertexAttribPointer(a, 3, gl.FLOAT, false, 12, 0);
    gl.uniformMatrix4fv(gl.getUniformLocation(this.gp, "uVP"), false, vp);
    gl.uniform3f(gl.getUniformLocation(this.gp, "uEye"), eye[0], eye[1], eye[2]);
    gl.uniform1f(gl.getUniformLocation(this.gp, "uFar"), cam.distance * 3);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    gl.disableVertexAttribArray(a);
    gl.useProgram(this.bp);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.boxBuf);
    a = gl.getAttribLocation(this.bp, "aPos"); const n = gl.getAttribLocation(this.bp, "aNrm");
    gl.enableVertexAttribArray(a); gl.vertexAttribPointer(a, 3, gl.FLOAT, false, 24, 0);
    gl.enableVertexAttribArray(n); gl.vertexAttribPointer(n, 3, gl.FLOAT, false, 24, 12);
    const s = 40, m = new Float32Array([s, 0, 0, 0, 0, s, 0, 0, 0, 0, s, 0, cam.target[0], s / 2, cam.target[2], 1]);
    gl.uniformMatrix4fv(gl.getUniformLocation(this.bp, "uVP"), false, vp);
    gl.uniformMatrix4fv(gl.getUniformLocation(this.bp, "uM"), false, m);
    gl.uniform3f(gl.getUniformLocation(this.bp, "uColor"), 0.31, 0.56, 0.91);
    gl.drawArrays(gl.TRIANGLES, 0, 36);
    gl.disableVertexAttribArray(a); gl.disableVertexAttribArray(n);
  }
  dispose(): void {
    const gl = this.gl;
    if (gl.isContextLost()) return;
    gl.deleteBuffer(this.groundBuf); gl.deleteBuffer(this.boxBuf); gl.deleteProgram(this.gp); gl.deleteProgram(this.bp);
    gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
}
