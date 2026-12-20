/**
 * Direct browser calls to Google Gemini (docs/WINGMAN_LLM_COMMS_V0.md §2.3).
 * The API key is sent only as the `x-goog-api-key` header, never as a query.
 */

export const GEMINI_MODEL = "gemini-2.5-flash";
export const GEMINI_MAX_OUTPUT_TOKENS = 96;
export const GEMINI_TIMEOUT_MS = 8000;
export const GEMINI_RADIO_MAX_CHARS = 45;

export type GeminiFetch = (input: string, init: RequestInit) => Promise<Response>;

export type GeminiCallOk = { ok: true; text: string };
export type GeminiCallErr = { ok: false; reason: "no_key" | "offline" | "timeout" | "http" | "empty" | "parse" | "busy" };
export type GeminiCallResult = GeminiCallOk | GeminiCallErr;

export function geminiGenerateContentUrl(model = GEMINI_MODEL): string {
  return `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
}

export function clipRadioLine(text: string, max = GEMINI_RADIO_MAX_CHARS): string {
  const cleaned = text.replace(/\s+/g, " ").replace(/^["「『]+|["」』]+$/g, "").trim();
  if (!cleaned) return "";
  const chars = Array.from(cleaned);
  if (chars.length <= max) return cleaned;
  return chars.slice(0, max).join("");
}

export function parseGeminiGenerateContent(raw: unknown): string | null {
  if (raw == null || typeof raw !== "object") return null;
  const candidates = (raw as { candidates?: unknown }).candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  const content = (candidates[0] as { content?: { parts?: unknown } } | undefined)?.content;
  const parts = content?.parts;
  if (!Array.isArray(parts)) return null;
  const texts: string[] = [];
  for (const part of parts) {
    if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
      texts.push((part as { text: string }).text);
    }
  }
  const joined = clipRadioLine(texts.join(""));
  return joined || null;
}

function isOffline(): boolean {
  try {
    return typeof navigator !== "undefined" && navigator.onLine === false;
  } catch {
    return false;
  }
}

export async function generateGeminiText(opts: {
  apiKey: string;
  prompt: string;
  fetchImpl?: GeminiFetch;
  timeoutMs?: number;
  maxOutputTokens?: number;
  model?: string;
}): Promise<GeminiCallResult> {
  const apiKey = opts.apiKey.trim();
  if (!apiKey) return { ok: false, reason: "no_key" };
  if (isOffline()) return { ok: false, reason: "offline" };
  const fetchImpl = opts.fetchImpl ?? (typeof fetch === "function" ? fetch.bind(globalThis) : null);
  if (!fetchImpl) return { ok: false, reason: "offline" };

  const timeoutMs = opts.timeoutMs ?? GEMINI_TIMEOUT_MS;
  const ctrl = typeof AbortController === "function" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const res = await fetchImpl(geminiGenerateContentUrl(opts.model), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: opts.prompt }] }],
        generationConfig: {
          maxOutputTokens: opts.maxOutputTokens ?? GEMINI_MAX_OUTPUT_TOKENS,
          temperature: 0.9,
          // gemini-2.5-flash counts thinking tokens against maxOutputTokens.
          // Radio lines are short, so thinking is turned off.
          thinkingConfig: { thinkingBudget: 0 },
        },
      }),
      signal: ctrl?.signal,
    });
    if (!res.ok) return { ok: false, reason: "http" };
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      return { ok: false, reason: "parse" };
    }
    const text = parseGeminiGenerateContent(json);
    if (!text) return { ok: false, reason: "empty" };
    return { ok: true, text };
  } catch (err) {
    const name = err && typeof err === "object" && "name" in err ? String((err as { name: unknown }).name) : "";
    if (name === "AbortError") return { ok: false, reason: "timeout" };
    return { ok: false, reason: "offline" };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function testGeminiConnection(opts: {
  apiKey: string;
  fetchImpl?: GeminiFetch;
  timeoutMs?: number;
}): Promise<GeminiCallResult> {
  return generateGeminiText({
    apiKey: opts.apiKey,
    prompt: "接続確認。日本語で「接続できました」とだけ返してください。",
    fetchImpl: opts.fetchImpl,
    timeoutMs: opts.timeoutMs,
    maxOutputTokens: 24,
  });
}
