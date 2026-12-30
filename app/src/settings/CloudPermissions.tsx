import { isWindows } from "../lib/platform";
import { useState, useSyncExternalStore } from "react";
import { isAllowed, setAllowed, subscribeConsent, type CloudScope } from "../privacy/consent";

const companion = "Anthropic 或智谱";
const disclosures: [CloudScope, string, string, string][] = [
  ["caption", "推荐语", companion, "本次点歌文字、歌名（缺失时用文件名）、歌手、风格与推荐依据"],
  ["dj", "DJ 标签", "智谱或 DeepSeek", "导入和补全时逐曲发送曲目信息、声音特征和歌词片段"],
  ["embedding", "歌词向量", "选定的智谱或 OpenAI", "从音频中提取的歌词文本和检索词"],
  ["show", "节目", "Anthropic、智谱或 DeepSeek", "话题、嘉宾、对话、情绪、环境摘要、个人画像与记忆、候选歌曲资料和节目内容"],
  ["reflect", "反思", companion, "近期对话、收听与交互反馈、感知记录和个人记忆"],
  ["weekly", "周信", companion, "一周对话、播放记录、歌曲、重要时刻和个人画像"],
  ["voice", "语音播报", "智谱，必要时使用系统朗读", "要朗读的文字和音色，包括节目和通知"],
  ["proactive", "主动推荐", companion, "个人记忆、情绪、近期互动、收听偏好和候选歌曲资料"],
  ["weather", "天气", "Open-Meteo", "手填或系统定位的经纬度，需同时开启天气感知。无需模型密钥"],
];

function Permission({ item: [scope, title, provider, fields] }: { item: typeof disclosures[number] }) {
  const enabled = useSyncExternalStore(subscribeConsent, () => isAllowed(scope));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  return <label style={{ display: "block", margin: "12px 0", lineHeight: 1.55 }}>
    <input type="checkbox" aria-label={title} checked={enabled} disabled={busy}
      onChange={event => {
        setBusy(true);
        setError(false);
        void setAllowed(scope, event.target.checked).catch(() => setError(true)).finally(() => setBusy(false));
      }} /> <strong>{title}</strong> · {scope === "voice" && isWindows() ? "智谱" : provider}
    <small style={{ display: "block", paddingLeft: 22 }}>{fields}</small>
    {error && <span role="alert">授权变更未能完整保存，请重试。</span>}
  </label>;
}

export function CloudPermissions() {
  return <details style={{ marginBottom: 18 }}>
    <summary style={{ cursor: "pointer" }}>云端授权与费用</summary>
    <p>本地听歌无需授权。勾选即同意发送下列内容，取消勾选即可关闭，立即生效。已发出的内容无法收回。</p>
    <p>模型与语音按你配置的服务商账户计费，批量导入可能多次调用。{isWindows() ? "天气不使用模型额度。" : "系统朗读和天气不使用模型额度。"}新增密钥后请重启。</p>
    {disclosures.map(item => <Permission key={item[0]} item={item} />)}
    <small>此版本暂不开放其他云端功能，包括模型感知、工程助手和可视化生成。</small>
  </details>;
}
