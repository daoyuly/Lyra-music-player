import { useEffect, useRef, useState, type ReactNode } from "react";
import { getDb } from "../db/client";
import { importLibrary, observeImport, type ImportProgress } from "../library/libraryScan";
import { chooseLibraryDirectory, emptyMessage, scanError } from "../library/libraryScanFeedback";
import { SECRET_KEYS, setSecret } from "../settings/secrets";
import { AmbientBackground } from "./AmbientBackground";

type Props = {
  ready: boolean;
  onOpenSettings: () => void;
  children: ReactNode;
};

function describe(progress: ImportProgress) {
  if (progress.phase === "scanning") return "正在扫描文件夹…";
  if (progress.phase === "failed") return scanError(progress.error);
  if (progress.phase === "empty") return emptyMessage(progress.reason);
  const note = {
    indexing: "正在入库",
    analyzing: "正在后台分析",
    complete: "后台分析完成",
    partial: "部分分析未完成，不影响播放",
  }[progress.phase];
  return [
    `已入库 ${progress.ready} 首，新增 ${progress.imported} 首`,
    progress.skipped ? `已跳过 ${progress.skipped} 首无法解码的歌曲` : "",
    "可以点歌了",
    note,
  ].filter(Boolean).join(" · ");
}

export function LibraryGate({ ready, onOpenSettings, children }: Props) {
  const [library, setLibrary] = useState<"loading" | "available" | "empty" | "error">("loading");
  const [progress, setProgress] = useState<ImportProgress>();
  const [notice, setNotice] = useState("");
  const [choosing, setChoosing] = useState(false);
  const locked = useRef(false);

  useEffect(() => observeImport(event => {
    setProgress(event);
    if (event.phase === "scanning") setNotice("");
    if ("ready" in event) setLibrary("available");
  }), []);

  useEffect(() => {
    if (library !== "loading") return;
    let cancelled = false;
    void getDb().then(db => db.select<unknown[]>(
      "SELECT 1 FROM library_tracks WHERE origin = 'local' LIMIT 1",
    )).then(rows => {
      if (!cancelled) setLibrary(current => current === "loading" ? (rows.length ? "available" : "empty") : current);
    }).catch(() => {
      if (!cancelled) setLibrary(current => current === "loading" ? "error" : current);
    });
    return () => { cancelled = true; };
  }, [library]);

  useEffect(() => {
    if (progress?.phase !== "complete" && progress?.phase !== "partial") return;
    const timer = setTimeout(() => setProgress(undefined), 9000);
    return () => clearTimeout(timer);
  }, [progress]);

  const busy = choosing || progress?.phase === "scanning" || progress?.phase === "indexing";
  async function choose() {
    if (locked.current || busy) return;
    locked.current = true;
    setChoosing(true);
    try {
      const path = await chooseLibraryDirectory();
      if (!path) return;
      const result = await importLibrary(path);
      if (!result.empty) {
        try {
          await setSecret(SECRET_KEYS.libraryRootPath, path);
        } catch {
          setNotice("歌曲已入库，但未保存文件夹位置。请在设置中重新选择。");
        }
      }
    } catch (error) {
      setNotice(scanError(error));
    } finally {
      locked.current = false;
      setChoosing(false);
    }
  }

  const message = notice || (progress && describe(progress));
  if (ready && library === "available") {
    return <>
      {children}
      {message && <aside className="library-banner" role="status">
        {message}
        {(notice || progress?.phase === "failed" || progress?.phase === "empty") &&
          <button disabled={busy} onClick={choose}>重新选择文件夹</button>}
        <button aria-label="关闭导入提示" onClick={() => { setProgress(undefined); setNotice(""); }}>×</button>
      </aside>}
    </>;
  }

  return <AmbientBackground pad={{ p: 0, a: 0, d: 0 }}>
    <main className="library-welcome">
      <span className="library-wordmark">Lyra</span>
      {!ready || library === "loading" ? <p role="status">正在打开曲库…</p>
        : library === "error" ? <>
          <p role="alert">无法读取本地曲库，请检查磁盘后重试。</p>
          <button onClick={() => setLibrary("loading")}>重试</button>
        </> : <>
          <h1>从你的音乐开始</h1>
          <p>选择一个音乐文件夹，即可在本机点歌。</p>
          <button className="library-choose" disabled={busy} onClick={choose}>
            {busy ? "正在导入…" : message ? "重新选择音乐文件夹" : "选择音乐文件夹"}
          </button>
          <p role="status">{message || "支持 MP3、FLAC、WAV、M4A、OGG、AAC 和 Opus"}</p>
          <button disabled={busy} onClick={onOpenSettings}>设置</button>
        </>}
    </main>
  </AmbientBackground>;
}
