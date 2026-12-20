/** Device-local Gemini key, response parse, header auth. docs/WINGMAN_LLM_COMMS_V0.md */
import assert from "node:assert/strict";
import {
  GEMINI_API_KEY_STORAGE_KEY,
  GEMINI_KEY_NOTICE_JA,
  GEMINI_MAX_OUTPUT_TOKENS,
  WINGMAN_LLM_ENABLED_STORAGE_KEY,
  blobContainsGeminiSecret,
  clearGeminiApiKey,
  clipRadioLine,
  createHubSave,
  geminiGenerateContentUrl,
  geminiKeyPresent,
  generateGeminiText,
  isWingmanLlmEnabled,
  parseGeminiGenerateContent,
  readGeminiApiKey,
  serializeHubSave,
  setWingmanLlmEnabled,
  writeGeminiApiKey,
} from "./index";

class MemStore {
  private readonly map = new Map<string, string>();
  getItem(key: string): string | null { return this.map.has(key) ? this.map.get(key)! : null; }
  setItem(key: string, value: string): void { this.map.set(key, String(value)); }
  removeItem(key: string): void { this.map.delete(key); }
  keys(): string[] { return [...this.map.keys()]; }
  dump(): string { return JSON.stringify([...this.map.entries()]); }
}

assert.equal(
  GEMINI_KEY_NOTICE_JA,
  "APIキーはこの端末のブラウザ内（localStorage）にのみ保存され、Google Gemini API への直接通信にのみ使われます。リポジトリや外部サーバーへは保存・送信されません",
);

const store = new MemStore();
assert.equal(readGeminiApiKey(store), "");
assert.equal(geminiKeyPresent(store), false);
assert.equal(isWingmanLlmEnabled(store), true, "radio defaults on so fallback still plays");

const secret = "test-gemini-key-NOT-A-REAL-SECRET";
assert.equal(writeGeminiApiKey(`  ${secret}  `, store), true);
assert.equal(readGeminiApiKey(store), secret);
assert.deepEqual(store.keys(), [GEMINI_API_KEY_STORAGE_KEY]);
assert.equal(store.getItem(GEMINI_API_KEY_STORAGE_KEY), secret);

setWingmanLlmEnabled(false, store);
assert.equal(isWingmanLlmEnabled(store), false);
assert.equal(store.getItem(WINGMAN_LLM_ENABLED_STORAGE_KEY), "0");
setWingmanLlmEnabled(true, store);

const hubText = serializeHubSave(createHubSave({
  credits: 10,
  inventory: {},
  fleet: [],
  circuits: [],
} as never));
assert.equal(blobContainsGeminiSecret(hubText, secret), false, "HubSave must not carry the key");
assert.equal(hubText.includes(secret), false);
assert.equal(hubText.includes(GEMINI_API_KEY_STORAGE_KEY), false);

const url = geminiGenerateContentUrl();
assert.equal(url.includes("key="), false);
assert.equal(url.includes(secret), false);
assert.match(url, /gemini-2\.5-flash:generateContent$/);

assert.equal(parseGeminiGenerateContent({ candidates: [{ content: { parts: [{ text: "「残弾、十分。」" }] } }] }), "残弾、十分。");
assert.equal(parseGeminiGenerateContent({}), null);
assert.equal(parseGeminiGenerateContent({ candidates: [] }), null);
assert.equal(clipRadioLine("あ".repeat(50)).length, 45);
assert.equal(GEMINI_MAX_OUTPUT_TOKENS, 96);

{
  let seenUrl = "";
  let seenHeaders: Record<string, string> = {};
  const result = await generateGeminiText({
    apiKey: secret,
    prompt: "test",
    fetchImpl: async (input, init) => {
      seenUrl = String(input);
      seenHeaders = init.headers as Record<string, string>;
      assert.equal(String(init.body).includes(secret), false, "key stays out of the JSON body");
      const body = JSON.parse(String(init.body)) as { generationConfig?: { thinkingConfig?: { thinkingBudget?: number } } };
      assert.equal(body.generationConfig?.thinkingConfig?.thinkingBudget, 0, "thinking is off so the token cap covers the reply");
      return {
        ok: true,
        json: async () => ({ candidates: [{ content: { parts: [{ text: "接続できました" }] } }] }),
      } as Response;
    },
  });
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.text, "接続できました");
  assert.equal(seenUrl.includes(secret), false, "key is not a query param");
  assert.equal(seenUrl.includes("?"), false);
  assert.equal(seenHeaders["x-goog-api-key"], secret);
}

{
  const fail = await generateGeminiText({
    apiKey: secret,
    prompt: "test",
    fetchImpl: async () => ({ ok: false, json: async () => ({}) }) as Response,
  });
  assert.equal(fail.ok, false);
}

{
  const empty = await generateGeminiText({ apiKey: "", prompt: "x" });
  assert.equal(empty.ok, false);
  if (!empty.ok) assert.equal(empty.reason, "no_key");
}

clearGeminiApiKey(store);
assert.equal(geminiKeyPresent(store), false);
assert.equal(store.getItem(GEMINI_API_KEY_STORAGE_KEY), null);

console.log("gemini-comms selftest passed");
