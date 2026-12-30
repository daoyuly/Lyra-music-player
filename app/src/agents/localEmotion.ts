import type { CurrentEmotion, PAD } from "../types";

// Direct cues mirror the PAD examples in prompts/emotion. Activity and tempo
// requests only adjust energy, without guessing how happy the listener is.
const moods: [RegExp, string, PAD][] = [
  [/疲惫|疲倦|疲劳|心累|(?<!积)累(?!积|计|加|赘)|没睡好|困了|犯困/g, "疲惫", { p: -0.3, a: -0.4, d: -0.3 }],
  [/难过|伤心|低落|悲伤|失落|沮丧|孤独|心情差|心情不好/g, "低落", { p: -0.5, a: -0.3, d: -0.3 }],
  [/想哭|哭了/g, "想哭", { p: -0.6, a: 0.3, d: -0.4 }],
  [/焦虑|紧张|烦躁|心烦|烦恼|有点烦|失眠|睡不着|压力大/g, "焦虑", { p: -0.3, a: 0.4, d: -0.3 }],
  [/生气|愤怒|气死/g, "生气", { p: -0.55, a: 0.65, d: 0.1 }],
  [/高兴|开心|快乐|兴奋|心情好|太爽/g, "开心", { p: 0.65, a: 0.5, d: 0.4 }],
  [/平静|心安|安心|惬意/g, "平静", { p: 0.35, a: -0.3, d: 0.2 }],
];
const energy: [RegExp, string, number][] = [
  [/安静|舒缓|放松|放空|慢点|慢一[点些]|更慢|轻柔|柔和|轻缓/g, "想放松", -0.5],
  [/助眠|睡前|入睡|睡觉/g, "想休息", -0.75],
  [/专注|工作|学习|阅读|看书|写代码/g, "专注", -0.2],
  [/运动|健身|跑步|锻炼/g, "运动", 0.65],
  [/热闹|欢快|动感|快点(?!放|播|来|换)|快一[点些]|更快|提神|振奋|燃一点|嗨一点/g, "想提神", 0.55],
];

function lastCue<T>(text: string, rules: [RegExp, string, T][]) {
  let cue: { index: number; label: string; value: T } | undefined;
  for (const [pattern, label, value] of rules) {
    for (const match of text.matchAll(pattern)) {
      const index = match.index!;
      if (cue && cue.index >= index) continue;
      const prefix = text.slice(Math.max(0, index - 10), index);
      if (/(?:不|没|别|无)(?:是|要|想|再|有|很|太|那么|怎么|听|放|来|感到|觉得|一点|点|首|歌)*$/.test(prefix)) continue;
      cue = { index, label, value };
    }
  }
  return cue;
}

export function inferLocalEmotion(text: string, baseline: PAD): CurrentEmotion {
  const request = text.normalize("NFKC").replace(/《[^》]*》/g, "，").replace(/\s+/g, "");
  const mood = lastCue(request, moods);
  const activity = lastCue(request, energy);
  const pad = { ...(mood?.value ?? baseline) };
  if (activity) pad.a = activity.value;
  return {
    pad,
    labels: [mood?.label, activity?.label].filter((s): s is string => !!s),
    confidence: mood ? 0.7 : activity ? 0.5 : 0.2,
    source: "emotion-agent-inferred",
  };
}
