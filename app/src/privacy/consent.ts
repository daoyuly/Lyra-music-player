import { invoke } from "@tauri-apps/api/core";

// Persist only an explicit decision for this version of each disclosure.
// Having a provider key, including one migrated from Keychain, grants nothing.
export const CLOUD_SCOPES = [
  "caption", "dj", "embedding", "show", "reflect", "weekly",
  "voice", "proactive", "weather", "other",
] as const;

export type CloudScope = (typeof CLOUD_SCOPES)[number];

export class ConsentError extends Error {
  constructor(readonly scope: CloudScope) {
    super("此项云端服务尚未授权或已关闭。");
    this.name = "ConsentError";
  }
}

const key = (scope: CloudScope) => `lyra.consent.v1.${scope}`;
const grants = new Map<CloudScope, AbortController>();
const listeners = new Set<() => void>();
const blocked = new AbortController();
blocked.abort();
let initial: Promise<void> | undefined;
let voicePermit = 0;
let voiceRevision = 0;

export function isAllowed(scope: CloudScope): boolean {
  return grants.has(scope);
}

/** Capture at queue time. A new grant never un-aborts an older signal. */
export function consentSignal(scope: CloudScope): AbortSignal {
  return grants.get(scope)?.signal ?? blocked.signal;
}

export function subscribeConsent(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function publish(scope: CloudScope, enabled: boolean): void {
  const previous = grants.get(scope);
  if (enabled === Boolean(previous)) return;
  if (enabled) {
    grants.set(scope, new AbortController());
  } else {
    grants.delete(scope);
    previous?.abort();
  }
  for (const listener of listeners) listener();
}

export function currentVoicePermit(): number {
  if (!isAllowed("voice") || !voicePermit) throw new ConsentError("voice");
  return voicePermit;
}

// The native process can outlive a WebView. Reconcile even a denied grant
// on startup and invalidate the previous native permit on every transition.
async function syncVoice(enabled: boolean): Promise<void> {
  const mine = ++voiceRevision;
  voicePermit = 0;
  publish("voice", false);
  try {
    const permit = await invoke<number>("tts_set_allowed", { allowed: enabled });
    if (mine !== voiceRevision || !enabled) return;
    if (!Number.isSafeInteger(permit) || permit <= 0) throw new ConsentError("voice");
    voicePermit = permit;
    publish("voice", true);
  } catch (error) {
    if (mine !== voiceRevision) return;
    throw error;
  }
}

export function initConsent(): Promise<void> {
  if (!initial) {
    initial = (async () => {
      let voice = false;
      for (const scope of CLOUD_SCOPES) {
        let enabled = false;
        try { enabled = localStorage.getItem(key(scope)) === "1"; } catch { /* fail closed */ }
        if (scope === "voice") voice = enabled;
        else publish(scope, enabled);
      }
      await syncVoice(voice).catch(() => { /* remain disabled without native confirmation */ });
    })();
  }
  return initial;
}

export async function setAllowed(scope: CloudScope, enabled: boolean): Promise<void> {
  if (!enabled) {
    // No wait for I/O before blocking calls, pending retries and late results.
    publish(scope, false);
    const stopped = scope === "voice" ? syncVoice(false) : undefined;
    try { localStorage.removeItem(key(scope)); } finally { await stopped; }
    return;
  }
  if (isAllowed(scope)) return;
  localStorage.setItem(key(scope), "1");
  if (scope !== "voice") {
    publish(scope, true);
    return;
  }
  try {
    await syncVoice(true);
  } catch (error) {
    if (!isAllowed("voice")) localStorage.removeItem(key(scope));
    throw error;
  }
}

export async function revokeAllConsent(): Promise<void> {
  await Promise.all(CLOUD_SCOPES.map(scope => setAllowed(scope, false)));
}

/** Abort cooperative transports and reject non-abortable native responses too. */
export async function withConsent<T>(
  scope: CloudScope,
  task: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const signal = consentSignal(scope);
  if (signal.aborted) throw new ConsentError(scope);
  let cancel!: () => void;
  const revoked = new Promise<never>((_, reject) => {
    cancel = () => reject(new ConsentError(scope));
    signal.addEventListener("abort", cancel, { once: true });
  });
  try {
    const result = await Promise.race([task(signal), revoked]);
    if (signal.aborted) throw new ConsentError(scope);
    return result;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
