/** Wingman LLM radio: soul tiers, prompt, cooldown, fallback. docs/WINGMAN_LLM_COMMS_V0.md */
import assert from "node:assert/strict";
import {
  GEMINI_API_KEY_STORAGE_KEY,
  createHubSave,
  serializeHubSave,
  writeGeminiApiKey,
} from "@estg/shared";
import { createWorld, bootstrapFromSearch, startSortie } from "./game/world";
import { updateSquadIntel } from "./game/vision";
import {
  buildWingmanCommsPrompt,
  currentWingmanRadio,
  detectWingmanTrigger,
  fallbackWingmanLine,
  setWingmanCommsHooks,
  snapshotWingmanComms,
  tickWingmanComms,
  wingmanCommsHistory,
  wingmanCommsInFlight,
} from "./game/wingmanComms";
import {
  learningValueFromCells,
  soulPromptTone,
  soulTierFromLearningValue,
} from "./game/wingmanSoul";
import { snapshotSortieWorld } from "./game/checkpoint";

class MemStore {
  private readonly map = new Map<string, string>();
  getItem(key: string): string | null { return this.map.has(key) ? this.map.get(key)! : null; }
  setItem(key: string, value: string): void { this.map.set(key, String(value)); }
  removeItem(key: string): void { this.map.delete(key); }
}

assert.equal(learningValueFromCells([]), 0);
assert.equal(learningValueFromCells([{ ledger: "survival", action: "hold", subject: "none", distance: "mid", circle: "late", hp: "high", cargo: "none", tries: 10 }, { ledger: "combat", action: "fight", subject: "normal", distance: "near", circle: "late", hp: "high", cargo: "none", tries: 14 }]), 24);
assert.equal(soulTierFromLearningValue(0), 0);
assert.equal(soulTierFromLearningValue(23), 0);
assert.equal(soulTierFromLearningValue(24), 1);
assert.equal(soulTierFromLearningValue(79), 1);
assert.equal(soulTierFromLearningValue(80), 2);
assert.equal(soulTierFromLearningValue(199), 2);
assert.equal(soulTierFromLearningValue(200), 3);
assert.match(soulPromptTone(0), /機械的/);
assert.match(soulPromptTone(3), /魂/);

{
  const prompt0 = buildWingmanCommsPrompt({
    speaker: "僚機A", callsign: "僚機A", learningValue: 3, tier: 0,
    hp: 80, maxHp: 80, shield: "なし", ammo: 20, ammoCap: 28,
    enemiesVisible: 1, wrecksNearby: 0, containersOpen: 2,
    order: "帯同/hold", elapsedSec: 12, event: "enemy", recentLines: ["異常なし。隊形を維持。"],
  });
  assert.match(prompt0, /魂段階: 0/);
  assert.match(prompt0, /機械的な現状報告/);
  assert.match(prompt0, /僚機A/);
  assert.match(prompt0, /異常なし。隊形を維持。/);
  const prompt3 = buildWingmanCommsPrompt({
    speaker: "僚機B", callsign: "僚機B", learningValue: 240, tier: 3,
    hp: 40, maxHp: 80, shield: "10/20", ammo: 4, ammoCap: 28,
    enemiesVisible: 0, wrecksNearby: 1, containersOpen: 0,
    order: "回収/carry", elapsedSec: 90, event: "quiet", recentLines: [],
  });
  assert.match(prompt3, /魂段階: 3/);
  assert.match(prompt3, /素朴な疑問/);
}

assert.equal(fallbackWingmanLine(0, "quiet", []).includes("巡回"), true);
assert.match(fallbackWingmanLine(3, "quiet", []), /霧|何を見ている/);
assert.notEqual(fallbackWingmanLine(3, "quiet", ["今日の霧、なんだか落ち着くな。"]), "今日の霧、なんだか落ち着くな。");

function sortieWorld() {
  const w = createWorld(bootstrapFromSearch("?deployedInstanceIds=cap,wing-a,wing-b"));
  startSortie(w);
  w.phase = "sortie";
  w.elapsed = 0;
  return w;
}

{
  const store = new MemStore();
  setWingmanCommsHooks({ store, cooldownSec: 30, forceFallback: true });
  const w = sortieWorld();
  w.mechLearningWork = {
    "wing-a": [{ ledger: "survival", action: "hold", subject: "none", distance: "far", circle: "late", hp: "high", cargo: "none", tries: 12 }],
  };
  await tickWingmanComms(w);
  const radio = currentWingmanRadio(w);
  assert.ok(radio, "fallback radio speaks without a key");
  assert.equal(radio!.source, "fallback");
  assert.ok(radio!.text.length > 0 && radio!.text.length <= 45);
  const first = radio!.text;
  await tickWingmanComms(w);
  assert.equal(currentWingmanRadio(w)!.text, first, "cooldown blocks a second line");
  assert.equal(wingmanCommsHistory(w).length, 1);
  w.elapsed = 31;
  await tickWingmanComms(w);
  assert.equal(wingmanCommsHistory(w).length, 2, "after cooldown another line is allowed");
}

{
  const store = new MemStore();
  const secret = "live-test-key-ABCDEFGH";
  writeGeminiApiKey(secret, store);
  let calls = 0;
  let release: ((value: Response) => void) | null = null;
  setWingmanCommsHooks({
    store,
    cooldownSec: 1,
    fetchImpl: () => {
      calls += 1;
      return new Promise<Response>((resolve) => { release = resolve; });
    },
  });
  const w = sortieWorld();
  const pending = tickWingmanComms(w);
  await Promise.resolve();
  assert.equal(wingmanCommsInFlight(w), true);
  await tickWingmanComms(w);
  assert.equal(calls, 1, "at most one Gemini request");
  release!({
    ok: true,
    json: async () => ({ candidates: [{ content: { parts: [{ text: "残弾、まだ足りる。" }] } }] }),
  } as Response);
  await pending;
  assert.equal(currentWingmanRadio(w)?.text, "残弾、まだ足りる。");
  assert.equal(currentWingmanRadio(w)?.source, "llm");
}

{
  const store = new MemStore();
  writeGeminiApiKey("broken-key-123456", store);
  setWingmanCommsHooks({
    store,
    cooldownSec: 1,
    fetchImpl: async () => ({ ok: false, json: async () => ({}) }) as Response,
  });
  const w = sortieWorld();
  await tickWingmanComms(w);
  assert.equal(currentWingmanRadio(w)?.source, "fallback", "HTTP error falls back locally");
}

{
  const store = new MemStore();
  writeGeminiApiKey("checkpoint-secret-XYZ", store);
  setWingmanCommsHooks({ store, cooldownSec: 30, forceFallback: true });
  const w = sortieWorld();
  await tickWingmanComms(w);
  const snap = JSON.stringify(snapshotSortieWorld(w));
  assert.equal(snap.includes("checkpoint-secret-XYZ"), false);
  assert.equal(snap.includes(GEMINI_API_KEY_STORAGE_KEY), false);
  const hub = serializeHubSave(createHubSave({ credits: 1, inventory: {}, fleet: [], circuits: [] } as never));
  assert.equal(hub.includes("checkpoint-secret-XYZ"), false);
}

{
  const w = sortieWorld();
  const wing = w.wingmen[0]!;
  w.mechLearningWork = { [wing.instanceId!]: [{ ledger: "combat", action: "fight", subject: "normal", distance: "near", circle: "close", hp: "low", cargo: "none", tries: 200 }] };
  const snap = snapshotWingmanComms(w, wing, "quiet", []);
  assert.equal(snap.learningValue, 200);
  assert.equal(snap.tier, 3);
}

{
  const w = sortieWorld();
  const wing = w.wingmen[0]!;
  w.mechLearningWork = { [wing.instanceId!]: [] };
  w.mechCommandWork = { [wing.instanceId!]: [{ ledger: "command", stance: "raid", subject: "none", tries: 200 }] };
  const snap = snapshotWingmanComms(w, wing, "quiet", []);
  assert.equal(snap.learningValue, 200, "command tries count toward the soul tier");
  assert.equal(snap.tier, 3);
}

{
  const w = sortieWorld();
  const wing = w.wingmen[0]!;
  const foe = w.enemies[0]!;
  foe.alive = true;
  foe.hp = foe.maxHp;
  foe.pos = { x: wing.pos.x + 40, y: wing.pos.y };
  updateSquadIntel(w);
  wing.hitWarnT = 0;
  wing.engageWarnT = 0;
  if (wing.instanceId) w.currentAmmo[wing.instanceId] = 28;
  const trigger = detectWingmanTrigger(w, wing, { hp: wing.hp, ammo: 28, salvaged: wing.salvagedCount, wrecks: 0, enemies: 1 });
  assert.equal(trigger, null, "a still-visible enemy is not a quiet patrol");
}

{
  const store = new MemStore();
  writeGeminiApiKey("dead-speaker-key-1234", store);
  let release: ((value: Response) => void) | null = null;
  setWingmanCommsHooks({
    store,
    cooldownSec: 1,
    fetchImpl: () => new Promise<Response>((resolve) => { release = resolve; }),
  });
  const w = sortieWorld();
  const pending = tickWingmanComms(w);
  await Promise.resolve();
  for (const wing of w.wingmen) { wing.alive = false; wing.hp = 0; }
  release!({
    ok: true,
    json: async () => ({ candidates: [{ content: { parts: [{ text: "まだ動ける。" }] } }] }),
  } as Response);
  await pending;
  assert.equal(currentWingmanRadio(w), null, "a destroyed wingman does not publish after the request");
}

setWingmanCommsHooks(null);
console.log("wingmanComms selftest passed");
