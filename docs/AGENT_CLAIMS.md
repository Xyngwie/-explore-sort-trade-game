# エージェント作業宣言

このファイルは、複数のコーディングエージェントが並行して作業する際に、各エージェントの「誰が・何を・何の目的で」変更しているかをGitHub上に明示するための作業台帳です。

## 現在の宣言

- Who: Cursor Cloud Agent（Grok）/ 神宮の直接依頼
- What: 僚機のリアルタイム LLM 無線 V0（`docs/WINGMAN_LLM_COMMS_V0.md`）。ブランチ `cursor/wingman-llm-comms-9aa4`
- Why: 神宮「自動操縦僚機のリアルタイム LLM 発話システム（学習値による“魂の芽生え”表現付き）」（2026-12-20）
- Scope: Gemini キーの localStorage 隔離、設定 UI、探索中の僚機発話と魂ティア。HubSave・学習点数・戦闘数値は変えない
- Status: 実装・検証済み。PR 作成。マージしない

### Codex（ChatGPT）の一員・実行隊長
- **役割:** 実行隊長
- **担当:** 小〜中規模の実装、CI/ビルド障害の修正、既存タスクの分割、PR作成、Actions確認、マージ後Deploy確認。
- **目的（完了）:** Sort の `refine-legacy` 周辺が巨大化して並行開発の障害になっていたため、既存挙動を変えずに責務ごとの小さなモジュールへ分割する。
- **作業（完了）:** `refactor/sort-refine-board-v3` ブランチで公開ヘルパーを `refine-board.ts` / `refine-matching.ts` へ移行し、`refine-legacy.ts` への依存を減らした。
- **状態:** 完了 — PR #191 マージ済み（merge commit `4d7fcf867535a50b6877f22681b7f8f5e773549f`、2026-09-30 08:38 JST）。マージ後の `Deploy Modules Preview` は success。
- **触らない範囲:** `packages/shared/**` の契約変更、HUB実装、他エージェントが宣言済みの作業。
- **完了条件:** 分割後も既存テスト／selftest／Buildが通り、変更範囲をPRとして独立してレビュー・マージできる状態にする。

## 並行作業の原則
- 各エージェントは作業開始前に、このファイルまたはGitHub上のPR本文・Issueで自身の役割、目的、変更範囲を宣言する。
- 他エージェントの宣言済み範囲を勝手に奪わない。
- 競合しそうな変更は、既存PR・Issue・この台帳を確認してから着手する。
- CIが意図の混在を理由に停止した場合、コードを無理に通すのではなく、まず作業目的と変更範囲をGitHub上で明確化する。
