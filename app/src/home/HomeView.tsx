import { isWindows } from "../lib/platform";
import { useEffect, useRef, useState } from "react";
import { pausePlayback, resumePlayback } from "../audio/player";
import { AmbientBackground } from "./AmbientBackground";
import { WindowsPlayer } from "./WindowsPlayer";
import { VizHost } from "../viz/VizHost";
import { InputBox } from "./InputBox";
import { bindGlobalKeys } from "./keyboard";
import { parseSlashCommand } from "./slashCommand";
import { useTurn } from "../turn/useTurn";
import type { Orchestrator } from "../turn/Orchestrator";
import * as turnRepo from "../db/repo/turnRepo";
import { songDisplayTitle, songDisplayArtist } from "../library/display";
import { reloadLibrary, type ReloadProgress } from "../library/reloadLibrary";
import type { PAD } from "../types";
import { DemoMode } from "./DemoMode";
import { formatShowScript } from "../show/rundown";
import { SESSION_BG } from "./bgManifest";
import { A2uiSurface } from "./a2ui/A2uiSurface";
import { currentSurface, type SurfaceId } from "./a2ui/protocol";
import { useSongViz } from "../viz/useSongViz";

const ZERO_PAD: PAD = { p: 0, a: 0, d: 0 };

// Voice: first-person, matches Lyra's tone in the rest of the UI.
function reloadNoteText(p: ReloadProgress): string {
  switch (p.kind) {
    case "starting": return "我正在准备重新加载曲库…";
    case "empty": return "没有扫描到音乐，已保留原曲库。请检查目录后重试。";
    case "scanning": return "我在扫描曲库,请稍等…";
    case "done": {
      const pruneTail = p.pruned > 0 ? `，移除 ${p.pruned} 条失效记录` : "";
      return `扫描完成，新增 ${p.imported} 首${pruneTail}`;
    }
    case "no-root": return "请在设置里选择音乐文件夹";
    case "failed": return `重新加载失败:${p.message}`;
  }
}

export type DataExplorerTabId =
  | "playback" | "turns" | "soul" | "salient" | "library" | "lyrics_emb"
  | "perception" | "roadmap" | "features_req" | "engineer"
  | "llm_usage" | "reasoning" | "memory_md";

type HomeViewProps = {
  onOpenSettings: () => void;
  onOpenDataExplorer: (tab?: DataExplorerTabId) => void;
  onOpenHelp: () => void;
  onWeek?: () => Promise<void>;
  orchestrator: Orchestrator | null;
  /** Pin a surface. Omitted surfaces are chosen once per app launch. */
  surfaceId?: SurfaceId;
};

export type { HomeViewProps };

// ── Inner component wired to a live orchestrator ─────────────────────────────

function LiveHomeView({
  onOpenSettings,
  onOpenDataExplorer,
  onOpenHelp,
  onWeek,
  orchestrator,
  surfaceId,
}: {
  onOpenSettings: () => void;
  onOpenDataExplorer: (tab?: DataExplorerTabId) => void;
  onOpenHelp: () => void;
  onWeek?: () => Promise<void>;
  orchestrator: Orchestrator;
  surfaceId?: SurfaceId;
}) {
  const { state, submit: rawSubmit } = useTurn(orchestrator);
  const [reloadStatus, setReloadStatus] = useState<string | null>(null);
  const surface = surfaceId ?? currentSurface();

  // Slash commands intercept before the Orchestrator runs. Known commands
  // dispatch a UI action and never become a DialogueTurn — no LLM call,
  // no memory write. Falls through for anything else so normal chat still
  // flows to Lyra.
  const submit = (text: string): Promise<void> => {
    const cmd = parseSlashCommand(text);
    if (cmd === null) return rawSubmit(text);
    if (cmd.kind === "settings") onOpenSettings();
    else if (cmd.kind === "stats") onOpenDataExplorer("llm_usage");
    else if (cmd.kind === "explorer") onOpenDataExplorer();
    else if (cmd.kind === "help") onOpenHelp();
    else if (cmd.kind === "reload-musics") void handleReload();
    else if (cmd.kind === "week") void onWeek?.();
    return Promise.resolve();
  };

  const handleReload = async () => {
    // libraryContentRevision refreshes the next ranking without cancelling
    // a request or automatic continuation already starting its audio.
    await reloadLibrary(p => setReloadStatus(reloadNoteText(p)));
    // Leave the terminal status visible briefly, then let the normal
    // SmallNote text take over again.
    setTimeout(() => setReloadStatus(null), 5000);
  };
  const [historicalPads, setHistoricalPads] = useState<PAD[]>([]);
  const [songInfoVisible, setSongInfoVisible] = useState(false);

  // 每首新歌开头亮 3s 交代"我在听什么",随后淡出。哲学:听音乐和心情,不是看具体歌曲。
  // proactive-pending 则持续展示邀约歌名，直到用户回应或状态离开。
  const playingSongId = state.kind === "playing" ? state.song.id : null;
  const pendingSongId = state.kind === "proactive-pending" ? state.song.id : null;
  const showSongId = state.kind === "show-talk" ? state.song.id : null;
  const liveSongId = playingSongId ?? pendingSongId ?? showSongId;
  const lastVizSongIdRef = useRef<string | null>(null);
  if (liveSongId) lastVizSongIdRef.current = liveSongId;
  useEffect(() => {
    if (pendingSongId !== null || showSongId !== null) {
      setSongInfoVisible(true);
      return;
    }
    if (playingSongId === null) {
      setSongInfoVisible(false);
      return;
    }
    setSongInfoVisible(true);
    const t = setTimeout(() => setSongInfoVisible(false), 3000);
    return () => clearTimeout(t);
  }, [playingSongId, pendingSongId, showSongId]);

  // Refresh emotion history whenever state transitions to playing
  useEffect(() => {
    if (state.kind === "playing") {
      turnRepo.listRecentTurns(20).then((turns) => {
        // Reverse so oldest is drawn first, newest last (right side of band)
        setHistoricalPads(
          turns.map((t) => t.current_emotion.pad).reverse(),
        );
      }).catch(() => {});
    }
  }, [state.kind]);

  // Checkpoint rendered frames even without keyboard input. A closed Tauri
  // window lives in the tray, so hiding it must not end the session.
  const playingTurnId = state.kind === "playing" ? state.turn.id : null;
  useEffect(() => {
    if (!playingTurnId) return;
    const sample = () => { void orchestrator.checkpointListening?.(); };
    const timer = setInterval(sample, 5000);
    window.addEventListener("pagehide", sample);
    return () => {
      clearInterval(timer);
      window.removeEventListener("pagehide", sample);
    };
  }, [orchestrator, playingTurnId]);

  // Track pause locally so Space can toggle without an extra IPC round-trip.
  // Reset whenever the playing song changes — a fresh track always starts
  // unpaused on the Rust side (play_file zeroes the pause bookkeeping).
  const [isPausedLocal, setIsPausedLocal] = useState(false);
  useEffect(() => {
    setIsPausedLocal(false);
  }, [playingTurnId]);

  // Ref pattern so the keydown binding doesn't rebind on every state tick.
  const togglePlaybackRef = useRef<() => void>(() => {});
  togglePlaybackRef.current = () => {
    if (state.kind !== "playing") return;
    if (isPausedLocal) {
      setIsPausedLocal(false);
      void resumePlayback().catch((e) =>
        console.warn("[lyra] resumePlayback failed:", e),
      );
    } else {
      setIsPausedLocal(true);
      void pausePlayback().then(() => orchestrator.checkpointListening?.()).catch((e) =>
        console.warn("[lyra] pausePlayback failed:", e),
      );
    }
  };

  useEffect(() => {
    return bindGlobalKeys({
      onOpenSettings,
      onTogglePlayback: () => togglePlaybackRef.current(),
    });
  }, [onOpenSettings]);

  // Derive display values from state
  const pad: PAD =
    state.kind === "playing"
      ? state.turn.current_emotion.pad
      : state.kind === "show-talk"
        ? state.pad
        : ZERO_PAD;

  // Keep the band painted while thinking (song switch) so we don't flash the
  // empty-state hairline. proactive-pending uses the same history if any.
  const padSamples: PAD[] =
    (state.kind === "playing" ||
      state.kind === "thinking" ||
      state.kind === "proactive-pending" ||
      state.kind === "show-talk") &&
    historicalPads.length >= 1
      ? historicalPads
      : [];

  const title: string =
    state.kind === "playing" || state.kind === "proactive-pending" || state.kind === "show-talk"
      ? songDisplayTitle(state.song)
      : "";

  const artist: string =
    state.kind === "playing" || state.kind === "proactive-pending" || state.kind === "show-talk"
      ? songDisplayArtist(state.song)
      : "";

  const emotionLabels =
    state.kind === "playing"
      ? state.turn.current_emotion.labels
      : undefined;

  const songViz = useSongViz({
    songId: liveSongId ?? lastVizSongIdRef.current,
    title,
    artist,
    pad,
    emotionLabels,
  });

  const showScript =
    state.kind === "show-talk"
      ? formatShowScript(state.lines, state.guestName) + (state.note ? `\n${state.note}` : "")
      : "";

  const noteText: string =
    reloadStatus ??
    (state.kind === "idle"
      ? "Lyra 在等你说一句话"
      : state.kind === "thinking"
        ? "…"
        : state.kind === "show-talk"
          ? showScript
          : state.kind === "playing"
            ? (state.aside ?? state.turn.agent_response.rationale)
            : state.kind === "proactive-pending"
              ? state.rationale
              : state.kind === "error"
                ? state.message
                : "");

  const noteColor: string | undefined =
    state.kind === "error" && reloadStatus === null
      ? "rgba(200,80,80,0.75)"
      : undefined;

  // §7 idle empty state — sparser layout when no turns yet.
  // historicalPads is only populated on state→playing, so on cold boot it's
  // empty and we render the sparse "Lyra 在听" view.
  const isSparseIdle = state.kind === "idle" && historicalPads.length === 0;
  const sentence =
    surface !== "room" && isSparseIdle ? (reloadStatus ?? "Lyra 在听") : noteText;

  if (isWindows()) {
    return (
      <AmbientBackground pad={pad}>
        <VizHost spec={songViz.spec} status={songViz.status} playing={state.kind === "playing" && !isPausedLocal} />
        <WindowsPlayer
          mode={state.kind} title={title} artist={artist} note={noteText}
          paused={isPausedLocal} inShow={orchestrator.isInShow?.() ?? false}
          onToggle={() => togglePlaybackRef.current()}
          onSubmit={submit}
          onLibrary={() => onOpenDataExplorer("library")}
          onSettings={onOpenSettings} onHelp={onOpenHelp}
        />
      </AmbientBackground>
    );
  }

  if (surface === "room" && isSparseIdle) {
    return (
      <AmbientBackground pad={pad}>
        <div
          style={{
            flex: 1,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            padding: SESSION_BG?.contentPadding ?? "var(--lyra-viewport-padding)",
            gap: 0,
            position: "relative",
            zIndex: 2,
          }}
        >
          <div
            data-testid="lyra-idle-slogan"
            style={{
              color: "var(--lyra-color-song-info)",
              fontSize: "var(--lyra-song-font-size)",
              fontFamily: "var(--lyra-note-family)",
              fontStyle: "italic",
              letterSpacing: "0.04em",
              marginBottom: "var(--lyra-space-note-to-input)",
              opacity: 0.7,
            }}
          >
            {reloadStatus ?? "Lyra 在听"}
          </div>
          <InputBox onSubmit={submit} />
        </div>
      </AmbientBackground>
    );
  }

  // Background: local SceneSpec → main-document Canvas2D (no iframe / WebGL).
  return (
    <AmbientBackground pad={pad}>
      {state.kind === "error" && state.message.includes("重新选择目录") && (
        <button className="library-recover" onClick={onOpenSettings}>在设置中重新选择音乐文件夹</button>
      )}
      <A2uiSurface
        surfaceId={surface}
        samples={padSamples}
        songVisible={songInfoVisible}
        allowEmptySubmit={state.kind === "show-talk"}
        onSubmit={submit}
        playing={state.kind === "playing"}
        model={{
          sentence,
          title,
          artist,
          placeholder:
            state.kind === "show-talk" ? "说一句就改后面，回车马上放" : "和 Lyra 说点什么…",
          whyLabel: title ? "为什么是这首" : "",
          chartLabel: padSamples.length > 0 ? "这是这阵子的心情" : "",
          noteColor,
          vizSpec: songViz.spec ?? undefined,
          vizStatus: songViz.status,
        }}
      />
    </AmbientBackground>
  );
}

// ── Cold-boot placeholder (no providers configured) ───────────────────────────

function ColdBootView({ onOpenSettings }: { onOpenSettings: () => void }) {
  const [showDemo, setShowDemo] = useState(false);

  useEffect(() => {
    return bindGlobalKeys({
      onOpenSettings,
      onTogglePlayback: () => {},
    });
  }, [onOpenSettings]);

  if (showDemo) {
    return (
      <DemoMode
        onClose={() => setShowDemo(false)}
        onOpenSettings={() => {
          setShowDemo(false);
          onOpenSettings();
        }}
      />
    );
  }

  return (
    <AmbientBackground pad={ZERO_PAD}>
      <div
        className="lyra-hero"
        style={{
          flex: 1,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          padding: "var(--lyra-viewport-padding)",
          gap: 0,
          textAlign: "center",
        }}
      >
        <h1
          style={{
            fontSize: "2.5rem",
            fontWeight: 700,
            letterSpacing: "0.05em",
            margin: 0,
          }}
        >
          Lyra
        </h1>
        <p
          style={{
            marginTop: "0.5rem",
            opacity: 0.6,
            fontSize: "0.95rem",
          }}
        >
          Your emotional music companion
        </p>
        <p
          style={{
            marginTop: "0.25rem",
            opacity: 0.45,
            fontSize: "0.85rem",
          }}
        >
          陪你说话，替你选一首歌
        </p>
        <p
          data-testid="cold-boot-hint"
          onClick={onOpenSettings}
          style={{
            marginTop: "2rem",
            opacity: 0.5,
            fontSize: "0.85rem",
            cursor: "pointer",
          }}
        >
          Lyra needs an API key to talk.{" "}
          <span style={{ textDecoration: "underline" }}>
            {isWindows() ? "Ctrl+=" : "Cmd+="} to open Settings.
          </span>
        </p>
        <p
          data-testid="cold-boot-demo-link"
          onClick={() => setShowDemo(true)}
          style={{
            marginTop: "0.75rem",
            opacity: 0.5,
            fontSize: "0.8rem",
            cursor: "pointer",
            fontFamily: "var(--lyra-note-family, monospace)",
          }}
        >
          先试 30 秒 →
        </p>
      </div>
    </AmbientBackground>
  );
}

// ── Public export ─────────────────────────────────────────────────────────────

export function HomeView({
  onOpenSettings,
  onOpenDataExplorer,
  onOpenHelp,
  onWeek,
  orchestrator,
  surfaceId,
}: HomeViewProps) {
  if (orchestrator === null) {
    return <ColdBootView onOpenSettings={onOpenSettings} />;
  }
  return (
    <LiveHomeView
      onOpenSettings={onOpenSettings}
      onOpenDataExplorer={onOpenDataExplorer}
      onOpenHelp={onOpenHelp}
      onWeek={onWeek}
      orchestrator={orchestrator}
      surfaceId={surfaceId}
    />
  );
}
