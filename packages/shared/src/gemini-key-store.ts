/**
 * Device-local Gemini API key (docs/WINGMAN_LLM_COMMS_V0.md §2).
 * The key lives only under {@link GEMINI_API_KEY_STORAGE_KEY}. It is never
 * copied into HubSave, checkpoints, URLs, play logs, or export strings.
 */

export const GEMINI_API_KEY_STORAGE_KEY = "wreckline_gemini_api_key_v1";
export const WINGMAN_LLM_ENABLED_STORAGE_KEY = "wreckline_wingman_llm_enabled_v1";

export const GEMINI_KEY_NOTICE_JA =
  "APIキーはこの端末のブラウザ内（localStorage）にのみ保存され、Google Gemini API への直接通信にのみ使われます。リポジトリや外部サーバーへは保存・送信されません";

export type GeminiKeyStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function browserStore(): GeminiKeyStore | null {
  try {
    if (typeof globalThis === "undefined" || !("localStorage" in globalThis)) return null;
    return globalThis.localStorage;
  } catch {
    return null;
  }
}

function resolveStore(store?: GeminiKeyStore | null): GeminiKeyStore | null {
  if (store) return store;
  return browserStore();
}

export function normalizeGeminiApiKey(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.trim();
}

export function readGeminiApiKey(store?: GeminiKeyStore | null): string {
  const s = resolveStore(store);
  if (!s) return "";
  try {
    return normalizeGeminiApiKey(s.getItem(GEMINI_API_KEY_STORAGE_KEY));
  } catch {
    return "";
  }
}

export function geminiKeyPresent(store?: GeminiKeyStore | null): boolean {
  return readGeminiApiKey(store).length > 0;
}

export function writeGeminiApiKey(raw: string, store?: GeminiKeyStore | null): boolean {
  const key = normalizeGeminiApiKey(raw);
  const s = resolveStore(store);
  if (!s || !key) return false;
  try {
    s.setItem(GEMINI_API_KEY_STORAGE_KEY, key);
    return s.getItem(GEMINI_API_KEY_STORAGE_KEY) === key;
  } catch {
    return false;
  }
}

export function clearGeminiApiKey(store?: GeminiKeyStore | null): void {
  const s = resolveStore(store);
  if (!s) return;
  try {
    s.removeItem(GEMINI_API_KEY_STORAGE_KEY);
  } catch {
    /* private mode */
  }
}

/** Default ON so a missing key still yields local fallback radio. */
export function isWingmanLlmEnabled(store?: GeminiKeyStore | null): boolean {
  const s = resolveStore(store);
  if (!s) return true;
  try {
    return s.getItem(WINGMAN_LLM_ENABLED_STORAGE_KEY) !== "0";
  } catch {
    return true;
  }
}

export function setWingmanLlmEnabled(on: boolean, store?: GeminiKeyStore | null): void {
  const s = resolveStore(store);
  if (!s) return;
  try {
    s.setItem(WINGMAN_LLM_ENABLED_STORAGE_KEY, on ? "1" : "0");
  } catch {
    /* private mode */
  }
}

/** True when a serialized save / URL / log blob contains the live key or its storage id as a payload field. */
export function blobContainsGeminiSecret(blob: string, key: string): boolean {
  if (!blob) return false;
  if (blob.includes(GEMINI_API_KEY_STORAGE_KEY)) return true;
  const secret = normalizeGeminiApiKey(key);
  return secret.length >= 8 && blob.includes(secret);
}
