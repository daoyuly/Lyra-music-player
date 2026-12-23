import type { PAD } from "../types";
import type { ThemeSlot } from "./themeSlot";
import { THREE_CDN } from "./prepareHtml";
import { defaultSceneSpec } from "./sceneSpec";

/** Bump when the HTML / SceneSpec contract changes so cache keys invalidate. */
export const VIZ_PROMPT_VERSION = "v8-local-canvas";

export type VisualBrief = {
  title: string;
  artist: string;
  pad: PAD;
  theme: ThemeSlot;
  energy?: "low" | "mid" | "high";
  moods?: string[];
  scenes?: string[];
  oneLiner?: string;
  emotionLabels?: string[];
};

/**
 * Per-theme director notes — kept for brief context; geometry is local.
 */
export const THEME_SCENE_GUIDE: Record<ThemeSlot, string> = {
  "distant-mountain":
    "远山层峦：前景碎石草甸，中远多层山脊，雾中峰线；慢镜头微环绕。",
  "empty-court":
    "空庭：米纸色天空、青砖沙地、孤树与石灯；大留白，镜头几乎静止。",
  "night-mist":
    "夜雾湖谷：深蓝灰天空（非纯黑）、薄雾、月光与远处灯火。",
  "gentle-rain":
    "细雨山坡：湿冷灰蓝、稀疏雨丝、湿润反光；忌暴雨粒子瀑布。",
  "river-breeze":
    "河流长卷：慢波水面、两岸植被、青碧天空；沿河极轻平移感。",
  "warm-dusk":
    "暖色黄昏：紫靛→橙金渐变、低角度主光、长影与金色云絮。",
  "ink-cloud":
    "水墨云气：近灰阶、山形剪影虚实相生；忌鲜艳。",
  "still-lake":
    "静湖：大面积平静水面、远岸低矮剪影；几乎无风。",
};

/**
 * Model only retints / toggles the local landscape runtime via SceneSpec JSON.
 * Few-shot style: MUST start from the provided baseline, not invent a new world.
 */
export const VIZ_SYSTEM_PROMPT = `你是 Lyra 音乐播放器的「场景调色导演」。
宿主已经有一套本地 Three.js 风景运行时（多层山脊、水面、雾、柔光、慢镜头）。
你的工作不是写 HTML / Three.js 代码，而是输出一份 SceneSpec JSON，微调色板、雾、镜头与道具开关。

════════════════════════════════
输出合同（必须遵守）
════════════════════════════════
1. 只输出一个 JSON 对象；不要 markdown 围栏；不要解释；不要 HTML；不要代码。
2. theme 必须与 brief 中的 themeSlot 完全一致；禁止换成其它题材。
3. 颜色字段必须是 #RRGGBB 六位十六进制。
4. 从 brief 给出的 baseline SceneSpec 出发做小幅调整，不要推倒重来。
5. 保持「禅 / 空 / 虚 / 净」：克制、慢、有纵深；禁止霓虹、赛博紫、闪烁、高饱和彩虹。

════════════════════════════════
可调字段
════════════════════════════════
{
  "theme": "<与 brief 相同>",
  "palette": {
    "skyTop": "#......",
    "skyMid": "#......",
    "skyBot": "#......",
    "fog": "#......",
    "land": "#......",
    "water": "#......",
    "accent": "#......",
    "light": "#......"
  },
  "fogNear": 4..40,
  "fogFar": 30..120,
  "camera": {
    "fov": 40..55,
    "height": 1.5..12,
    "distance": 12..50,
    "lookAtY": -1..6,
    "orbitSpeed": 0.005..0.05
  },
  "terrain": { "layers": 2..4, "amplitude": 0.8..8, "roughness": 0.2..1 },
  "water": { "enabled": true|false, "opacity": 0.2..0.95, "wave": 0.01..0.25 },
  "props": {
    "moon": true|false,
    "tree": true|false,
    "lantern": true|false,
    "rain": true|false,
    "clouds": true|false
  },
  "tempo": 0.10..0.32,
  "audioGain": 0.15..0.40
}

════════════════════════════════
调色规则
════════════════════════════════
- skyTop / skyMid / skyBot 要形成柔和竖向渐变；fog 贴近 skyMid。
- 禁止纯黑天空（不要 #000000）；夜景也用深蓝灰如 #0b1220 / #1a2740。
- orbitSpeed 保持很慢（通常 ≤ 0.03）；tempo 偏安静歌更低。
- props 只开与题材相关的：夜雾可开 moon/lantern；细雨开 rain；静湖少动。
- 同一场景主色 ≤ 5 个；整体和谐。

════════════════════════════════
禁止
════════════════════════════════
- 禁止输出 HTML、JavaScript、Three.js、markdown。
- 禁止发明新字段或新 theme。
- 禁止把场景改成城市、太空、俱乐部、抽象隧道。`;

export function buildVisualUserPrompt(brief: VisualBrief): string {
  const labels = (brief.emotionLabels ?? []).filter(Boolean).join("、") || "未命名";
  const moods = (brief.moods ?? []).filter(Boolean).join("、") || "无";
  const scenes = (brief.scenes ?? []).filter(Boolean).join("、") || "无";
  const energy = brief.energy ?? "mid";
  const one = brief.oneLiner?.trim() || "无";
  const guide = THEME_SCENE_GUIDE[brief.theme];
  const baseline = defaultSceneSpec(brief.theme, brief.pad, energy);
  const tempoHint =
    energy === "low" ? "偏静：tempo 靠近 0.12～0.16，orbitSpeed 更慢" :
    energy === "high" ? "可略活跃但仍须慢：tempo ≤ 0.28，audioGain ≤ 0.35" :
    "中速克制：tempo 约 0.18～0.24";

  return [
    `歌名: ${brief.title || "未知"}`,
    `艺术家: ${brief.artist || "未知"}`,
    `themeSlot: ${brief.theme}`,
    `场景指南: ${guide}`,
    `情绪标签: ${labels}`,
    `PAD: p=${brief.pad.p.toFixed(2)} a=${brief.pad.a.toFixed(2)} d=${brief.pad.d.toFixed(2)}`,
    `能量: ${energy}（${tempoHint}）`,
    `心情关键词: ${moods}`,
    `场景关键词: ${scenes}`,
    `一句话气质: ${one}`,
    "",
    "baseline SceneSpec（以此为起点微调，不要重写结构）：",
    JSON.stringify(baseline, null, 2),
    "",
    "请只输出微调后的完整 SceneSpec JSON。",
  ].join("\n");
}

// Re-export for callers that imported THREE_CDN from prompt before.
export { THREE_CDN };
