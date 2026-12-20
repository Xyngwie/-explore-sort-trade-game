/**
 * Learning value → soul tier for wingman radio (docs/WINGMAN_LLM_COMMS_V0.md §3).
 * learning.ts has no single score field; V0 sums cell `tries`.
 */
import type { MechCommandCell, MechLearningCell } from "@estg/shared";

export type SoulTier = 0 | 1 | 2 | 3;

/** Inclusive lower bounds for tiers 1 / 2 / 3. Provisional. */
export const SOUL_TIER_BOUNDS = { tier1: 24, tier2: 80, tier3: 200 } as const;

export const SOUL_TIER_LABEL_JA: Record<SoulTier, string> = {
  0: "魂0 機械",
  1: "魂1 熟練",
  2: "魂2 萌芽",
  3: "魂3 魂",
};

function triesOf(cell: { tries?: number }): number {
  const n = cell.tries;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

export function learningValueFromCells(
  cells: ReadonlyArray<MechLearningCell | MechCommandCell> | null | undefined,
): number {
  if (!cells || cells.length === 0) return 0;
  let sum = 0;
  for (const cell of cells) sum += triesOf(cell);
  return sum;
}

export function soulTierFromLearningValue(value: number): SoulTier {
  const n = Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
  if (n >= SOUL_TIER_BOUNDS.tier3) return 3;
  if (n >= SOUL_TIER_BOUNDS.tier2) return 2;
  if (n >= SOUL_TIER_BOUNDS.tier1) return 1;
  return 0;
}

export function soulPromptTone(tier: SoulTier): string {
  if (tier <= 0) {
    return "口調は機械的な現状報告だけ。感情・疑問・愛着は出さない。戦況、残弾、前進だけを短く言う。";
  }
  if (tier === 1) {
    return "口調は熟練した自動操縦。短い判断はしてよいが、自分の気持ちはまだ語らない。";
  }
  if (tier === 2) {
    return "口調は自我の萌芽。報告を主にし、ときどき気分の一言を混ぜてよい。大げさな感情は禁止。";
  }
  return "口調は魂のようなものの発現。報告を残しつつ、気分・僚機や隊長への静かな愛着・世界や自己への素朴な疑問を自然に混ぜてよい。説教や長い独白は禁止。";
}
