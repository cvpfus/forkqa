// Minimal client for the xAI (Grok) OpenAI-compatible Chat Completions API.
import fs from "node:fs";

export const DEFAULT_FIX_MODEL = "grok-4.7";

export interface ChatMessage { role: "system" | "user" | "assistant"; content: string }
export type ChatFn = (messages: ChatMessage[]) => Promise<string>;

export function grokChat(apiKey: string, model: string, baseUrl = "https://api.x.ai/v1"): ChatFn {
  return async (messages) => {
    const body: Record<string, unknown> = { model, messages, response_format: { type: "json_object" }, reasoning_effort: "medium", temperature: 0.2 };
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await fetch(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(240_000),
      });
      const text = await res.text();
      if (res.ok) {
        const j = JSON.parse(text);
        const content = j.choices?.[0]?.message?.content;
        if (typeof content !== "string") throw new Error("xAI returned no message content");
        return content;
      }
      // Some models reject optional knobs; drop them once and retry.
      if (res.status === 400 && /reasoning|response_format|temperature/i.test(text) && (body.reasoning_effort || body.response_format)) {
        delete body.reasoning_effort; delete body.temperature;
        if (/response_format/i.test(text)) delete body.response_format;
        continue;
      }
      if (res.status === 429 || res.status >= 500) { await new Promise((r) => setTimeout(r, 2000 * (attempt + 1))); continue; }
      throw new Error(`xAI API error ${res.status}: ${text.slice(0, 300)}`);
    }
    throw new Error("xAI API kept failing after retries");
  };
}

/** Test hook: FORKQA_LLM_STUB=answers.json maps a finding kind to a canned JSON answer. */
export function stubChat(file: string): ChatFn {
  const answers = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  return async (messages) => {
    const m = messages.map((x) => x.content).join("\n").match(/^Detector: ([a-z-]+)/m);
    const a = m ? answers[m[1]] : undefined;
    return JSON.stringify(a ?? { explanation: "no stub", edits: [] });
  };
}

export interface FixAnswer { explanation: string; edits: { file: string; search: string; replace: string }[] }

export function parseFixAnswer(raw: string): FixAnswer {
  let s = raw.trim();
  const fence = s.match(/\x60\x60\x60(?:json)?\s*([\s\S]*?)\x60\x60\x60/);
  if (fence) s = fence[1];
  const start = s.indexOf("{"), end = s.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("model answer is not JSON");
  const j = JSON.parse(s.slice(start, end + 1));
  if (!Array.isArray(j.edits)) throw new Error("model answer has no edits array");
  const edits = j.edits.map((e: any, i: number) => {
    if (typeof e?.file !== "string" || typeof e?.search !== "string" || typeof e?.replace !== "string") throw new Error(`edit ${i} must have string file, search and replace`);
    return { file: e.file.replace(/^\.?\//, ""), search: e.search, replace: e.replace };
  });
  return { explanation: String(j.explanation ?? ""), edits };
}
