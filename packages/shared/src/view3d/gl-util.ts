/** Tiny GL helpers shared by the lazy 3D renderers (probe and the sortie map). No GL work at import time. */
export class ShaderError extends Error {}
export function compileProgram(gl: WebGLRenderingContext, vs: string, fs: string): WebGLProgram {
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
/** What the controller drives each frame under a screen's hole. */
export interface View3dRenderer {
  lost: boolean;
  /** Backing store = CSS size × min(dpr, cap). */
  resize(cssW: number, cssH: number, dpr: number, dprCap: number): void;
  render(dtMs: number): void;
  dispose(): void;
}
export type GlContext = WebGLRenderingContext | WebGL2RenderingContext;
export type View3dRendererFactory = (gl: GlContext, kind: "webgl2" | "webgl1", canvas: HTMLCanvasElement) => View3dRenderer;
