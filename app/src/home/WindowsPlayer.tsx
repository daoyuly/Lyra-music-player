import type { OrchestratorState } from "../turn/Orchestrator";
import { InputBox } from "./InputBox";

type Props = {
  mode: OrchestratorState["kind"];
  title: string;
  artist: string;
  note: string;
  paused: boolean;
  inShow: boolean;
  onToggle: () => void;
  onSubmit: (text: string) => Promise<void>;
  onLibrary: () => void;
  onSettings: () => void;
  onHelp: () => void;
};

export function WindowsPlayer({
  mode, title, artist, note, paused, inShow,
  onToggle, onSubmit, onLibrary, onSettings, onHelp,
}: Props) {
  const active = mode === "playing";
  const talking = mode === "show-talk";
  const busy = mode === "thinking";
  const playLabel = busy ? "选歌中…" : active ? (paused ? "继续" : "暂停") : talking ? "马上播放" : "播放";
  const playRequest = talking ? "" : mode === "proactive-pending" ? "就这首" : "来首歌";
  const headline = title || (busy ? "正在选歌" : mode === "error" ? "暂时无法播放" : "想听点什么？");
  return <main className="win-player">
    <header>
      <strong>Lyra</strong>
      <nav aria-label="音乐与设置">
        <button onClick={onLibrary}>曲库</button>
        <button title="设置 (Ctrl+=)" onClick={onSettings}>设置</button>
        <button onClick={onHelp}>帮助</button>
      </nav>
    </header>
    <section className="win-now" aria-live="polite">
      <span className="win-status">
        {active ? (paused ? "已暂停" : "正在播放") : talking ? "节目串场" : mode === "proactive-pending" ? "推荐给你" : "本地音乐"}
      </span>
      <h1>{headline}</h1>
      {artist && <p className="win-artist">{artist}</p>}
      {!busy && <p className="win-note">{mode === "idle" ? "直接播放，或告诉我想听的歌。" : note}</p>}
      {mode === "error" && note.includes("重新选择目录") && <button onClick={onSettings}>重新选择音乐文件夹</button>}
    </section>
    <div className="win-controls" role="group" aria-label="播放控制">
      {inShow || talking ? <button disabled={busy} onClick={() => onSubmit("/show off")}>结束节目</button> :
        <button disabled={!active} onClick={() => onSubmit("再来一遍")}>重播</button>}
      <button className="win-play" disabled={busy} onClick={active ? onToggle : () => onSubmit(playRequest)}>
        <svg aria-hidden="true" viewBox="0 0 20 20" width="18" height="18" fill="currentColor">
          <path d={active && !paused ? "M4 3h4v14H4zM12 3h4v14h-4z" : "M5 2v16l13-8z"} />
        </svg>
        {playLabel}
      </button>
      {!inShow && !talking && <button disabled={!active} onClick={() => onSubmit("换一首")}>换一首</button>}
    </div>
    <InputBox
      disabled={busy}
      allowEmptySubmit={talking}
      placeholder={talking ? "输入想法改编节目，直接回车开始播放" : "输入歌名或心情，按回车点歌"}
      onSubmit={onSubmit}
    />
  </main>;
}
