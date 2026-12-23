import { useEffect, useState } from "react";
import type { PAD } from "../types";
import type { VizStatus } from "../home/a2ui/protocol";
import * as trackProfilesRepo from "../db/repo/trackProfilesRepo";
import { getCachedViz, setCachedViz, vizCacheKey } from "./cache";
import { defaultSceneSpec, parseSceneSpec, type SceneSpec } from "./sceneSpec";
import { pickThemeSlot, type ThemeSlot } from "./themeSlot";
import { VizAgent } from "./VizAgent";

export type SongVizState = {
  /** @deprecated Unused — runtime is local Canvas driven by `spec`. */
  html: string;
  spec: SceneSpec | null;
  status: VizStatus;
  theme: ThemeSlot;
};

const IDLE: SongVizState = {
  html: "",
  spec: null,
  status: "idle",
  theme: "distant-mountain",
};

/** Only one remote retint in flight across the app — prevents LLM pile-ups. */
let remoteInFlight: Promise<void> | null = null;

export type UseSongVizInput = {
  songId: string | null;
  title: string;
  artist: string;
  pad: PAD;
  emotionLabels?: string[];
  agent?: VizAgent;
  /**
   * Remote SceneSpec retint. Default false: local theme defaults only.
   * Remote calls were piling up (one hung ~200s) and destabilizing the app.
   */
  remote?: boolean;
};

/**
 * Local SceneSpec immediately (status=ready). Optional single-flight remote retint.
 */
export function useSongViz(input: UseSongVizInput): SongVizState {
  const {
    songId,
    title,
    artist,
    pad,
    emotionLabels,
    agent,
    remote = false,
  } = input;
  const [state, setState] = useState<SongVizState>(IDLE);

  useEffect(() => {
    if (!songId) {
      // Keep the last spec so thinking / song-change does not unmount canvas.
      return;
    }

    let cancelled = false;
    const energy0 = "mid" as const;
    const theme0 = pickThemeSlot({ pad, energy: energy0 });
    const local0 = defaultSceneSpec(theme0, pad, energy0);
    const cached0 = getCachedViz(vizCacheKey(songId, theme0));
    const cachedSpec0 = cached0 ? parseSceneSpec(cached0, theme0, pad, energy0) : null;
    // Paint immediately — do not wait on SQLite (that left the canvas unmounted).
    setState({ html: "", spec: cachedSpec0 ?? local0, status: "ready", theme: theme0 });

    const run = async () => {
      let profile = null as Awaited<ReturnType<typeof trackProfilesRepo.getByTrackId>>;
      try {
        profile = await trackProfilesRepo.getByTrackId(songId);
      } catch {
        profile = null;
      }

      const energy = profile?.energy_check ?? "mid";
      const theme = pickThemeSlot({
        pad,
        energy,
        moods: profile?.mood,
        scenes: profile?.scenes,
      });
      const localSpec = defaultSceneSpec(theme, pad, energy);
      if (cancelled) return;

      const key = vizCacheKey(songId, theme);
      const cached = getCachedViz(key);
      const cachedSpec = cached ? parseSceneSpec(cached, theme, pad, energy) : null;
      const initial = cachedSpec ?? localSpec;
      // Ready immediately — never flap loading→ready (that remounted the canvas).
      setState({ html: "", spec: initial, status: "ready", theme });

      if (!remote || cachedSpec) return;

      const vizAgent = agent ?? new VizAgent();
      const job = (async () => {
        try {
          const spec = await vizAgent.generateSpec({
            title,
            artist,
            pad,
            theme,
            energy,
            moods: profile?.mood,
            scenes: profile?.scenes,
            oneLiner: profile?.one_liner,
            emotionLabels,
          });
          if (cancelled) return;
          setCachedViz(key, JSON.stringify(spec));
          setState({ html: "", spec, status: "ready", theme });
        } catch {
          // Keep local spec; already ready.
        }
      })();

      remoteInFlight = job.finally(() => {
        if (remoteInFlight === job) remoteInFlight = null;
      });
      await remoteInFlight;
    };

    void run();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [songId, remote]);

  return state;
}
