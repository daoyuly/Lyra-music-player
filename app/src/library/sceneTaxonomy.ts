import type { LibraryFeatures } from "../db/repo/libraryFeaturesRepo";
import type { TrackProfile } from "../db/repo/trackProfilesRepo";
import { AUDIO_ANALYSIS_VERSION } from "./extractFeatures";

export const SCENE_KEYS = ["雨天", "深夜", "专注", "驾驶", "运动"] as const;
export type SceneKey = (typeof SCENE_KEYS)[number];
export type SceneEvidence = {
  scene: SceneKey;
  source: "annotation" | "weak" | "unknown";
};

const SCENE_ALIASES: Record<SceneKey, RegExp> = {
  雨天: /雨天|下雨|雨中|雨季|雨日|\brain(?:y)?(?: day)?\b/i,
  深夜: /深夜|夜[里裡裏]|半夜|凌晨|失眠|\b(?:late[ -]?night|midnight|insomnia)\b/i,
  专注: /[专專]注|工作|[学學][习習]|自[习習]|[阅閱][读讀]|\b(?:focus(?:ed)?|work|study|reading)\b/i,
  驾驶: /[开開]車|开车|[驾駕][驶駛]|自[驾駕]|公路|\b(?:(?:night )?driv(?:e|ing)|road[ -]trip)\b/i,
  运动: /[运運][动動]|跑步|健身|[锻鍛][炼鍊]|\b(?:workout|exercise|gym|running)\b/i,
};
const RAIN_NIGHT = /雨夜|雨中深夜|\b(?:rainy night|rain at night)\b/i;
const exact = (re: RegExp) => new RegExp(`^(?:${re.source})$`, re.flags);
const RAIN_NIGHT_LABEL = exact(RAIN_NIGHT);
const SCENE_LABELS = SCENE_KEYS.map((scene) => [scene, exact(SCENE_ALIASES[scene])] as const);

/** Match scene words in a listening request, including compound contexts. */
export function extractIntentScenes(text: string): SceneKey[] {
  const rainNight = RAIN_NIGHT.test(text);
  return SCENE_KEYS.filter((scene) =>
    SCENE_ALIASES[scene].test(text) || (rainNight && (scene === "雨天" || scene === "深夜")),
  );
}

/** Normalize individual legacy/model labels; free-form text is not an annotation. */
export function normalizeScenes(labels: readonly string[] | null | undefined): SceneKey[] {
  const found = new Set<SceneKey>();
  for (const raw of labels ?? []) {
    if (typeof raw !== "string") continue;
    const label = raw.normalize("NFKC").trim();
    if (RAIN_NIGHT_LABEL.test(label)) {
      found.add("雨天");
      found.add("深夜");
    } else {
      for (const [scene, re] of SCENE_LABELS) if (re.test(label)) found.add(scene);
    }
  }
  return [...found];
}

/** Per-requested-scene evidence; unknown is neither a hit nor a veto. */
export function getSceneEvidence(
  scenes: readonly SceneKey[],
  profile?: TrackProfile | null,
  features?: LibraryFeatures | null,
): SceneEvidence[] {
  const annotated = new Set(normalizeScenes(profile?.scenes));
  const audio = features?.analysis_version === AUDIO_ANALYSIS_VERSION ? features.acoustics : null;
  const energy = features?.energy ?? null;
  const bpm = audio?.rhythm_bpm ?? null;
  const pulse = bpm !== null && (audio?.rhythm_strength ?? 0) >= 0.45;
  const dynamics = audio?.dynamic_range ?? null;
  const stable = dynamics !== null && dynamics <= 0.45;
  return scenes.map((scene) => {
    if (annotated.has(scene)) return { scene, source: "annotation" };
    if (!audio || audio.coverage === "missing" || energy === null || energy <= 0) {
      return { scene, source: "unknown" };
    }
    // Audio can suggest a pace/energy fit, but cannot establish a rain theme or mood.
    const weak =
      (scene === "运动" && pulse && bpm >= 120 && energy >= 0.2) ||
      (scene === "驾驶" && pulse && bpm >= 85 && energy >= 0.12) ||
      (scene === "专注" && stable && energy <= 0.23 && (!pulse || bpm <= 115)) ||
      (scene === "深夜" && stable && energy <= 0.18 && (!pulse || bpm <= 100));
    return { scene, source: weak ? "weak" : "unknown" };
  });
}
