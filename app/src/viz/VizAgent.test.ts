import { describe, expect, it, vi } from "vitest";
import type { ChatMessage, ChatResponse, ModelProvider } from "../types";
import { VizAgent, VizAgentError } from "./VizAgent";

function goodSpec(): string {
  return JSON.stringify({
    theme: "still-lake",
    palette: {
      skyTop: "#1a3040",
      skyMid: "#3a6070",
      skyBot: "#6a9aaa",
      fog: "#3a6070",
      land: "#1a2830",
      water: "#2a5060",
      accent: "#b4dce6",
      light: "#e0f0f8",
    },
    fogNear: 16,
    fogFar: 80,
    camera: { fov: 48, height: 3.2, distance: 26, lookAtY: 0.4, orbitSpeed: 0.012 },
    terrain: { layers: 2, amplitude: 2.4, roughness: 0.5 },
    water: { enabled: true, opacity: 0.85, wave: 0.035 },
    props: { moon: false, tree: true, lantern: false, rain: false, clouds: false },
    tempo: 0.15,
    audioGain: 0.24,
  });
}

function providerWith(content: string): ModelProvider {
  return {
    id: "zhipu",
    chat: vi.fn(async (_msgs: ChatMessage[]) => ({ content } as ChatResponse)),
  };
}

describe("VizAgent", () => {
  it("returns a SceneSpec from the provider", async () => {
    const provider = providerWith(goodSpec());
    const agent = new VizAgent({ provider });
    const spec = await agent.generateSpec({
      title: "Test",
      artist: "A",
      pad: { p: 0.1, a: -0.2, d: 0 },
      theme: "still-lake",
    });
    expect(spec.theme).toBe("still-lake");
    expect(spec.palette.skyBot).toBe("#6a9aaa");
    expect(provider.chat).toHaveBeenCalledOnce();
  });

  it("generate() still bakes HTML for legacy callers", async () => {
    const provider = providerWith(goodSpec());
    const agent = new VizAgent({ provider });
    const html = await agent.generate({
      title: "Test",
      artist: "A",
      pad: { p: 0.1, a: -0.2, d: 0 },
      theme: "still-lake",
    });
    expect(html).toContain("__lyraViz");
    expect(html).toContain("three@0.160.0");
  });

  it("throws when the model returns non-JSON / invalid spec", async () => {
    const provider = providerWith("sorry, here is some prose without json");
    const agent = new VizAgent({ provider });
    await expect(
      agent.generateSpec({
        title: "Test",
        artist: "A",
        pad: { p: 0, a: 0, d: 0 },
        theme: "ink-cloud",
      }),
    ).rejects.toBeInstanceOf(VizAgentError);
  });

  it("throws when no provider is available", async () => {
    const agent = new VizAgent({ provider: null });
    await expect(
      agent.generateSpec({
        title: "Test",
        artist: "A",
        pad: { p: 0, a: 0, d: 0 },
        theme: "empty-court",
      }),
    ).rejects.toThrow(/no provider/i);
  });
});
