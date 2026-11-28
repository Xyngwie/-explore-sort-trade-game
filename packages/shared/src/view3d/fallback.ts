/**
 * 3D → 2D fallback decisions（3D_RENDERING_PLAN_V0 §6・§10-11 神宮決定 2026-11-28）. Pure and DOM-free.
 * 2D is the default; 3D runs only when chosen AND nothing has failed in this session.
 */
export const VIEW3D_PREF_KEY = "estg.view3d";
export const VIEW3D_FALLBACK_KEY = "estg.view3d.fallback";
/** 11. median frame time over 33 ms for 3 s at the lowest quality → fall back (神宮決定 2026-11-28). */
export const VIEW3D_SLOW_MS = 33;
export const VIEW3D_SLOW_WINDOW_MS = 3000;
/** 3 s without a restored context → fall back. */
export const VIEW3D_CONTEXT_LOST_MS = 3000;
/** DPR caps, best first (§5: 2 → 1.5 → 1). */
export const VIEW3D_QUALITY_DPR = [2, 1.5, 1] as const;

export type View3dMode = "2d" | "3d";
export type View3dFallbackReason = "unavailable" | "perf_caveat" | "shader_failed" | "context_lost" | "slow";
const REASONS: readonly string[] = ["unavailable", "perf_caveat", "shader_failed", "context_lost", "slow"];
export const isFallbackReason = (v: unknown): v is View3dFallbackReason => typeof v === "string" && REASONS.includes(v);

type Store = { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void };
/** The saved choice; anything but "3d" is 2D (default 2D until PR-5, plan §10-5). */
export function readView3dPref(s: Pick<Store, "getItem"> | null | undefined): View3dMode {
  try { return s?.getItem(VIEW3D_PREF_KEY) === "3d" ? "3d" : "2d"; } catch { return "2d"; }
}
export function writeView3dPref(s: Pick<Store, "setItem"> | null | undefined, mode: View3dMode): void {
  try { s?.setItem(VIEW3D_PREF_KEY, mode); } catch { /* private mode */ }
}
export function readFallback(s: Pick<Store, "getItem"> | null | undefined): View3dFallbackReason | null {
  try { const v = s?.getItem(VIEW3D_FALLBACK_KEY); return isFallbackReason(v) ? v : null; } catch { return null; }
}
export function writeFallback(s: Pick<Store, "setItem" | "removeItem"> | null | undefined, r: View3dFallbackReason | null): void {
  try { if (r) s?.setItem(VIEW3D_FALLBACK_KEY, r); else s?.removeItem(VIEW3D_FALLBACK_KEY); } catch { /* private mode */ }
}
/** What is drawn: 3D only when chosen and not failed this session. */
export const effectiveView3d = (pref: View3dMode, fallback: View3dFallbackReason | null): View3dMode => (pref === "3d" && !fallback ? "3d" : "2d");

/** Context creation result → fallback reason (null = usable). `softwareOnly` = only a software renderer opened. */
export function contextFallback(r: { webgl2: boolean; webgl1: boolean; softwareOnly: boolean }): View3dFallbackReason | null {
  if (r.webgl2 || r.webgl1) return null;
  return r.softwareOnly ? "perf_caveat" : "unavailable";
}
export type GlKind = "webgl2" | "webgl1";
export const pickGlKind = (r: { webgl2: boolean; webgl1: boolean }): GlKind | null => (r.webgl2 ? "webgl2" : r.webgl1 ? "webgl1" : null);

/**
 * Toggle visibility: never during onboarding (#332 route untouched), only on screens that offer 3D,
 * and only when 3D can exist on this device (a failed session still shows it, to retry by hand).
 */
export function toggleVisible(o: { screenHas3d: boolean; onboarding: boolean }): boolean { return o.screenHas3d && !o.onboarding; }
/** Onboarding = the new-game intro is unfinished (#332: `newGameIntro` present and no `firstSortie` yet; it stays in the save afterwards). */
export const onboardingActive = (hub: { newGameIntro?: { firstSortie?: unknown } } | null | undefined): boolean => !!hub?.newGameIntro && !hub.newGameIntro.firstSortie;

/** Frame-time governor: lower the DPR tier when slow; fall back only when the lowest tier is slow too. */
export type GovernorAction = "none" | "lower_quality" | "fallback";
export class FrameGovernor {
  tier = 0;
  private samples: number[] = [];
  private span = 0;
  constructor(private readonly slowMs = VIEW3D_SLOW_MS, private readonly windowMs = VIEW3D_SLOW_WINDOW_MS, private readonly tiers = VIEW3D_QUALITY_DPR.length) {}
  get dprCap(): number { return VIEW3D_QUALITY_DPR[Math.min(this.tier, VIEW3D_QUALITY_DPR.length - 1)]!; }
  /** Gaps over 1 s (tab hidden, debugger) are not frames of play. */
  feed(dtMs: number): GovernorAction {
    if (!Number.isFinite(dtMs) || dtMs <= 0 || dtMs > 1000) return "none";
    this.samples.push(dtMs); this.span += dtMs;
    if (this.span < this.windowMs) return "none";
    const s = [...this.samples].sort((a, b) => a - b), median = s[Math.floor(s.length / 2)]!;
    this.reset();
    if (median <= this.slowMs) return "none";
    if (this.tier < this.tiers - 1) { this.tier++; return "lower_quality"; }
    return "fallback";
  }
  reset(): void { this.samples = []; this.span = 0; }
}
