import { describe, expect, it } from "vitest";
import { inferLocalEmotion } from "./localEmotion";

const base = { p: 0.15, a: 0.05, d: -0.1 };

describe("inferLocalEmotion", () => {
  it.each(["", "换一首", "播放《快乐崇拜》", "我并不开心", "没那么累", "不要放欢快的歌", "我不想跑步", "快点放歌", "积累了不少歌"])("keeps the baseline for %s", text => {
    expect(inferLocalEmotion(text, base)).toMatchObject({ pad: base, labels: [], confidence: 0.2 });
  });

  it("maps clear emotional cues and keeps the last correction", () => {
    expect(inferLocalEmotion("最近有点累", base).pad.a).toBeLessThan(0);
    expect(inferLocalEmotion("太开心了！", base).pad.p).toBeGreaterThan(0);
    expect(inferLocalEmotion("不是难过，就是有点焦虑", base).labels).toEqual(["焦虑"]);
    expect(inferLocalEmotion("昨天很开心，今天有点低落", base).pad.p).toBeLessThan(0);
  });

  it("preserves mood while following explicit listening energy", () => {
    const result = inferLocalEmotion("心情不好，想跑步提神", base);
    expect(result.pad.p).toBeLessThan(0);
    expect(result.pad.a).toBeGreaterThan(0);
    expect(inferLocalEmotion("工作时听的音乐", base).pad).toEqual({ ...base, a: -0.2 });
    expect(inferLocalEmotion("别来快一点的，换首舒缓的", base).labels).toEqual(["想放松"]);
    expect(base.a).toBe(0.05);
  });
});
