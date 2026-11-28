/**
 * Entry used by the canvas edition (trade/canvas). Side-effect free: no DOM
 * listeners, no CSS. docs/CANVAS_UNIFIED_V0.md §14.
 */
export { ExploreScene, EXPLORE_MAP_ASPECT, layoutExploreSortie, type ExploreHost, type ExploreSortieLayout, type ExploreView3dHost } from "./canvas/explore-scene";
/** 3D sortie map renderer (PR-2a): a separate lazy chunk, loaded only when 3D is shown. */
export const loadMap3dRenderer = () => import("./game/map3d/renderer");
export { inspectShieldFixture } from "./debug/shieldFixture";
export { exploreBgm, drainSortieSfx, CONTACT_HOLD_SEC, type ContactMemo } from "./game/sceneAudio";
