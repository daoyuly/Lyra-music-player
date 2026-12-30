import type {
  ModelProvider,
  ChatMessage,
  ChatOptions,
  ChatResponse,
} from "../types";
import type { Chunk, ChatStreamOptions } from "./chunk";
import { providerFetchErrorMessage } from "../lib/formatError";
import { lyraHttp, iterSseDataLines } from "../lib/lyraHttp";

// Default to a model included in the GLM Coding Plan (Lite) subscription.
const DEFAULT_MODEL = "glm-5.3-flash";
// Coding-plan endpoint: the GLM Coding Plan subscription quota only applies
// to /api/coding/paas/v4 — the standard /api/paas/v4 endpoint bills
// pay-as-you-go and fails with 1113 on subscription-only accounts.
// Hard-coded to match the CSP connect-src allowlist in tauri.conf.json
// (host-level: open.bigmodel.cn, so no CSP change needed).
const ENDPOINT = "https://open.bigmodel.cn/api/coding/paas/v4/chat/completions";

/**
 * ZhipuProvider — 智谱 GLM adapter, OpenAI-compat wire format.
 * Recommended per spec §3.5 as the emotion agent's primary model.
 */
export class ZhipuProvider implements ModelProvider {
  readonly id = "zhipu" as const;
  private apiKey: string;
  private defaultModel: string;

  constructor(opts: { apiKey: string; model?: string }) {
    if (!opts.apiKey) throw new Error("ZhipuProvider requires apiKey");
    this.apiKey = opts.apiKey;
    this.defaultModel = opts.model ?? DEFAULT_MODEL;
  }

  async chat(messages: ChatMessage[], opts?: ChatOptions): Promise<ChatResponse> {
    const body: Record<string, unknown> = {
      model: opts?.model ?? this.defaultModel,
      messages: messages.map((m) => ({ role: m.role, content: m.content })),
    };
    if (opts?.max_tokens != null) body.max_tokens = opts.max_tokens;
    if (opts?.temperature != null) body.temperature = opts.temperature;
    if (opts?.response_format) body.response_format = opts.response_format;
    // glm-5.3-flash always thinks — enable_thinking:false is rejected with
    // 1210. Map the boolean onto effort levels instead: false → "low"
    // (cheapest/fastest, the default), true → "high".
    body.thinking = {
      type: "enabled",
      effort: opts?.enable_thinking ? "high" : "low",
    };

    let result: { status: number; body: string };
    try {
      result = await lyraHttp(ENDPOINT, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        label: "zhipu",
      });
    } catch (err) {
      throw new Error(providerFetchErrorMessage("Zhipu", ENDPOINT, err));
    }

    if (result.status < 200 || result.status >= 300) {
      throw new Error(`Zhipu ${result.status}: ${result.body}`);
    }

    const data = JSON.parse(result.body);
    // Some gateways return an error envelope with HTTP 200. Do not
    // mistake it for a successful completion with an empty answer.
    if (data.error) throw new Error(`Zhipu ${data.error.code ?? "error"}: ${data.error.message ?? "request failed"}`);
    if (!data.choices?.[0]?.message) throw new Error("Zhipu: missing response message");
    const content: string = data.choices[0].message.content ?? "";
    const usage = data.usage
      ? {
          input_tokens: data.usage.prompt_tokens ?? 0,
          output_tokens: data.usage.completion_tokens ?? 0,
        }
      : undefined;

    return { content, model: opts?.model ?? this.defaultModel, usage, raw: data };
  }

  async *chatStream(
    messages: ChatMessage[],
    opts: ChatStreamOptions,
    signal?: AbortSignal,
  ): AsyncIterable<Chunk> {
    // v3.1 §Phase 1 子线 A: tools + enable_thinking conflict resolution.
    // If tools are requested, enable_thinking MUST be false.
    // Emit a warning chunk FIRST so the caller is not silently surprised.
    const hasTools = opts.tools != null && (opts.tools as unknown[]).length > 0;
    if (hasTools && opts.enable_thinking !== false) {
      yield {
        type: "warning",
        message:
          "Zhipu: thinking effort forced to 'low' because tools were requested",
      };
    }
    // Default to the cheapest effort (see chat()); tools also force it per
    // the conflict rule. enable_thinking:false → effort "low" (the model
    // always thinks; "low" is the minimum).
    const effectiveEnableThinking = hasTools
      ? false
      : (opts.enable_thinking ?? false);

    const body: Record<string, unknown> = {
      model: this.defaultModel,
      stream: true,
      messages: messages.map((m) => ({ role: m.role, content: m.content })),
    };
    if (opts.max_tokens != null) body.max_tokens = opts.max_tokens;
    if (opts.temperature != null) body.temperature = opts.temperature;
    if (opts.tools != null) body.tools = opts.tools;
    body.thinking = {
      type: "enabled",
      effort: effectiveEnableThinking ? "high" : "low",
    };

    let result: { status: number; body: string };
    try {
      result = await lyraHttp(ENDPOINT, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        signal,
        label: "zhipu",
      });
    } catch (err) {
      if (signal?.aborted) {
        yield { type: "stop", reason: "aborted" };
        return;
      }
      yield {
        type: "error",
        message: providerFetchErrorMessage("Zhipu", ENDPOINT, err),
      };
      yield { type: "stop", reason: "error" };
      return;
    }

    if (result.status < 200 || result.status >= 300) {
      yield { type: "error", message: `Zhipu ${result.status}: ${result.body}` };
      yield { type: "stop", reason: "error" };
      return;
    }

    // Accumulate tool_call args per OpenAI-compat index
    const argsAccum: Record<number, string> = {};

    for (const raw of iterSseDataLines(result.body)) {
      if (signal?.aborted) {
        yield { type: "stop", reason: "aborted" };
        return;
      }
      if (raw === "[DONE]") break;

      let event: Record<string, unknown>;
      try {
        event = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        continue;
      }

      const choices = event.choices as Array<Record<string, unknown>> | undefined;
      if (!choices?.length) continue;

      const choice = choices[0];
      const delta = choice.delta as Record<string, unknown> | undefined;
      const finishReason = choice.finish_reason as string | null | undefined;

      // Text delta
      if (delta?.content != null && delta.content !== "") {
        yield { type: "text", delta: String(delta.content) };
      }

      // Tool call deltas (OpenAI-compat)
      const toolCalls = delta?.tool_calls as Array<Record<string, unknown>> | undefined;
      if (toolCalls) {
        for (const tc of toolCalls) {
          const idx = (tc.index as number) ?? 0;
          argsAccum[idx] = argsAccum[idx] ?? "";
          const fn = tc.function as Record<string, unknown> | undefined;
          const id = tc.id != null ? String(tc.id) : String(idx);
          const name = fn?.name != null ? String(fn.name) : undefined;
          const argsDelta = fn?.arguments != null ? String(fn.arguments) : "";
          argsAccum[idx] += argsDelta;
          yield {
            type: "tool_call",
            id,
            ...(name != null ? { name } : {}),
            argsDelta,
            argsAccum: argsAccum[idx],
          };
        }
      }

      if (finishReason === "tool_calls") {
        yield { type: "stop", reason: "tool_use" };
        return;
      }
      if (finishReason === "stop") {
        yield { type: "stop", reason: "end" };
        return;
      }
    }

    yield { type: "stop", reason: "end" };
  }
}
