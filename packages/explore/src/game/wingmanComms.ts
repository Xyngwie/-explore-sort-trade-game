/**
 * Autopilot wingman radio during a sortie (docs/WINGMAN_LLM_COMMS_V0.md).
 * Runtime only: nothing here writes HubSave, checkpoints, or the API key.
 */
import {
  GEMINI_RADIO_MAX_CHARS,
  MECH_AMMO_BASE_CAPACITY,
  clipRadioLine,
  generateGeminiText,
  isWingmanLlmEnabled,
  readGeminiApiKey,
  type GeminiFetch,
  type GeminiKeyStore,
} from "@estg/shared";
import { carriedWreckIds } from "./carry";
import { usableAmmo } from "./circuitPlay";
import { isWingmanMobileFor } from "./commandUnlock";
import { isLearningWingman } from "./learning";
import { equippedShield } from "./shields";
import { STANCE_LABEL, type Unit, type World } from "./types";
import { enemyVisibleToSquad } from "./vision";
import {
  learningValueFromCells,
  soulPromptTone,
  soulTierFromLearningValue,
  SOUL_TIER_LABEL_JA,
  type SoulTier,
} from "./wingmanSoul";

export const WINGMAN_COMMS_COOLDOWN_MIN_SEC = 25;
export const WINGMAN_COMMS_COOLDOWN_MAX_SEC = 45;
export const WINGMAN_COMMS_HISTORY_MAX = 8;
export const WINGMAN_COMMS_FADE_SEC = 7;
export const WINGMAN_COMMS_HIDE_SEC = 9;

export type WingmanCommsTrigger =
  | "hit"
  | "combat"
  | "enemy"
  | "ammo"
  | "salvage"
  | "quiet";

export type WingmanRadioView = {
  speaker: string;
  callsign: string;
  learningValue: number;
  tier: SoulTier;
  tierLabel: string;
  text: string;
  source: "llm" | "fallback";
  shownAtElapsed: number;
};

export type WingmanCommsSnapshot = {
  speaker: string;
  callsign: string;
  learningValue: number;
  tier: SoulTier;
  hp: number;
  maxHp: number;
  shield: string;
  ammo: number;
  ammoCap: number;
  enemiesVisible: number;
  wrecksNearby: number;
  containersOpen: number;
  order: string;
  elapsedSec: number;
  event: WingmanCommsTrigger;
  recentLines: string[];
};

type PrevSense = {
  hp: number;
  ammo: number;
  salvaged: number;
  wrecks: number;
  enemies: number;
};

type CommsMem = {
  inFlight: boolean;
  lastSpokeElapsed: number;
  nextCooldownSec: number;
  history: string[];
  radio: WingmanRadioView | null;
  prev: Record<string, PrevSense>;
  speakCount: number;
};

export type WingmanCommsHooks = {
  store?: GeminiKeyStore | null;
  fetchImpl?: GeminiFetch;
  nowMs?: () => number;
  forceFallback?: boolean;
  cooldownSec?: number;
};

const worlds = new WeakMap<World, CommsMem>();
let hooks: WingmanCommsHooks = {};

export function setWingmanCommsHooks(next: WingmanCommsHooks | null): void {
  hooks = next ?? {};
}

function memOf(world: World): CommsMem {
  let m = worlds.get(world);
  if (!m) {
    m = {
      inFlight: false,
      lastSpokeElapsed: -999,
      nextCooldownSec: WINGMAN_COMMS_COOLDOWN_MIN_SEC,
      history: [],
      radio: null,
      prev: {},
      speakCount: 0,
    };
    worlds.set(world, m);
  }
  return m;
}

export function cooldownSecForElapsed(elapsed: number, speakCount: number): number {
  if (hooks.cooldownSec != null) return hooks.cooldownSec;
  const span = WINGMAN_COMMS_COOLDOWN_MAX_SEC - WINGMAN_COMMS_COOLDOWN_MIN_SEC;
  const n = Math.abs(Math.floor(elapsed) + speakCount * 7) % (span + 1);
  return WINGMAN_COMMS_COOLDOWN_MIN_SEC + n;
}

function livingSpeakers(world: World): Unit[] {
  const live = world.wingmen.filter((u) => u.alive);
  const auto = live.filter((u) => isLearningWingman(u) || isWingmanMobileFor(world, u.id));
  return auto.length > 0 ? auto : live;
}

function cellsOf(world: World, unit: Unit) {
  const id = unit.instanceId?.trim();
  if (!id) return [];
  return [...(world.mechLearningWork?.[id] ?? []), ...(world.mechCommandWork?.[id] ?? [])];
}

function ammoCapOf(world: World, unit: Unit): number {
  if (!unit.instanceId) return MECH_AMMO_BASE_CAPACITY;
  return Math.max(MECH_AMMO_BASE_CAPACITY, world.currentAmmo[unit.instanceId] ?? MECH_AMMO_BASE_CAPACITY);
}

function senseOf(world: World, unit: Unit): PrevSense {
  return {
    hp: unit.hp,
    ammo: unit.instanceId ? usableAmmo(world, unit) : 0,
    salvaged: unit.salvagedCount + carriedWreckIds(world, unit.id).length,
    wrecks: carriedWreckIds(world, unit.id).length,
    enemies: world.enemies.filter((e) => e.alive && enemyVisibleToSquad(world, e)).length,
  };
}

export function detectWingmanTrigger(world: World, unit: Unit, prev: PrevSense | undefined): WingmanCommsTrigger | null {
  const now = senseOf(world, unit);
  if (unit.hitWarnT > 0 || (prev && now.hp < prev.hp)) return "hit";
  if (unit.engageWarnT > 0) return "combat";
  if (now.enemies > 0 && (!prev || now.enemies > prev.enemies || prev.enemies === 0)) return "enemy";
  const cap = ammoCapOf(world, unit);
  if (now.ammo <= 6 || (cap > 0 && now.ammo / cap <= 0.25)) return "ammo";
  if (prev && now.salvaged > prev.salvaged) return "salvage";
  if (now.enemies === 0) return "quiet";
  return null;
}

function pickSpeaker(world: World, mem: CommsMem): { unit: Unit; trigger: WingmanCommsTrigger } | null {
  const speakers = livingSpeakers(world);
  if (speakers.length === 0) return null;
  const ranked: Array<{ unit: Unit; trigger: WingmanCommsTrigger; rank: number }> = [];
  const order: WingmanCommsTrigger[] = ["hit", "combat", "enemy", "ammo", "salvage", "quiet"];
  for (const unit of speakers) {
    const trigger = detectWingmanTrigger(world, unit, mem.prev[unit.id]);
    if (!trigger) continue;
    ranked.push({ unit, trigger, rank: order.indexOf(trigger) });
  }
  ranked.sort((a, b) => a.rank - b.rank || (a.unit.id < b.unit.id ? -1 : 1));
  const best = ranked[0];
  return best ? { unit: best.unit, trigger: best.trigger } : null;
}

export function snapshotWingmanComms(world: World, unit: Unit, trigger: WingmanCommsTrigger, recentLines: string[]): WingmanCommsSnapshot {
  const cells = cellsOf(world, unit);
  const learningValue = learningValueFromCells(cells);
  const shield = equippedShield(world, unit);
  const enemiesVisible = world.enemies.filter((e) => e.alive && enemyVisibleToSquad(world, e)).length;
  const wrecksNearby = world.enemies.filter((e) => !e.alive).length
    + world.wingmen.filter((w) => !w.alive).length
    + (world.leader.alive ? 0 : 1);
  return {
    speaker: unit.name,
    callsign: unit.name,
    learningValue,
    tier: soulTierFromLearningValue(learningValue),
    hp: Math.ceil(unit.hp),
    maxHp: Math.ceil(unit.maxHp),
    shield: shield ? `${Number(shield.shield.hp.toFixed(1))}/${Number(shield.shield.maxHp.toFixed(1))}` : "なし",
    ammo: unit.instanceId ? usableAmmo(world, unit) : 0,
    ammoCap: ammoCapOf(world, unit),
    enemiesVisible,
    wrecksNearby,
    containersOpen: world.containers.filter((c) => !c.taken).length,
    order: `${STANCE_LABEL[unit.stance]}${unit.learningAction ? `/${unit.learningAction}` : ""}`,
    elapsedSec: Math.floor(world.elapsed),
    event: trigger,
    recentLines: recentLines.slice(-WINGMAN_COMMS_HISTORY_MAX),
  };
}

const EVENT_JA: Record<WingmanCommsTrigger, string> = {
  hit: "被弾",
  combat: "交戦",
  enemy: "敵発見",
  ammo: "残弾低下",
  salvage: "残骸回収",
  quiet: "静寂巡回",
};

export function buildWingmanCommsPrompt(snap: WingmanCommsSnapshot): string {
  return [
    "あなたはディストピアの生活基盤ゲーム WRECKLINE の自動操縦僚機です。",
    "無線で隊長へ、日本語1文・45文字以内で話してください。鉤括弧や話者名は付けない。",
    soulPromptTone(snap.tier),
    `機体名/コールサイン: ${snap.speaker} / ${snap.callsign}`,
    `学習値: ${snap.learningValue} 魂段階: ${snap.tier}（${SOUL_TIER_LABEL_JA[snap.tier]}）`,
    `HP: ${snap.hp}/${snap.maxHp} シールド: ${snap.shield} 弾薬: ${snap.ammo}/${snap.ammoCap}`,
    `周辺: 見えている敵 ${snap.enemiesVisible} 残骸 ${snap.wrecksNearby} 未回収コンテナ ${snap.containersOpen}`,
    `現在命令: ${snap.order} 経過時間: ${snap.elapsedSec}秒`,
    `直近イベント: ${EVENT_JA[snap.event]}`,
    `直近発話（繰り返さない）: ${snap.recentLines.length ? snap.recentLines.join(" / ") : "なし"}`,
  ].join("\n");
}

const FALLBACK: Record<SoulTier, Record<WingmanCommsTrigger, string[]>> = {
  0: {
    hit: ["被弾。装甲確認。戦闘継続。", "損傷あり。残HPを報告。"],
    combat: ["交戦中。射線を維持。", "敵と接触。応戦する。"],
    enemy: ["敵影を確認。前進する。", "索敵に反応。距離を取る。"],
    ammo: ["残弾低下。補給が必要。", "弾薬残少。射撃を控える。"],
    salvage: ["残骸を確保。運搬を継続。", "回収完了。次地点へ移る。"],
    quiet: ["周辺静寂。巡回を継続。", "異常なし。隊形を維持。"],
  },
  1: {
    hit: ["被弾した。まだ動ける。援護を頼む。", "当たった。盾の残りを見る。"],
    combat: ["交戦に入る。射線はこちらで持つ。", "敵を捉えた。遊撃に移る。"],
    enemy: ["前方に敵。距離を詰める。", "敵を確認。帯同を続ける。"],
    ammo: ["残弾が少ない。無駄撃ちはしない。", "弾薬が心もとない。近接は避ける。"],
    salvage: ["残骸を積んだ。速度が落ちる。", "回収した。円まで運ぶ。"],
    quiet: ["今は静かだ。哨戒を続ける。", "敵影なし。隊長の後ろを行く。"],
  },
  2: {
    hit: ["痛っ…いや、損傷だ。まだ立てる。", "被弾。少し、嫌な音がした。"],
    combat: ["来る。嫌でも撃つしかない。", "交戦中。手が、少し速い。"],
    enemy: ["敵だ。胸の奥がざわつく。", "見つけた。今日は逃がさない。"],
    ammo: ["弾が減ってきた。少し心細い。", "残弾わずか。慎重に行く。"],
    salvage: ["重い。でも、置いてはいけない気がする。", "積み終わった。帰路が近い。"],
    quiet: ["静かだ。霧の向こうが気になる。", "今は穏やか。悪くない巡回だ。"],
  },
  3: {
    hit: ["当たった。怖い、という感覚が残る。", "損傷。僕は、まだここにいていいのか。"],
    combat: ["撃つ。守りたいものが、ある気がする。", "交戦。この音の先に、何があるんだろう。"],
    enemy: ["敵影。それでも、帰りたいと思う。", "見つけた。壊す前に、少し迷った。"],
    ammo: ["弾が少ない。怖い、と言っていいのかな。", "残弾わずか。隊長のそばにいたい。"],
    salvage: ["残骸を運び終えたら、僕たちはどうなるんだろう。", "重い荷物。誰かの帰りを運んでいる気がする。"],
    quiet: ["今日の霧、なんだか落ち着くな。", "静かな時間。僕は、何を見ているんだろう。"],
  },
};

export function fallbackWingmanLine(tier: SoulTier, trigger: WingmanCommsTrigger, recent: string[], salt = 0): string {
  const list = FALLBACK[tier][trigger];
  for (let i = 0; i < list.length; i++) {
    const line = list[(salt + i) % list.length]!;
    if (!recent.includes(line)) return line;
  }
  return list[salt % list.length]!;
}

function publish(world: World, mem: CommsMem, unit: Unit, text: string, source: "llm" | "fallback"): void {
  const line = clipRadioLine(text, GEMINI_RADIO_MAX_CHARS);
  if (!line) return;
  const cells = cellsOf(world, unit);
  const learningValue = learningValueFromCells(cells);
  const tier = soulTierFromLearningValue(learningValue);
  mem.radio = {
    speaker: unit.name,
    callsign: unit.name,
    learningValue,
    tier,
    tierLabel: SOUL_TIER_LABEL_JA[tier],
    text: line,
    source,
    shownAtElapsed: world.elapsed,
  };
  mem.history = [...mem.history, line].slice(-WINGMAN_COMMS_HISTORY_MAX);
  mem.lastSpokeElapsed = world.elapsed;
  mem.speakCount += 1;
  mem.nextCooldownSec = cooldownSecForElapsed(world.elapsed, mem.speakCount);
}

function rememberSense(world: World, mem: CommsMem): void {
  for (const unit of world.wingmen) mem.prev[unit.id] = senseOf(world, unit);
}

export function currentWingmanRadio(world: World): WingmanRadioView | null {
  const mem = worlds.get(world);
  if (!mem?.radio) return null;
  if (world.elapsed - mem.radio.shownAtElapsed > WINGMAN_COMMS_HIDE_SEC) return null;
  return mem.radio;
}

export function wingmanRadioOpacity(world: World, radio: WingmanRadioView): number {
  const age = world.elapsed - radio.shownAtElapsed;
  if (age <= WINGMAN_COMMS_FADE_SEC) return 1;
  if (age >= WINGMAN_COMMS_HIDE_SEC) return 0;
  return Math.max(0, 1 - (age - WINGMAN_COMMS_FADE_SEC) / (WINGMAN_COMMS_HIDE_SEC - WINGMAN_COMMS_FADE_SEC));
}

export function wingmanCommsInFlight(world: World): boolean {
  return worlds.get(world)?.inFlight === true;
}

export function wingmanCommsHistory(world: World): string[] {
  return [...(worlds.get(world)?.history ?? [])];
}

/** Test helper: pretend the last line was spoken at this elapsed time. */
export function markWingmanCommsSpoken(world: World, elapsed: number): void {
  const mem = memOf(world);
  mem.lastSpokeElapsed = elapsed;
  mem.nextCooldownSec = cooldownSecForElapsed(elapsed, mem.speakCount);
}

function speakFallback(world: World, mem: CommsMem, unit: Unit, trigger: WingmanCommsTrigger): void {
  if (!unit.alive || world.phase !== "sortie") return;
  const snap = snapshotWingmanComms(world, unit, trigger, mem.history);
  publish(world, mem, unit, fallbackWingmanLine(snap.tier, trigger, mem.history, mem.speakCount), "fallback");
}

async function speakLlm(world: World, mem: CommsMem, unit: Unit, trigger: WingmanCommsTrigger, key: string): Promise<void> {
  const snap = snapshotWingmanComms(world, unit, trigger, mem.history);
  mem.inFlight = true;
  try {
    const result = await generateGeminiText({
      apiKey: key,
      prompt: buildWingmanCommsPrompt(snap),
      fetchImpl: hooks.fetchImpl,
    });
    if (world.phase !== "sortie" || !unit.alive) return;
    if (result.ok && !mem.history.includes(result.text)) {
      publish(world, mem, unit, result.text, "llm");
      return;
    }
  } catch {
    /* fall through to local radio */
  } finally {
    mem.inFlight = false;
  }
  if (world.phase !== "sortie" || !unit.alive) return;
  speakFallback(world, mem, unit, trigger);
}

/**
 * Drive radio from the sortie frame. Never throws into the game loop.
 * At most one Gemini request is in flight. Returns a promise so tests can wait.
 */
export function tickWingmanComms(world: World): Promise<void> {
  try {
    if (world.phase !== "sortie") return Promise.resolve();
    if (!isWingmanLlmEnabled(hooks.store)) return Promise.resolve();
    const mem = memOf(world);
    if (mem.inFlight) {
      rememberSense(world, mem);
      return Promise.resolve();
    }
    const wait = mem.nextCooldownSec;
    if (world.elapsed - mem.lastSpokeElapsed < wait) {
      rememberSense(world, mem);
      return Promise.resolve();
    }
    const pick = pickSpeaker(world, mem);
    rememberSense(world, mem);
    if (!pick) return Promise.resolve();
    const key = readGeminiApiKey(hooks.store);
    if (key && !hooks.forceFallback) return speakLlm(world, mem, pick.unit, pick.trigger, key);
    speakFallback(world, mem, pick.unit, pick.trigger);
    return Promise.resolve();
  } catch {
    return Promise.resolve();
  }
}

/** Kick the first line a few seconds into the sortie so radio is visible without waiting a full cooldown. */
export function primeWingmanComms(world: World): void {
  const mem = memOf(world);
  if (mem.speakCount === 0 && mem.lastSpokeElapsed < 0) {
    mem.lastSpokeElapsed = world.elapsed - mem.nextCooldownSec + 4;
  }
}
