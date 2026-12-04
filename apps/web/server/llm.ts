/**
 * Shared OpenAI-compatible chat client (Groq by default) — plain fetch, no SDK.
 *
 *   LLM_BASE_URL      default https://api.groq.com/openai/v1
 *   LLM_API_KEY       unset -> llmConfigured() is false and every caller uses
 *                     its offline (regex / keyword / templated) path instead
 *   LLM_MODEL         default openai/gpt-oss-120b            (text + tool calls)
 *   LLM_VISION_MODEL  default meta-llama/llama-4-scout-17b-16e-instruct (images)
 *
 * Env is read on every call (not at import) so tests can toggle it.
 */

export type ChatContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string | ChatContentPart[];
}

export interface ToolDef {
  type: "function";
  function: { name: string; description?: string; parameters: Record<string, unknown> };
}

export interface ChatOptions {
  messages: ChatMessage[];
  model?: string;
  tools?: ToolDef[];
  toolChoice?: "auto" | "required" | { type: "function"; function: { name: string } };
  temperature?: number;
  maxTokens?: number;
  /** Abort the HTTP call after this long — keeps serverless requests bounded. */
  timeoutMs?: number;
  responseFormat?: { type: "json_object" };
}

export interface ChatResult {
  content: string | null;
  toolCalls: { name: string; arguments: string }[];
}

export class LlmError extends Error {}

const env = (k: string, d = "") => (process.env[k] ?? "").trim() || d;

export const llmConfig = () => ({
  baseUrl: env("LLM_BASE_URL", "https://api.groq.com/openai/v1").replace(/\/+$/, ""),
  apiKey: env("LLM_API_KEY"),
  model: env("LLM_MODEL", "openai/gpt-oss-120b"),
  visionModel: env("LLM_VISION_MODEL", "meta-llama/llama-4-scout-17b-16e-instruct"),
});

/** True when an API key is set — the Python services' `not OFFLINE`. */
export const llmConfigured = (): boolean => Boolean(llmConfig().apiKey);

export async function chat(opts: ChatOptions): Promise<ChatResult> {
  const cfg = llmConfig();
  if (!cfg.apiKey) throw new LlmError("LLM_API_KEY is not set");
  const body: Record<string, unknown> = {
    model: opts.model ?? cfg.model,
    messages: opts.messages,
    temperature: opts.temperature ?? 0,
  };
  if (opts.tools) body.tools = opts.tools;
  if (opts.toolChoice) body.tool_choice = opts.toolChoice;
  if (opts.maxTokens) body.max_tokens = opts.maxTokens;
  if (opts.responseFormat) body.response_format = opts.responseFormat;

  let resp: Response;
  try {
    resp = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 25_000),
    });
  } catch (e) {
    throw new LlmError(`LLM request failed: ${(e as Error).message}`);
  }
  if (!resp.ok) {
    const detail = (await resp.text().catch(() => "")).slice(0, 300);
    throw new LlmError(`LLM returned ${resp.status}: ${detail}`);
  }
  const j: any = await resp.json();
  const msg = j?.choices?.[0]?.message ?? {};
  return {
    content: typeof msg.content === "string" ? msg.content : null,
    toolCalls: (msg.tool_calls ?? []).map((c: any) => ({
      name: c?.function?.name ?? "",
      arguments: typeof c?.function?.arguments === "string" ? c.function.arguments : JSON.stringify(c?.function?.arguments ?? {}),
    })),
  };
}

/** Plain text reply, trimmed. */
export async function chatText(opts: ChatOptions): Promise<string> {
  return ((await chat(opts)).content ?? "").trim();
}

/** First tool call's parsed arguments, or null when the model didn't call one. */
export async function chatTool(opts: ChatOptions): Promise<Record<string, any> | null> {
  const r = await chat(opts);
  const call = r.toolCalls[0];
  if (!call) return null;
  try {
    const parsed = JSON.parse(call.arguments || "{}");
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    throw new LlmError("LLM tool call returned invalid JSON");
  }
}
