import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

beforeEach(() => {
  vi.resetModules();
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  });
  let revision = 0;
  invoke.mockReset().mockImplementation(async (_, { allowed }) => allowed ? ++revision : 0);
});
afterEach(() => { vi.unstubAllGlobals(); });

describe("cloud consent", () => {
  it("denies every channel on upgrade, even with a saved provider key", async () => {
    localStorage.setItem("provider.zhipu.apiKey", "test-only");
    localStorage.setItem("lyra.consent.v1.other", "true");
    const c = await import("./consent");
    await c.initConsent();
    const send = vi.fn();
    for (const scope of c.CLOUD_SCOPES) {
      expect(c.isAllowed(scope)).toBe(false);
      await expect(c.withConsent(scope, send)).rejects.toBeInstanceOf(c.ConsentError);
    }
    expect(send).not.toHaveBeenCalled();
    expect(invoke.mock.calls).toEqual([["tts_set_allowed", { allowed: false }]]);
  });

  it("persists only explicit choices and restores them independently on restart", async () => {
    const c = await import("./consent");
    await c.initConsent();
    const listener = vi.fn();
    const unsubscribe = c.subscribeConsent(listener);
    for (const scope of c.CLOUD_SCOPES) {
      await c.setAllowed(scope, true);
      expect(c.CLOUD_SCOPES.filter(c.isAllowed)).toEqual([scope]);
      await expect(c.withConsent(scope, async () => 42)).resolves.toBe(42);
      await c.setAllowed(scope, false);
    }
    unsubscribe();
    await c.setAllowed("caption", true);
    await c.setAllowed("voice", true);
    expect(listener).toHaveBeenCalledTimes(2 * c.CLOUD_SCOPES.length);
    vi.resetModules();
    const next = await import("./consent");
    await next.initConsent();
    expect(next.CLOUD_SCOPES.filter(next.isAllowed)).toEqual(["caption", "voice"]);
    await next.revokeAllConsent();
    vi.resetModules();
    const cleared = await import("./consent");
    await cleared.initConsent();
    expect(cleared.CLOUD_SCOPES.filter(cleared.isAllowed)).toEqual([]);
  });

  it("aborts only the revoked scope and ignores a late result across reauthorization", async () => {
    const c = await import("./consent");
    await c.setAllowed("dj", true);
    await c.setAllowed("show", true);
    const grant = c.consentSignal("dj");
    const other = c.consentSignal("show");
    let finish!: (value: string) => void;
    const save = vi.fn();
    const response = c.withConsent("dj", () => new Promise<string>(resolve => { finish = resolve; })).then(save);
    const check = expect(response).rejects.toBeInstanceOf(c.ConsentError);
    const stopping = c.setAllowed("dj", false);
    expect(grant.aborted).toBe(true);
    expect(other.aborted).toBe(false);
    await stopping;
    await c.setAllowed("dj", true);
    finish("stale");
    await check;
    expect(save).not.toHaveBeenCalled();
    expect(c.consentSignal("dj")).not.toBe(grant);
  });

  it("ignores a late native approval after the user has revoked speech", async () => {
    const c = await import("./consent");
    let approve!: (permit: number) => void;
    invoke.mockImplementationOnce(() => new Promise<number>(resolve => { approve = resolve; }));
    const enabling = c.setAllowed("voice", true);
    expect(c.isAllowed("voice")).toBe(false);
    await c.setAllowed("voice", false);
    approve(9);
    await enabling;
    expect(c.isAllowed("voice")).toBe(false);
    expect(() => c.currentVoicePermit()).toThrow(c.ConsentError);
    expect(localStorage.getItem("lyra.consent.v1.voice")).toBeNull();
  });

  it("keeps speech disabled if the native command fails", async () => {
    const c = await import("./consent");
    invoke.mockRejectedValueOnce(new Error("offline"));
    await expect(c.setAllowed("voice", true)).rejects.toThrow("offline");
    expect(c.isAllowed("voice")).toBe(false);
    expect(localStorage.getItem("lyra.consent.v1.voice")).toBeNull();
  });

  it("does not send speech queued before revoking and granting again", async () => {
    const c = await import("./consent");
    const { createSystemMouth } = await import("../air/mouth");
    const mouth = createSystemMouth();
    const lines = [{ voice: "test", text: "test" }];
    await expect(mouth.speak(lines)).rejects.toThrow();
    expect(invoke).not.toHaveBeenCalled();
    await c.setAllowed("voice", true);
    let finish!: () => void;
    invoke.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const prior = Promise.allSettled([mouth.speak(lines), mouth.speak(lines)]);
    await Promise.resolve();
    await c.setAllowed("voice", false);
    await c.setAllowed("voice", true);
    finish();
    expect((await prior).map(r => r.status)).toEqual(["rejected", "rejected"]);
    await mouth.speak(lines);
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "tts_speak")).toEqual([
      ["tts_speak", { lines, permit: 1 }],
      ["tts_speak", { lines, permit: 2 }],
    ]);
  });
});
