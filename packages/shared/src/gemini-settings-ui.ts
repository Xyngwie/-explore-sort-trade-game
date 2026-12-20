/**
 * Shared settings card + HTML overlay for the device-local Gemini key.
 * docs/WINGMAN_LLM_COMMS_V0.md §2.2. The password field is real HTML so
 * phones can type and paste; canvas only draws the opener card.
 */
import { CANVAS_THEME, type CanvasUI, type Flow } from "./canvas-ui";
import {
  GEMINI_KEY_NOTICE_JA,
  clearGeminiApiKey,
  geminiKeyPresent,
  isWingmanLlmEnabled,
  readGeminiApiKey,
  setWingmanLlmEnabled,
  writeGeminiApiKey,
  type GeminiKeyStore,
} from "./gemini-key-store";
import { testGeminiConnection } from "./gemini-client";

export const GEMINI_SETTINGS_OPEN_LABEL_JA = "僚機無線の設定";
export const GEMINI_SETTINGS_TITLE_JA = "僚機無線";

const OVERLAY_ID = "wl-gemini-settings";
const STYLE_ID = "wl-gemini-settings-style";

type OverlayState = {
  notice: string;
  busy: boolean;
};

let overlayState: OverlayState = { notice: "", busy: false };
let onChange: (() => void) | null = null;

function storeOf(): GeminiKeyStore | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function ensureStyle(doc: Document): void {
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement("style");
  style.id = STYLE_ID;
  style.textContent = `
#${OVERLAY_ID}{position:fixed;inset:0;z-index:80;display:flex;align-items:flex-end;justify-content:center;background:rgba(1,4,9,.62);padding:12px;box-sizing:border-box}
#${OVERLAY_ID}[hidden]{display:none!important}
#${OVERLAY_ID} .wl-gem-panel{width:min(480px,100%);max-height:min(92dvh,720px);overflow:auto;background:#161b22;color:#c9d1d9;border:1px solid #30363d;border-radius:12px;padding:14px 14px 16px;box-sizing:border-box;font:14px/1.45 system-ui,-apple-system,"Hiragino Sans","Noto Sans JP",sans-serif}
#${OVERLAY_ID} h2{margin:0 0 8px;font-size:17px}
#${OVERLAY_ID} .wl-gem-note{margin:0 0 10px;color:#8b949e;font-size:12px}
#${OVERLAY_ID} label{display:block;margin:8px 0 4px;font-size:13px}
#${OVERLAY_ID} input[type=password]{width:100%;box-sizing:border-box;min-height:44px;padding:8px 12px;border-radius:8px;border:1px solid #484f58;background:#0d1117;color:#c9d1d9;font-size:16px}
#${OVERLAY_ID} .wl-gem-row{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}
#${OVERLAY_ID} button{min-height:44px;min-width:44px;padding:8px 12px;border-radius:8px;border:1px solid #30363d;background:#21262d;color:#c9d1d9;font-size:14px;font-weight:600}
#${OVERLAY_ID} button.primary{background:#1f6feb;border-color:#1f6feb;color:#fff}
#${OVERLAY_ID} .wl-gem-status{margin:10px 0 0;font-size:12px;color:#8b949e;min-height:1.4em}
#${OVERLAY_ID} .wl-gem-toggle{display:flex;align-items:center;gap:8px;margin-top:12px;min-height:44px}
#${OVERLAY_ID} .wl-gem-toggle input{width:22px;height:22px}
@media (min-width:720px){#${OVERLAY_ID}{align-items:center}}
`;
  doc.head.appendChild(style);
}

function panelHtml(): string {
  const present = geminiKeyPresent(storeOf());
  const enabled = isWingmanLlmEnabled(storeOf());
  return `
    <div class="wl-gem-panel" role="dialog" aria-modal="true" aria-labelledby="wl-gem-title">
      <h2 id="wl-gem-title">${GEMINI_SETTINGS_TITLE_JA}</h2>
      <p class="wl-gem-note">${GEMINI_KEY_NOTICE_JA}</p>
      <label for="wl-gem-key">Gemini APIキー</label>
      <input id="wl-gem-key" type="password" autocomplete="off" spellcheck="false" placeholder="${present ? "保存済み（変更するときだけ入力）" : "APIキーを入力"}" />
      <div class="wl-gem-row">
        <button type="button" class="primary" id="wl-gem-save">保存</button>
        <button type="button" id="wl-gem-clear">削除</button>
        <button type="button" id="wl-gem-test">接続テスト</button>
        <button type="button" id="wl-gem-close">閉じる</button>
      </div>
      <label class="wl-gem-toggle"><input id="wl-gem-enabled" type="checkbox" ${enabled ? "checked" : ""} />僚機LLM発話をオンにする</label>
      <p class="wl-gem-status" id="wl-gem-status">${present ? "この端末にキーが保存されています。" : "キー未設定です。発話は端末内の短い無線になります。"}</p>
    </div>`;
}

function setStatus(doc: Document, text: string): void {
  overlayState.notice = text;
  const el = doc.getElementById("wl-gem-status");
  if (el) el.textContent = text;
}

function bindOverlay(doc: Document, root: HTMLElement): void {
  root.querySelector("#wl-gem-close")?.addEventListener("click", () => closeGeminiSettingsUi(doc));
  root.addEventListener("click", (e) => {
    if (e.target === root) closeGeminiSettingsUi(doc);
  });
  root.addEventListener("keydown", (e) => { e.stopPropagation(); });
  root.addEventListener("keyup", (e) => { e.stopPropagation(); });
  root.querySelector("#wl-gem-save")?.addEventListener("click", () => {
    const input = root.querySelector("#wl-gem-key") as HTMLInputElement | null;
    const value = input?.value ?? "";
    if (!value.trim()) {
      setStatus(doc, geminiKeyPresent(storeOf()) ? "変更しない場合は閉じるを押してください。" : "APIキーを入力してください。");
      return;
    }
    const ok = writeGeminiApiKey(value, storeOf());
    if (input) input.value = "";
    setStatus(doc, ok ? "この端末に保存しました。" : "保存できませんでした。");
    onChange?.();
  });
  root.querySelector("#wl-gem-clear")?.addEventListener("click", () => {
    clearGeminiApiKey(storeOf());
    const input = root.querySelector("#wl-gem-key") as HTMLInputElement | null;
    if (input) {
      input.value = "";
      input.placeholder = "APIキーを入力";
    }
    setStatus(doc, "キーを削除しました。発話は端末内の短い無線になります。");
    onChange?.();
  });
  root.querySelector("#wl-gem-enabled")?.addEventListener("change", (e) => {
    const on = (e.target as HTMLInputElement).checked;
    setWingmanLlmEnabled(on, storeOf());
    setStatus(doc, on ? "僚機の無線をオンにしました。" : "僚機の無線をオフにしました。");
    onChange?.();
  });
  root.querySelector("#wl-gem-test")?.addEventListener("click", () => {
    if (overlayState.busy) return;
    const typed = ((root.querySelector("#wl-gem-key") as HTMLInputElement | null)?.value ?? "").trim();
    const key = typed || readGeminiApiKey(storeOf());
    if (!key) {
      setStatus(doc, "接続テストの前にAPIキーを保存するか入力してください。");
      return;
    }
    overlayState.busy = true;
    setStatus(doc, "接続を確認しています…");
    void testGeminiConnection({ apiKey: key }).then((r) => {
      overlayState.busy = false;
      setStatus(doc, r.ok ? "接続できました。" : "接続できませんでした。キー未設定と同じく、端末内の無線で遊べます。");
    });
  });
}

export function mountGeminiSettingsUi(doc: Document = document, redraw?: () => void): void {
  if (redraw) onChange = redraw;
  ensureStyle(doc);
  if (doc.getElementById(OVERLAY_ID)) return;
  const root = doc.createElement("div");
  root.id = OVERLAY_ID;
  root.hidden = true;
  doc.body.appendChild(root);
}

export function openGeminiSettingsUi(doc: Document = document): void {
  mountGeminiSettingsUi(doc);
  const root = doc.getElementById(OVERLAY_ID);
  if (!root) return;
  overlayState = { notice: "", busy: false };
  root.innerHTML = panelHtml();
  bindOverlay(doc, root);
  root.hidden = false;
  const input = root.querySelector("#wl-gem-key") as HTMLInputElement | null;
  input?.focus();
}

export function closeGeminiSettingsUi(doc: Document = document): void {
  const root = doc.getElementById(OVERLAY_ID);
  if (!root) return;
  root.hidden = true;
  root.innerHTML = "";
}

export function geminiSettingsStatusJa(store?: GeminiKeyStore | null): string {
  const on = isWingmanLlmEnabled(store);
  if (!on) return "僚機の無線はオフです。";
  return geminiKeyPresent(store) ? "キー保存済み。出撃中に僚機が無線します。" : "キー未設定。出撃中は端末内の短い無線になります。";
}

export function drawGeminiSettingsCard(
  ui: CanvasUI,
  f: Flow,
  opts: { idPrefix: string; onChange: () => void },
): void {
  if (typeof document !== "undefined") mountGeminiSettingsUi(document, opts.onChange);
  f.card(`${opts.idPrefix}:gemini`, (c) => {
    c.heading(GEMINI_SETTINGS_TITLE_JA, { size: 14 });
    c.text(GEMINI_KEY_NOTICE_JA, { size: 12, color: CANVAS_THEME.muted }).gap(6);
    c.text(geminiSettingsStatusJa(), { size: 12, color: CANVAS_THEME.muted }).gap(6);
    c.buttons([{
      id: `${opts.idPrefix}:gemini-open`,
      label: GEMINI_SETTINGS_OPEN_LABEL_JA,
      w: c.w,
      onActivate: () => {
        if (typeof document !== "undefined") openGeminiSettingsUi(document);
        opts.onChange();
      },
    }], { fill: true, h: 48 });
  });
}
