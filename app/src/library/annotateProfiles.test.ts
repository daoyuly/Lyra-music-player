import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  pending: vi.fn(),
  upsertFeatures: vi.fn(),
  updateProfiles: vi.fn(),
  listMissing: vi.fn(),
  getFeatures: vi.fn(),
  getTrack: vi.fn(),
  route: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("../db/repo/libraryFeaturesRepo", () => ({
  upsert: mocks.upsertFeatures,
  getByTrackId: mocks.getFeatures,
  listPendingAnalysis: mocks.pending,
}));
vi.mock("../db/repo/libraryRepo", () => ({ getTrack: mocks.getTrack }));
vi.mock("../db/repo/trackProfilesRepo", () => ({
  upsert: mocks.updateProfiles,
  listMissing: mocks.listMissing,
}));
vi.mock("../agents/route", () => ({ routeProvider: mocks.route }));

import { profilesRefill } from "./annotateProfiles";

describe("profilesRefill", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("backfills legacy tracks without an API, leaving a failed decode retryable", async () => {
    const broken = { id: "broken", path: "/bad.mp3" };
    const legacy = { id: "legacy", path: "/good.mp3" };
    mocks.pending.mockResolvedValueOnce([broken, legacy]).mockResolvedValueOnce([broken]);
    mocks.listMissing.mockResolvedValue([]);
    mocks.invoke.mockRejectedValueOnce(new Error("decode failed")).mockResolvedValueOnce({
      bpm: 120, energy: 0.3, valence: 0.04, duration_ms: 83000,
      analysis_version: 2, acoustics: { coverage: "full" },
    }).mockRejectedValueOnce(new Error("decode failed"));
    mocks.route.mockImplementation(() => { throw new Error("no API"); });

    expect(await profilesRefill()).toEqual({
      started: 0, succeeded: 0, failed: 0,
      audio: { started: 2, succeeded: 1, failed: 1 },
    });
    expect(mocks.upsertFeatures).toHaveBeenCalledOnce();
    expect(mocks.upsertFeatures).toHaveBeenCalledWith(expect.objectContaining({
      track_id: "legacy", analysis_version: 2,
    }));
    expect(mocks.updateProfiles).not.toHaveBeenCalled();
    await profilesRefill();
    expect(mocks.invoke.mock.calls.map(([, arg]) => arg.path)).toEqual([
      "/bad.mp3", "/good.mp3", "/bad.mp3",
    ]);
  });
});
