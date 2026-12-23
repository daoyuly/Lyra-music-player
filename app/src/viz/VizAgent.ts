import type { ModelProvider, ChatMessage, ProviderId } from "../types";
import { registry as defaultRegistry } from "../providers/registry";
import { buildVisualUserPrompt, VIZ_SYSTEM_PROMPT, type VisualBrief } from "./prompt";
import { buildSceneHtml } from "./sceneHtml";
import { parseSceneSpec, type SceneSpec } from "./sceneSpec";

const PROVIDER_PREFERENCE: ProviderId[] = [
  "zhipu",
  "deepseek",
  "anthropic",
  "openai",
  "doubao",
  "local-ollama",
];

export class VizAgentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VizAgentError";
  }
}

export function resolveVizProvider(
  explicit?: ModelProvider | null,
  r = defaultRegistry,
): ModelProvider | null {
  if (explicit) return explicit;
  for (const id of PROVIDER_PREFERENCE) {
    if (r.has(id)) return r.get(id);
  }
  return null;
}

export class VizAgent {
  private provider: ModelProvider | null;

  constructor(opts: { provider?: ModelProvider | null } = {}) {
    this.provider = resolveVizProvider(opts.provider);
  }

  /** Ask the model for a SceneSpec retint (no HTML / geometry). */
  async generateSpec(brief: VisualBrief): Promise<SceneSpec> {
    if (!this.provider) {
      throw new VizAgentError("no provider registered for viz");
    }
    const messages: ChatMessage[] = [
      { role: "system", content: VIZ_SYSTEM_PROMPT },
      { role: "user", content: buildVisualUserPrompt(brief) },
    ];
    const res = await this.provider.chat(messages, {
      max_tokens: 2500,
      temperature: 0.55,
      enable_thinking: false,
      agent: "viz",
    });
    const energy = brief.energy ?? "mid";
    const spec = parseSceneSpec(res.content, brief.theme, brief.pad, energy);
    if (!spec) {
      throw new VizAgentError("invalid scene spec from model");
    }
    return spec;
  }

  /**
   * @deprecated Prefer generateSpec + persistent VizHost.
   * Still returns baked HTML for older callers / tests.
   */
  async generate(brief: VisualBrief): Promise<string> {
    const spec = await this.generateSpec(brief);
    return buildSceneHtml(spec);
  }
}
