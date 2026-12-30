import { isWindows } from "../lib/platform";
// HelpOverlay — /help modal. First-person voice: 面向用户默认「我」。
// Opened by the /help slash command in HomeView.
import { useEffect } from "react";

export type HelpOverlayProps = {
  open: boolean;
  onClose: () => void;
};

export function HelpOverlay({ open, onClose }: HelpOverlayProps) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <>
      <div
        data-testid="help-backdrop"
        onClick={onClose}
        style={{
          position: "fixed",
          inset: 0,
          background: "rgba(0,0,0,0.35)",
          zIndex: 9998,
        }}
      />
      <div
        role="dialog"
        aria-label="Help"
        data-testid="help-overlay"
        className="settings-modal"
        style={{ maxWidth: 520, maxHeight: "80vh", overflowY: "auto" }}
      >
        <h2>与我相处的方式</h2>

        <section>
          <h3 style={sectionTitle}>我是谁</h3>
          <p style={para}>我是 Lyra，从你的本地曲库里选歌。离线听歌无需 API 密钥。</p>
          <p style={hint}>0.1.0 · {isWindows() ? "构建目标 Windows 10 / 11 x64" : "Apple Silicon · 构建目标 macOS 14.0 及以上，最低版本待实测。"}</p>
        </section>

        <section>
          <h3 style={sectionTitle}>怎么和我说话</h3>
          <p style={para}>
            首次打开时点「选择音乐文件夹」，选一个含有本地音乐的目录。
            看到「可以点歌了」就能输入「来首歌」并按回车，无需等待后台分析。
            想换歌时说「换一首」，想再听时说「再来一遍」。
          </p>
          <p style={para}>要更换曲库，打开设置，点「选择音乐文件夹」，选好后点{isWindows() ? "「保存」" : " Save"}。</p>
        </section>

        <section>
          {isWindows() && <p style={para}>底部可播放、暂停、重播和换歌。顶部「曲库」可查看歌曲，切换音乐文件夹请打开「设置」。</p>}
          <h3 style={sectionTitle}>命令</h3>
          <ul style={list}>
            <li><code>/help</code> 打开这份说明，按 Esc 关闭</li>
            <li><code>/settings</code> 或 <kbd>{isWindows() ? "Ctrl+=" : "⌘="}</kbd> 打开设置</li>
            <li><code>/reload-musics</code> 重新扫描已保存的目录</li>
            <li><code>/explorer</code> 或 <kbd>{isWindows() ? "Ctrl+Shift+D" : "⌘⇧D"}</kbd> 打开数据浏览器，选「收听汇总」查看本地统计</li>
            <li><code>/stats</code> 查看模型用量</li>
            <li><code>/week</code> 查看周信，生成新信需授权周信</li>
            <li><code>/show 题目</code> 配置模型并授权节目后开始，<code>/show off</code> 结束。语音播报单独授权</li>
          </ul>
          <p style={hint}>
            <kbd>{isWindows() ? "Ctrl+Shift+E" : "⌘⇧E"}</kbd> 路线图 · <kbd>{isWindows() ? "Ctrl+Shift+R" : "⌘⇧R"}</kbd> 反思（需授权） ·
            <kbd>Space</kbd> 暂停或继续播放（请先移出输入框）
          </p>
        </section>

        <section>
          <h3 style={sectionTitle}>数据在哪里</h3>
          <p style={para}>曲库索引、播放记录和收听汇总保存在本机。云端功能默认关闭，已有密钥也需要逐项授权。</p>
          <p style={para}>
            在设置中展开「云端授权与费用」，可查看服务商、发送内容与费用。
            授权后，推荐语可能发送点歌文字和曲目信息，导入时可能发送歌词，
            定时反思和周信可能发送对话、收听记录及记忆。语音会发送朗读文字，天气会发送坐标。
          </p>
          <p style={para}>取消勾选立即关闭对应功能，无需点{isWindows() ? "「保存」" : " Save"}。已发送的内容无法收回，本地音乐可以继续播放。</p>
        </section>

        <div className="settings-actions">
          <button onClick={onClose} data-testid="help-close">好</button>
        </div>
      </div>
    </>
  );
}

const sectionTitle: React.CSSProperties = {
  fontSize: "0.95rem",
  fontWeight: 500,
  letterSpacing: "0.05em",
  opacity: 0.85,
  margin: "0.5rem 0 0.4rem",
};

const para: React.CSSProperties = {
  margin: "0.35rem 0",
  fontSize: "0.9rem",
  lineHeight: 1.65,
  opacity: 0.88,
};

const list: React.CSSProperties = {
  margin: "0.35rem 0 0.35rem 1.1rem",
  padding: 0,
  fontSize: "0.9rem",
  lineHeight: 1.7,
  opacity: 0.88,
};

const hint: React.CSSProperties = {
  margin: "0.5rem 0 0",
  fontSize: "0.8rem",
  opacity: 0.6,
};
