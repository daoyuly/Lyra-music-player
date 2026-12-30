import { consentSignal, withConsent } from "../privacy/consent";
// embeddingProvider — Sprint 10
// Cloud embedding via Zhipu embedding-3 or OpenAI text-embedding-3-small.
// BYOK — reads provider preference + API key from the keyring via secrets.
// Returns null when either the preference or corresponding key is missing;
// LibraryAgent uses that null → graceful degradation to kw+pad scoring.

import { SECRET_KEYS, getSecret } from "../settings/secrets";

export type EmbeddingProviderId = "zhipu" | "openai";

export interface EmbeddingProvider {
  readonly grant?: AbortSignal;
  readonly modelId: string;
  readonly dim: number;
  embed(text: string): Promise<Float32Array>;
}

export class ZhipuEmbeddingProvider implements EmbeddingProvider {
  readonly modelId = "zhipu:embedding-3";
  readonly dim = 1024;

  readonly grant = consentSignal("embedding");
  constructor(private apiKey: string) {}

  async embed(text: string): Promise<Float32Array> {
    this.grant.throwIfAborted();
    return withConsent("embedding", signal => this.request(text, signal));
  }

  private async request(text: string, signal: AbortSignal): Promise<Float32Array> {
    const res = await fetch(
      "https://open.bigmodel.cn/api/paas/v4/embeddings",
      {
        method: "POST", signal, redirect: "error",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: "embedding-3",
          input: text,
          dimensions: this.dim,
        }),
      },
    );
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`zhipu embedding failed: ${res.status} ${body}`);
    }
    const j = (await res.json()) as {
      data?: Array<{ embedding?: number[] }>;
    };
    const arr = j?.data?.[0]?.embedding;
    if (!Array.isArray(arr)) throw new Error("zhipu: missing embedding");
    return Float32Array.from(arr);
  }
}

export class OpenAIEmbeddingProvider implements EmbeddingProvider {
  readonly modelId = "openai:text-embedding-3-small";
  readonly dim = 1536;

  readonly grant = consentSignal("embedding");
  constructor(private apiKey: string) {}

  async embed(text: string): Promise<Float32Array> {
    this.grant.throwIfAborted();
    return withConsent("embedding", signal => this.request(text, signal));
  }

  private async request(text: string, signal: AbortSignal): Promise<Float32Array> {
    const res = await fetch("https://api.openai.com/v1/embeddings", {
      method: "POST", signal, redirect: "error",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: "text-embedding-3-small",
        input: text,
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`openai embedding failed: ${res.status} ${body}`);
    }
    const j = (await res.json()) as {
      data?: Array<{ embedding?: number[] }>;
    };
    const arr = j?.data?.[0]?.embedding;
    if (!Array.isArray(arr)) throw new Error("openai: missing embedding");
    return Float32Array.from(arr);
  }
}

/** Returns null when either the provider preference or the corresponding
 *  API key is missing. LibraryAgent silently degrades when this returns null. */
export async function createEmbeddingProvider(): Promise<EmbeddingProvider | null> {
  const grant = consentSignal("embedding");
  if (grant.aborted) return null;
  const which = (await getSecret(SECRET_KEYS.embeddingProvider)) as
    | EmbeddingProviderId
    | null;
  if (which === "zhipu") {
    const key = await getSecret(SECRET_KEYS.zhipuEmbeddingApiKey);
    if (!key || grant.aborted) return null;
    return new ZhipuEmbeddingProvider(key);
  }
  if (which === "openai") {
    const key = await getSecret(SECRET_KEYS.openaiApiKey);
    if (!key || grant.aborted) return null;
    return new OpenAIEmbeddingProvider(key);
  }
  return null;
}
