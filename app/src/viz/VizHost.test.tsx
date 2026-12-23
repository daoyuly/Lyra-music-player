import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { VizHost } from "./VizHost";
import { defaultSceneSpec } from "./sceneSpec";

vi.mock("../audio/player", () => ({
  readSpectrum: vi.fn(async () => ({ low: 0.2, mid: 0.2, high: 0.2, pulse: 0 })),
}));

describe("VizHost", () => {
  it("mounts a canvas from SceneSpec without polling spectrum IPC", async () => {
    const { readSpectrum } = await import("../audio/player");
    render(
      <VizHost
        spec={defaultSceneSpec("still-lake", { p: 0.1, a: -0.2, d: 0 }, "low")}
        status="ready"
        playing
      />,
    );
    const canvas = screen.getByTestId("lyra-viz-host");
    expect(canvas.tagName).toBe("CANVAS");
    expect(readSpectrum).not.toHaveBeenCalled();
  });

  it("renders nothing until a spec exists", () => {
    const { container } = render(<VizHost spec={null} status="idle" />);
    expect(container.querySelector("[data-testid='lyra-viz-host']")).toBeNull();
  });
});
