/**
 * Draw the sortie radio banner on canvas (docs/WINGMAN_LLM_COMMS_V0.md §6).
 * Sits on the map's lower edge so 帰還要請 / カバー stay tappable.
 */
import { CANVAS_THEME, fontSpec, wrapText, type CanvasUI, type Rect } from "@estg/shared";
import type { World } from "./types";
import { currentWingmanRadio, wingmanRadioOpacity } from "./wingmanComms";

/** Phone-sized maps keep the squad near the edges, so radio goes in the HUD instead of over the map. */
export function wingmanRadioUsesHud(map: Rect): boolean {
  return map.w < 420 || map.h < 300;
}

export function wingmanRadioHudLine(world: World): string | null {
  const radio = currentWingmanRadio(world);
  if (!radio || wingmanRadioOpacity(world, radio) <= 0) return null;
  return `${radio.speaker} · 学習 ${radio.learningValue} · ${radio.tierLabel} · ${radio.text}`;
}

export function wingmanRadioBannerRect(map: Rect): Rect {
  const h = 58;
  return { x: map.x + 6, y: map.y + map.h - h - 6, w: Math.max(0, map.w - 12), h };
}

export function drawWingmanRadioBanner(ui: CanvasUI, world: World, map: Rect): void {
  if (wingmanRadioUsesHud(map)) return;
  const radio = currentWingmanRadio(world);
  if (!radio) return;
  const opacity = wingmanRadioOpacity(world, radio);
  if (opacity <= 0) return;
  const r = wingmanRadioBannerRect(map);
  if (r.w < 40 || r.h < 24) return;
  const ctx = ui.context;
  ctx.save();
  ctx.globalAlpha = opacity;
  ui.panel(r, { fill: "#0d1117e6", edge: "#3d4d63", radius: 8 });
  const head = `${radio.speaker} · 学習 ${radio.learningValue} · ${radio.tierLabel}`;
  ui.text(head, r.x + 8, r.y + 14, { size: 11, color: CANVAS_THEME.muted, maxW: r.w - 16 });
  ctx.font = fontSpec(13, 600);
  const lines = wrapText(ctx, radio.text, r.w - 16).slice(0, 2);
  lines.forEach((line, i) => {
    ui.text(line, r.x + 8, r.y + 32 + i * 16, { size: 13, weight: 600, maxW: r.w - 16 });
  });
  ctx.restore();
}

export function wingmanRadioBannerHtml(world: World): string {
  const radio = currentWingmanRadio(world);
  if (!radio) return "";
  const opacity = wingmanRadioOpacity(world, radio);
  if (opacity <= 0) return "";
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
  return `<div class="wingman-radio" id="wingman-radio" style="opacity:${opacity.toFixed(2)}"><div class="wingman-radio-head">${esc(radio.speaker)} · 学習 ${radio.learningValue} · ${esc(radio.tierLabel)}</div><div class="wingman-radio-text">${esc(radio.text)}</div></div>`;
}
