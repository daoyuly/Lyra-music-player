import { consentSignal } from "../privacy/consent";
import { Orchestrator } from "./Orchestrator";
import { EmotionAgent } from "../agents/EmotionAgent";
import { CompanionAgent } from "../agents/CompanionAgent";
import { LibraryAgent } from "../agents/LibraryAgent";
import { createSoulStore } from "./soulStore";
import * as turnRepo from "../db/repo/turnRepo";
import * as shiftFeedbackRepo from "../db/repo/shiftFeedbackRepo";
import * as libraryFeaturesRepo from "../db/repo/libraryFeaturesRepo";
import * as activeIntentRepo from "../db/repo/activeIntentRepo";
import * as trackProfilesRepo from "../db/repo/trackProfilesRepo";
import * as playbackEventsRepo from "../db/repo/playbackEventsRepo";
import { ListeningMeter } from "./listeningMeter";
import { saveListeningProgress } from "../db/repo/productEventsRepo";
import { playFile, stopPlayback, readPlaybackProgress } from "../audio/player";
import { ShowAgent } from "../show/ShowAgent";
import { BoundaryAgent } from "../show/BoundaryAgent";
import { createSystemShowVoice, type ShowVoice } from "../show/voices";
import { describeWeather } from "../show/context";
import { getCachedWeather } from "../perception/weather";
import { bus as perceptionBus } from "../perception/events";
// Phase 2 pi wiring
import { routeProvider } from "../agents/route";
import { getPiAgentEnabled } from "../agents/piFlag";
import { AgentRunSink } from "./agentRunSink";
import type { StreamableProvider } from "../agents/pi/streamFn";
// Phase 3b: aux tools wiring
import { createToolContextFactory } from "./toolContextFactory";
import * as libraryRepo from "../db/repo/libraryRepo";

/** Local music playback is available even before a model is configured. */
export function createDefaultOrchestrator(opts?: {
  showVoice?: ShowVoice;
}): Orchestrator {
  const optionalProvider = (kind: "emotion" | "companion") => {
    try { return routeProvider(kind); } catch { return undefined; }
  };
  const companionProvider = optionalProvider("companion");
  const emotionProvider = optionalProvider("emotion");
  const emotion = new EmotionAgent({
    provider: emotionProvider,
    streamableProvider: emotionProvider as unknown as StreamableProvider,
    getPiAgentEnabled,
  });
  const companion = new CompanionAgent({
    provider: companionProvider,
    streamableProvider: companionProvider as unknown as StreamableProvider,
    getPiAgentEnabled,
  });

  const library = new LibraryAgent({
    profiles: { getBatch: (ids) => trackProfilesRepo.getBatch(ids) },
  });
  const soulStore = createSoulStore();
  // AgentRunSink shared across EmotionAgent and CompanionAgent pi paths.
  const agentRunSink = new AgentRunSink();

  // Phase 3b: build a ToolContextFactory so CompanionAgent can provision
  // per-turn ToolContext objects for auxiliary tools (get_recent_plays, etc.).
  const toolContextFactory = createToolContextFactory({
    libraryRepo: {
      getTrack: (id) => libraryRepo.getTrack(id),
      listAll: () => libraryRepo.listAll(),
    },
    libraryFeaturesRepo: { getBatch: (ids) => libraryFeaturesRepo.getBatch(ids) },
    turnRepo: { listRecentTurns: turnRepo.listRecentPlayedTurns },
    soulStore,
  });
  companion.setToolContextFactory(toolContextFactory);

  const audio = {
    playFile,
    stop: stopPlayback,
  };

  return new Orchestrator({
    emotion,
    companion,
    consentSignal,
    modelAvailable: !!companionProvider,
    library,
    soulStore,
    turnRepo: {
      insertTurn: turnRepo.insertTurn,
      updateTurn: turnRepo.updateTurn,
      setRationale: turnRepo.setRationale,
      setTurnLatency: turnRepo.setTurnLatency,
    },
    audio,
    playbackHistoryRepo: playbackEventsRepo,
    meter: new ListeningMeter(readPlaybackProgress, saveListeningProgress),
    eventBus: perceptionBus,
    shiftFeedbackRepo: { insert: shiftFeedbackRepo.insert },
    libraryFeaturesRepo: { getBatch: libraryFeaturesRepo.getBatch },
    activeIntentRepo: {
      load: () => activeIntentRepo.load(),
      save: (i) => activeIntentRepo.save(i),
      clear: () => activeIntentRepo.clear(),
    },
    trackProfilesRepo: { getBatch: (ids) => trackProfilesRepo.getBatch(ids) },
    showAgent: companionProvider && emotionProvider ? new ShowAgent({ provider: companionProvider }) : undefined,
    showBoundary: companionProvider ? new BoundaryAgent({ provider: companionProvider }) : undefined,
    showVoice: opts?.showVoice ?? createSystemShowVoice(),
    readWeather: async () => {
      if (consentSignal("weather").aborted) return null;
      const weather = getCachedWeather();
      if (!weather) return null;
      return describeWeather(weather.weatherCode, weather.temperatureC);
    },
    agentRunSink,
  });
}
