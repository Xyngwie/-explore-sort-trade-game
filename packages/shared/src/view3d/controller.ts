/**
 * 2D/3D controller（3D_RENDERING_PLAN_V0 PR-1・§10 5・8 神宮決定 2026-11-28）. Small and eager; the WebGL code (`gl-view.ts`) is lazy-loaded.
 * 8. a separate WebGL canvas under the 2D one; the 2D canvas is cleared inside the hole rectangle.
 * 5. a small 「2D｜3D」 toggle in a screen corner; default 2D; the choice is stored under `estg.view3d` (never in the save).
 * Rendering only reads; gameplay, collision and movement are untouched.
 */
import {
  FrameGovernor, VIEW3D_CONTEXT_LOST_MS, effectiveView3d, onboardingActive, readFallback, readView3dPref, toggleVisible,
  writeFallback, writeView3dPref, type View3dFallbackReason, type View3dMode,
} from "./fallback";
import { newOrbitCamera, type OrbitCamera } from "./camera";
import type { View3dRenderer, View3dRendererFactory } from "./gl-util";

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export type HoleRect = { x: number; y: number; w: number; h: number };
export type Corner = "tl" | "tr" | "bl" | "br";
export type View3dOptions = {
  doc: Document;
  storage: Store | null;
  session: Store | null;
  /** Probe screen (`?view3d=probe`, PR-1). */
  probe?: boolean;
  /** Screens that have a 3D view (PR-2a: the sortie map). Asked on every 2D draw; null = no 3D on this screen. */
  screen?: (f: Frame) => View3dScreen | null;
  /** True while the new-game intro is unfinished (#332): no toggle, no 3D. */
  onboarding: () => boolean;
  /** Redraw the 2D surface (the hole appears/disappears). */
  invalidate: () => void;
  corner?: Corner;
  allowSoftware?: boolean;
  /** Test hook only (`__estgView3dTest.fakeFrameMs`): feeds the governor this frame time instead of the real one. */
  fakeFrameMs?: number;
  now?: () => number;
};
export type Frame = { width: number; height: number; dpr: number };
/**
 * One screen with a 3D view. `domToggle`: the corner DOM toggle (probe); screens that draw their own
 * toggle in the 2D canvas set false. `clearHole`: the controller clears the hole in the 2D canvas
 * (false when the screen clears it itself and draws an overlay on top). `load`: the lazy renderer.
 */
export type View3dScreen = { id: string; hole: HoleRect; domToggle: boolean; clearHole: boolean; load?: () => Promise<View3dRendererFactory> };
export const probeHole = (f: Frame): HoleRect => ({ x: Math.round(f.width * 0.2), y: Math.round(f.height * 0.28), w: Math.round(f.width * 0.6), h: Math.round(f.height * 0.34) });

export class View3dController {
  readonly camera: OrbitCamera = newOrbitCamera([0, 0, 0], 700);
  private pref: View3dMode;
  private fallback: View3dFallbackReason | null;
  private glCanvas: HTMLCanvasElement | null = null;
  private view: View3dRenderer | null = null;
  private screenCur: View3dScreen | null = null;
  private runningId: string | null = null;
  private loading = false;
  private shown = false;
  private kind: "webgl2" | "webgl1" | null = null;
  private raf = 0;
  private lastT = 0;
  private gov = new FrameGovernor();
  private starting = 0;
  private lostTimer: ReturnType<typeof setTimeout> | null = null;
  private box: HoleRect | null = null;
  private frame: Frame = { width: 1, height: 1, dpr: 1 };
  private readonly el: HTMLDivElement;
  private readonly toast: HTMLDivElement;
  private onboardingAt = -1e9;
  private onboardingNow = false;
  private frames = 0;
  disposed = false;

  constructor(private readonly o: View3dOptions) {
    this.pref = readView3dPref(o.storage);
    this.fallback = readFallback(o.session);
    const doc = o.doc;
    this.el = doc.createElement("div");
    this.el.id = "wl-view3d-toggle"; this.el.setAttribute("role", "group"); this.el.setAttribute("aria-label", "表示切替");
    this.el.hidden = true;
    const c = o.corner ?? "br", v = c[0] === "t" ? "top:calc(env(safe-area-inset-top,0px) + 8px)" : "bottom:calc(env(safe-area-inset-bottom,0px) + 76px)", h = c[1] === "l" ? "left:8px" : "right:8px";
    this.el.style.cssText = `position:fixed;${v};${h};z-index:20;display:none;border:1px solid #30363d;border-radius:8px;overflow:hidden;background:#0d1117;font:600 13px system-ui,sans-serif`;
    for (const m of ["2d", "3d"] as const) {
      const b = doc.createElement("button");
      b.type = "button"; b.dataset.mode = m; b.textContent = m === "2d" ? "2D" : "3D";
      b.style.cssText = "all:unset;box-sizing:border-box;min-width:44px;min-height:36px;padding:0 10px;display:flex;align-items:center;justify-content:center;cursor:pointer;color:#c9d1d9";
      b.addEventListener("click", () => this.setMode(m));
      this.el.appendChild(b);
      if (m === "2d") { const sep = doc.createElement("span"); sep.textContent = "｜"; sep.style.cssText = "display:none"; this.el.appendChild(sep); }
    }
    this.toast = doc.createElement("div");
    this.toast.id = "wl-view3d-toast"; this.toast.hidden = true; this.toast.setAttribute("role", "status");
    this.toast.style.cssText = "position:fixed;left:50%;transform:translateX(-50%);bottom:calc(env(safe-area-inset-bottom,0px) + 128px);z-index:21;padding:8px 12px;border-radius:8px;background:#161b22;border:1px solid #30363d;color:#e6edf3;font:13px system-ui,sans-serif";
    doc.body.append(this.el, this.toast);
    this.syncToggle();
    // 3D starts from `layout`, once the screen with a 3D view is known.
  }

  /** What is drawn now: 3D only when chosen and nothing failed this session. */
  get mode(): View3dMode { return effectiveView3d(this.pref, this.fallback); }
  get fallbackReason(): View3dFallbackReason | null { return this.fallback; }
  /** True while a WebGL view is up and drawing under the hole. */
  get active(): boolean { return !!this.view && !!this.glCanvas && !this.fallback; }
  get hole(): HoleRect | null { return this.active ? this.box : null; }
  /** Id of the screen whose 3D view is drawing now (null = 2D). */
  get activeScreen(): string | null { return this.active ? this.runningId : null; }
  /** Whether a 2D/3D toggle may be shown on the current screen (not during onboarding, #332). */
  get toggleShown(): boolean { return this.shown; }
  private now(): number { return this.o.now ? this.o.now() : performance.now(); }
  private allowed(screen: View3dScreen | null): boolean {
    const t = this.now();
    if (t - this.onboardingAt > 1000) { this.onboardingNow = this.o.onboarding(); this.onboardingAt = t; }
    return toggleVisible({ screenHas3d: !!screen, onboarding: this.onboardingNow });
  }
  private screenFor(f: Frame): View3dScreen | null {
    if (this.o.screen) { const s = this.o.screen(f); if (s) return s; }
    return this.o.probe ? { id: "probe", hole: probeHole(f), domToggle: true, clearHole: true } : null;
  }

  /** Called from the 2D draw: places the WebGL canvas and the toggle, then clears the hole in the 2D canvas. */
  layout(f: Frame, ctx: { clearRect(x: number, y: number, w: number, h: number): void }): void {
    this.frame = f;
    const screen = this.screenFor(f);
    const ok = this.allowed(screen);
    this.shown = ok;
    if ((!ok || screen?.id !== this.runningId) && (this.view || this.loading)) this.stop();
    this.screenCur = ok ? screen : null;
    this.el.hidden = !(ok && screen?.domToggle);
    this.syncToggle();
    if (ok && this.mode === "3d" && !this.view && !this.loading) void this.start();
    if (!ok || !screen || !this.glCanvas) return;
    this.box = screen.hole;
    const c = this.glCanvas.style, b = this.box;
    c.left = `${b.x}px`; c.top = `${b.y}px`; c.width = `${b.w}px`; c.height = `${b.h}px`;
    this.view?.resize(b.w, b.h, f.dpr, this.gov.dprCap);
    if (this.active && screen.clearHole) ctx.clearRect(b.x, b.y, b.w, b.h);
  }

  setMode(m: View3dMode): void {
    if (this.disposed) return;
    this.pref = m; writeView3dPref(this.o.storage, m);
    if (m === "3d") { this.fallback = null; writeFallback(this.o.session, null); this.toast.hidden = true; if (this.screenCur) void this.start(); }
    else this.stop();
    this.syncToggle(); this.o.invalidate();
  }

  private syncToggle(): void {
    // Inline display wins over the [hidden] attribute, so set it from `hidden` (the toggle must really vanish, e.g. during onboarding #332).
    this.el.style.display = this.el.hidden ? "none" : "flex";
    const eff = this.mode;
    this.el.dataset.mode = eff;
    if (this.fallback) this.el.dataset.fallback = this.fallback; else delete this.el.dataset.fallback;
    for (const b of Array.from(this.el.querySelectorAll("button"))) b.setAttribute("aria-pressed", String(b.dataset.mode === eff));
    for (const b of Array.from(this.el.querySelectorAll("button"))) (b as HTMLElement).style.background = b.dataset.mode === eff ? "#1f6feb" : "transparent";
  }

  private async start(): Promise<void> {
    const screen = this.screenCur;
    if (this.view || this.loading || this.disposed || !screen) return;
    const token = ++this.starting;
    this.loading = true;
    let mod: typeof import("./gl-view");
    let make: View3dRendererFactory;
    try {
      mod = await import("./gl-view");
      make = screen.load ? await screen.load() : mod.probeFactory(this.camera);
    } catch { if (token === this.starting) { this.loading = false; this.fail("unavailable"); } return; }
    if (token !== this.starting) return;
    this.loading = false;
    if (this.disposed || this.mode !== "3d" || this.screenCur?.id !== screen.id) return;
    const canvas = this.o.doc.createElement("canvas");
    canvas.id = "wl-gl"; canvas.setAttribute("aria-hidden", "true");
    canvas.style.cssText = "position:absolute;pointer-events:none;z-index:0;display:block";
    const opened = mod.openGl(canvas, this.o.allowSoftware === true);
    if ("fail" in opened) return this.fail(opened.fail);
    let view: View3dRenderer;
    try { view = make(opened.gl, opened.kind, canvas); } catch { return this.fail("shader_failed"); }
    canvas.addEventListener("webglcontextlost", (e) => { e.preventDefault(); if (this.view) this.view.lost = true; this.lostTimer = setTimeout(() => this.fail("context_lost"), VIEW3D_CONTEXT_LOST_MS); });
    canvas.addEventListener("webglcontextrestored", () => {
      if (this.lostTimer) { clearTimeout(this.lostTimer); this.lostTimer = null; }
      if (this.glCanvas !== canvas) return;
      try { this.view = make(opened.gl, opened.kind, canvas); this.o.invalidate(); } catch { this.fail("shader_failed"); }
    });
    // Under the 2D canvas: same parent, inserted before it.
    const two = this.o.doc.getElementById("wl-canvas");
    if (two?.parentElement) two.parentElement.insertBefore(canvas, two); else this.o.doc.body.prepend(canvas);
    canvas.dataset.gl = opened.kind;
    canvas.dataset.screen = screen.id;
    this.glCanvas = canvas; this.view = view; this.kind = opened.kind; this.runningId = screen.id;
    this.gov = new FrameGovernor(); this.lastT = 0; this.frames = 0;
    this.syncToggle(); this.o.invalidate();
    this.loop();
  }

  private loop = (): void => {
    if (!this.view || this.disposed) return;
    this.raf = this.o.doc.defaultView!.requestAnimationFrame((t) => {
      this.raf = 0;
      if (!this.view) return;
      if (this.o.doc.visibilityState === "hidden") { this.lastT = 0; this.gov.reset(); this.loop(); return; }
      const dt = this.lastT ? t - this.lastT : 0;
      this.lastT = t;
      if (!this.frameStep(dt)) return;
      this.loop();
    });
  };

  /**
   * One rAF frame (split out for the selftest): feed the governor, apply a lower DPR at once (a still
   * screen may not redraw the 2D layer for a long time, so waiting for `layout` would keep the slow
   * backing store until the fallback), then render. False when it fell back to 2D.
   */
  frameStep(dt: number): boolean {
    if (!this.view) return false;
    if (dt > 0) {
      const a = this.gov.feed(this.o.fakeFrameMs != null ? this.o.fakeFrameMs : dt);
      if (a === "fallback") { this.fail("slow"); return false; }
      if (a === "lower_quality" && this.box) {
        this.view.resize(this.box.w, this.box.h, this.frame.dpr, this.gov.dprCap);
        if (this.glCanvas) this.glCanvas.dataset.dprCap = String(this.gov.dprCap);
      }
    }
    this.view.render(dt);
    if (this.glCanvas && ++this.frames % 8 === 1) { this.glCanvas.dataset.frames = String(this.frames); this.glCanvas.dataset.dprCap = String(this.gov.dprCap); }
    return true;
  }

  private stop(): void {
    this.starting++;
    this.loading = false;
    const was = this.view;
    if (this.raf) { this.o.doc.defaultView!.cancelAnimationFrame(this.raf); this.raf = 0; }
    if (this.lostTimer) { clearTimeout(this.lostTimer); this.lostTimer = null; }
    try { this.view?.dispose(); } catch { /* lost */ }
    this.glCanvas?.remove();
    this.view = null; this.glCanvas = null; this.kind = null; this.box = null; this.runningId = null;
    if (was) this.o.invalidate();
  }

  /** Back to 2D for this session (plan §6) with a short toast; choosing 3D again retries. */
  fail(reason: View3dFallbackReason): void {
    if (this.disposed) return;
    this.stop();
    this.fallback = reason; writeFallback(this.o.session, reason);
    this.toast.dataset.reason = reason;
    this.toast.textContent = "3D を開けないため 2D 表示に戻しました";
    this.toast.hidden = false;
    this.o.doc.defaultView!.setTimeout(() => { this.toast.hidden = true; }, 4000);
    this.syncToggle(); this.o.invalidate();
  }

  dispose(): void { this.stop(); this.disposed = true; this.el.remove(); this.toast.remove(); }
  get glKind(): "webgl2" | "webgl1" | null { return this.kind; }
}

export { onboardingActive };
