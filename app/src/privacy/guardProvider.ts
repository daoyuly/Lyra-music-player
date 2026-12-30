import type { ModelProvider } from "../types";
import { withConsent, type CloudScope } from "./consent";

// Grant by purpose, never by API key or by the provider shared between agents.
// Untagged / experimental callers stay offline in this build.
const purposes = new Map<string, CloudScope>([
  ["caption", "caption"], ["dj", "dj"], ["companion", "proactive"],
  ["emotion", "show"], ["show", "show"], ["boundary", "show"],
  ["reflect", "reflect"], ["weekly", "weekly"],
]);

export function guardProvider(inner: ModelProvider): ModelProvider {
  return {
    id: inner.id,
    async chat(messages, opts) {
      const scope = purposes.get(opts?.agent ?? "");
      if (!scope) throw new Error("此云端功能尚未开放");
      return withConsent(scope, () => inner.chat(messages, opts));
    },
  };
}
