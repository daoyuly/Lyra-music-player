import { isWindows } from "./lib/platform";
import { initConsent, isAllowed, consentSignal, withConsent } from "./privacy/consent";
import { recordFirstOpen } from "./db/repo/productEventsRepo";
import { LibraryGate } from "./home/LibraryGate";
import { useState, useEffect, useMemo, useCallback, useRef } from "react";
import "./App.css";
import { Settings } from "./settings/Settings";
import { HomeView } from "./home/HomeView";
import { bootProviders } from "./providers/boot";
import { createDefaultOrchestrator } from "./turn/createOrchestrator";
import type { Orchestrator } from "./turn/Orchestrator";
import { backfillContentHashes } from "./library/libraryScan";
import { refillLocalAnalysis } from "./library/extractFeatures";
import { bindGlobalKeys } from "./home/keyboard";
import { reflectNow } from "./reflect/trigger";
import { readMemoryFile } from "./memory/fileIO";
import { parseMemoryMd, EMPTY_MEMORY } from "./memory/parser";
import { setMemoryContext } from "./memory/context";
import { onSongComplete } from "./audio/player";
import { DreamScheduler } from "./schedule/dreamScheduler";
import { autoWeeklyTrigger, onDemandWeeklyOpen } from "./weekly/wire";
import { createSystemMouth } from "./air/mouth";
import { createBroadcaster } from "./air/broadcast";
import { AirDesk } from "./air/desk";
import { reflectSpoken, taskBulletin, weeklySpoken } from "./air/bulletin";
import { createShowVoice, type ShowVoice } from "./show/voices";
import { SECRET_KEYS, getSecret, setSecret } from "./settings/secrets";
import { ProactiveEngine } from "./proactive/engine";
import { createSulkStore } from "./proactive/sulkStore";
import { readPersistedSulkUntil, persistSulkSnapshot } from "./proactive/sulkPersistence";
import { morningRule, careRule, anniversaryRule, shareRule, rhythmRule } from "./proactive/rules";
import type { PolitenessState, RuleContext } from "./proactive/types";
import { listRecent as listRecentSharedMemory } from "./db/repo/sharedMemoryRepo";
import { bus as perceptionBus } from "./perception/events";
import { installPerceptionListeners } from "./perception/install";
import { aggregate as aggregatePerception } from "./perception/aggregator";
import { ensureWeatherSnapshot } from "./perception/weather";
import { createPerceptionAgent, type PerceptionMode } from "./perception/PerceptionAgent";
import { routeProvider } from "./agents/route";
import { insert as insertPerceptionAudit } from "./db/repo/perceptionAuditRepo";
import { loadSoulState } from "./db/repo/soulRepo";
import { RoadmapBoard } from "./ui/RoadmapBoard";
import { DataExplorer } from "./ui/DataExplorer";
import { HelpOverlay } from "./home/HelpOverlay";
import { WeeklyReader } from "./home/WeeklyReader";

type AirBundle = { desk: AirDesk; showVoice: ShowVoice };

/** One microphone for the show and for bulletins. */
function createAir(): AirBundle {
  const mouth = createSystemMouth();
  const broadcaster = createBroadcaster(mouth);
  return {
    desk: new AirDesk((bulletin) => broadcaster.air(bulletin), undefined, () => consentSignal("voice")),
    showVoice: createShowVoice(mouth),
  };
}

export function createAppScheduler(
  dailyTimeHHMM: string,
  idleMinutes: number,
  weeklyTimeHHMM: string,
  desk: AirDesk,
): DreamScheduler {
  return new DreamScheduler({
    dailyTimeHHMM,
    idleMinutes,
    weeklyTimeHHMM,
    canRun: isAllowed,
    runReflect: async () => {
      const result = await withConsent("reflect", reflectNow);
      if (!result || typeof result.dreamNarrative !== "string") return;
      const bulletin = taskBulletin(
        reflectSpoken(result.dreamNarrative, result.appliedFacts),
      );
      if (bulletin) desk.post(bulletin);
    },
    runWeekly: async () => {
      const result = await withConsent("weekly", autoWeeklyTrigger);
      if (!result) return;
      const spoken = weeklySpoken(
        result.skipped
          ? { skipped: true, reason: result.reason }
          : { skipped: false, greeting: result.greeting },
      );
      if (!spoken) return;
      const bulletin = taskBulletin(spoken);
      if (bulletin) desk.post(bulletin);
    },
    onMinute: (now) => desk.tick(now),
    getLastReflectDate: () => getSecret(SECRET_KEYS.dreamLastReflectDate),
    setLastReflectDate: (iso) => setSecret(SECRET_KEYS.dreamLastReflectDate, iso),
    getLastWeeklyDate: () => getSecret(SECRET_KEYS.weeklyLastRunDate),
    setLastWeeklyDate: (iso) => setSecret(SECRET_KEYS.weeklyLastRunDate, iso),
  });
}

const firstOpenAt = Date.now();

async function bootMemory(): Promise<void> {
  try {
    const content = await readMemoryFile();
    const parsed = parseMemoryMd(content);
    setMemoryContext(parsed);
  } catch {
    setMemoryContext(EMPTY_MEMORY);
  }
}

function App() {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [roadmapOpen, setRoadmapOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [weeklyHtml, setWeeklyHtml] = useState<string | null>(null);
  const [dataExplorerOpen, setDataExplorerOpen] = useState(false);
  const [dataExplorerInitialTab, setDataExplorerInitialTab] = useState<
    import("./ui/DataExplorer").DataExplorerProps["initialTab"]
  >(undefined);
  const [bootDone, setBootDone] = useState(false);
  const [reflecting, setReflecting] = useState(false);
  const schedulerRef = useRef<DreamScheduler | null>(null);
  const airRef = useRef<AirBundle | null>(null);
  if (!airRef.current) airRef.current = createAir();
  const air = airRef.current;
  const sulkStoreRef = useRef(
    createSulkStore({
      onChange: (snap) => {
        void persistSulkSnapshot(snap);
      },
    }),
  );
  const politenessStateRef = useRef<PolitenessState>({
    todayProactiveCount: 0,
    todayKindCount: {},
    lastKindFireAt: {},
    isFocusOrSleep: () => false,
    isPlayingOtherSource: () => false,
  });
  const proactiveEngineRef = useRef<ProactiveEngine | null>(null);
  const todayFirstOpenRef = useRef(true);

  useEffect(() => {
    void recordFirstOpen(firstOpenAt).catch(() => {});
    initConsent()
      .then(() => bootProviders())
      .catch(() => {})
      .then(() => bootMemory())
      .catch(() => {})
      .then(async () => {
        // Rehydrate sulk state from persisted SoulState so a 3-day sulk
        // survives an app restart. Expired sulks are dropped by hydrate().
        const persistedSulkMs = await readPersistedSulkUntil();
        sulkStoreRef.current.hydrate({ sulkUntil: persistedSulkMs });
      })
      .catch(() => {})
      .then(async () => {
        // Load scheduler config from keychain, fall back to defaults
        const [dt, dim, wt] = await Promise.all([
          getSecret(SECRET_KEYS.dreamDailyTime).catch(() => null),
          getSecret(SECRET_KEYS.dreamIdleMinutes).catch(() => null),
          getSecret(SECRET_KEYS.weeklyTime).catch(() => null),
        ]);
        const dailyTimeHHMM = dt ?? "03:14";
        const idleMinutes = dim !== null ? (Number(dim) || 0) : 30;
        const weeklyTimeHHMM = wt ?? "09:00";
        const sched = createAppScheduler(
          dailyTimeHHMM,
          idleMinutes,
          weeklyTimeHHMM,
          air.desk,
        );
        schedulerRef.current = sched;
        sched.start();
      })
      .catch(() => {})
      .then(async () => {
        // Sprint 11: TTL trace cleanup. Prompts are large; keep 7 days of
        // reasoning traces. Non-blocking — if the delete fails we skip
        // this pass and try again on next boot.
        const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
        const repo = await import("./db/repo/reasoningTracesRepo");
        await repo.deleteOlderThan(cutoff).catch(() => {});
      })
      .catch(() => {})
      .finally(() => setBootDone(true));

    return () => {
      schedulerRef.current?.stop();
      schedulerRef.current = null;
    };
  }, []);

  const handleSchedulerUpdate = useCallback(
    (dailyTime: string, idleMinutes: number, weeklyTime: string) => {
      schedulerRef.current?.stop();
      const sched = createAppScheduler(dailyTime, idleMinutes, weeklyTime, air.desk);
      schedulerRef.current = sched;
      sched.start();
    },
    [air.desk],
  );

  // Re-evaluate after bootProviders completes so the orchestrator sees registered providers
  const orchestrator: Orchestrator | null = useMemo(
    () => (bootDone ? createDefaultOrchestrator({ showVoice: air.showVoice }) : null),
    [bootDone, air.showVoice],
  );

  useEffect(() => {
    if (!bootDone) return;
    // Analyze older local files on upgrade without blocking playback or using a provider.
    void backfillContentHashes()
      .catch((error) => console.warn("[lyra] library hash backfill failed:", error));
    void refillLocalAnalysis()
      .catch((error) => console.warn("[lyra] local song analysis refill failed:", error));
  }, [bootDone]);

  const runProactiveEngineTick = useCallback(async (todayFirstOpen: boolean) => {
    if (!isAllowed("proactive")) return;
    const engine = proactiveEngineRef.current;
    if (!engine) return;
    let sharedMemories: RuleContext["sharedMemories"] = [];
    try {
      sharedMemories = await listRecentSharedMemory(20);
    } catch {
      /* best-effort */
    }
    await engine.tick({
      now: new Date(),
      lastAppOpenAt: null,
      todayFirstOpen,
      sharedMemories,
      dreamSeeds: [],
      todayKindCount: { ...politenessStateRef.current.todayKindCount },
    });
  }, []);

  // Construct ProactiveEngine once orchestrator is ready
  useEffect(() => {
    if (!orchestrator) return;

    const engine = new ProactiveEngine({
      rules: [morningRule, careRule, anniversaryRule, shareRule, rhythmRule],
      politenessState: politenessStateRef.current,
      sulkStore: sulkStoreRef.current,
      fulfill: async (intent) => {
        await orchestrator.fulfillProactive(intent);
      },
    });
    proactiveEngineRef.current = engine;

    // Tick once after boot (in case app opened fresh this morning)
    void runProactiveEngineTick(todayFirstOpenRef.current).finally(() => {
      todayFirstOpenRef.current = false;
    });
  }, [orchestrator, runProactiveEngineTick]);

  // Tick on window focus
  useEffect(() => {
    const handleFocus = () => {
      const firstOpen = todayFirstOpenRef.current;
      todayFirstOpenRef.current = false;
      void runProactiveEngineTick(firstOpen);
    };
    window.addEventListener("focus", handleFocus);
    return () => window.removeEventListener("focus", handleFocus);
  }, [runProactiveEngineTick]);

  const handleReflectNow = useCallback(() => {
    if (reflecting) return;
    if (!isAllowed("reflect")) { setSettingsOpen(true); return; }
    setReflecting(true);
    withConsent("reflect", reflectNow).catch(() => {}).finally(() => setReflecting(false));
  }, [reflecting]);

  useEffect(() => {
    return bindGlobalKeys({
      onTogglePlayback: () => {},
      onOpenSettings: () => setSettingsOpen(true),
      onReflectNow: handleReflectNow,
      onOpenRoadmap: () => setRoadmapOpen(true),
      onOpenDataExplorer: () => setDataExplorerOpen(true),
    });
  }, [handleReflectNow]);

  // Subscribe to Rust's audio-complete event so the orchestrator can
  // finalise the ended turn and continue to the next song. Rust only emits
  // this for NATURAL completions (not for stop() or superseded playbacks),
  // so the handler doesn't need to guard against "was this stopped?".
  useEffect(() => {
    if (!orchestrator) return;
    let unlisten: (() => void) | null = null;
    let cancelled = false;
    onSongComplete((playbackId) => {
      if (!orchestrator) return;
      // Fire and forget — the orchestrator handles its own errors.
      void orchestrator.onSongComplete(playbackId);
    })
      .then((off) => {
        if (cancelled) off();
        else unlisten = off;
      })
      .catch((err) => {
        console.warn("[lyra] failed to subscribe to audio-complete:", err);
      });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [orchestrator]);

  // 动态音量:如果用户开过就自动挂上。首次挂载会请求 macOS 辅助功能权限;
  // 未授权时 Rust 侧监听线程静默退出,音量维持 1.0,相当于无操作。
  // 默认关(需要权限,不能默认开),用户在 Settings 里勾选即持久化。
  useEffect(() => {
    if (isWindows()) return;
    let cancelled = false;
    (async () => {
      const stored = await getSecret(SECRET_KEYS.dynamicVolumeEnabled).catch(() => null);
      if (cancelled || stored !== "true") return;
      try {
        const { enableDynamicVolume } = await import("./audio/dynamicVolume");
        await enableDynamicVolume();
      } catch (err) {
        console.warn("[lyra] dynamic volume boot enable failed:", err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Perception loop: install window listeners, tick every 60s to infer a
  // PerceptionBias from the rolling event window, and push the latest bias
  // to the Orchestrator. Respects SECRET_KEYS.perceptionEnabled (default ON).
  useEffect(() => {
    if (!orchestrator) return;
    let cancelled = false;
    let uninstallListeners: (() => void) | null = null;
    let tickTimer: ReturnType<typeof setInterval> | null = null;

    (async () => {
      const stored = await getSecret(SECRET_KEYS.perceptionEnabled).catch(() => null);
      const enabled = stored !== "false";
      if (!enabled || cancelled) return;

      uninstallListeners = installPerceptionListeners(perceptionBus);
      const modeStored = await getSecret(SECRET_KEYS.perceptionMode).catch(() => null);
      const mode: PerceptionMode = modeStored === "llm" ? "llm" : "rule";
      const provider =
        mode === "llm"
          ? (() => {
              try {
                return routeProvider("perception");
              } catch {
                return undefined;
              }
            })()
          : undefined;
      // Pull persisted PerceptionTuning so ReflectAgent's earlier suggestions
      // take effect for this session's rule agent (Sprint 8 T5).
      const soul = await loadSoulState("lyra_001").catch(() => null);
      const tuning = soul?.perception_tuning;
      const agent = createPerceptionAgent({ mode, provider, tuning });
      console.debug("[lyra] perception agent mode:", mode, "tuning:", tuning ?? "(defaults)");

      const weatherStored = await getSecret(SECRET_KEYS.weatherEnabled).catch(() => null);
      const weatherEnabled = weatherStored !== "false";
      const latRaw = await getSecret(SECRET_KEYS.weatherLat).catch(() => null);
      const lonRaw = await getSecret(SECRET_KEYS.weatherLon).catch(() => null);
      const parseCoord = (raw: string | null): number | null => {
        if (raw == null || raw === "") return null;
        const n = Number(raw);
        return Number.isFinite(n) ? n : null;
      };
      const manualLat = parseCoord(latRaw);
      const manualLon = parseCoord(lonRaw);

      const tick = async () => {
        try {
          const features = aggregatePerception(perceptionBus);
          const weather = await ensureWeatherSnapshot({
            enabled: weatherEnabled,
            signal: consentSignal("weather"),
            manualLat,
            manualLon,
          });
          if (weather) features.weatherCode = weather.weatherCode;
          const bias = await agent.infer(features);
          orchestrator.setPerceptionBias(bias.confidence > 0 ? bias : null);
          if (bias.confidence > 0) {
            console.debug("[lyra] perception bias:", bias);
          }
          // Sprint 15: expose behavioral signals for CompanionAgent shift inference
          const hesitationLevel: "none" | "some" | "many" =
            (features.abandonedInputs ?? 0) === 0
              ? "none"
              : (features.abandonedInputs ?? 0) < 3
                ? "some"
                : "many";
          orchestrator.setPerceptionSignals({
            skipRatio: features.skipRatio,
            isBlurred: features.isBlurred,
            inputHesitation: hesitationLevel,
          });
          // Sprint 8: rolling audit so ReflectAgent can tune thresholds.
          void insertPerceptionAudit({
            id: `pa-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            ts: Date.now(),
            source: mode,
            features_json: JSON.stringify(features),
            bias_json: JSON.stringify(bias),
          }).catch(() => {});
        } catch (err) {
          console.warn("[lyra] perception tick failed:", err);
        }
      };
      // Prime once and then tick every 60s.
      tick();
      tickTimer = setInterval(tick, 60_000);
    })().catch(() => {});

    return () => {
      cancelled = true;
      uninstallListeners?.();
      if (tickTimer) clearInterval(tickTimer);
      orchestrator.setPerceptionBias(null);
    };
  }, [orchestrator]);

  return (
    <>
      {reflecting && (
        <div
          data-testid="reflecting-overlay"
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(0,0,0,0.6)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 9999,
          }}
        >
          <span style={{ color: "#fff", fontSize: "1.5rem" }}>Lyra is dreaming…</span>
        </div>
      )}
      <LibraryGate ready={!!orchestrator} onOpenSettings={() => setSettingsOpen(true)}>
        <HomeView
          onOpenSettings={() => setSettingsOpen(true)}
          onOpenDataExplorer={(tab) => {
            setDataExplorerInitialTab(tab);
            setDataExplorerOpen(true);
          }}
          onOpenHelp={() => setHelpOpen(true)}
          orchestrator={orchestrator}
          onWeek={async () => {
            const html = await onDemandWeeklyOpen();
            if (html) setWeeklyHtml(html);
            else if (!isAllowed("weekly")) setSettingsOpen(true);
          }}
        />
      </LibraryGate>
      <Settings open={settingsOpen} onClose={() => setSettingsOpen(false)} onSchedulerUpdate={handleSchedulerUpdate} />
      <RoadmapBoard open={roadmapOpen} onClose={() => setRoadmapOpen(false)} />
      <DataExplorer
        open={dataExplorerOpen}
        onClose={() => setDataExplorerOpen(false)}
        initialTab={dataExplorerInitialTab}
      />
      <HelpOverlay open={helpOpen} onClose={() => setHelpOpen(false)} />
      <WeeklyReader html={weeklyHtml} onClose={() => setWeeklyHtml(null)} />
    </>
  );
}

export default App;
