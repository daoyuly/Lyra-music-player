import type { LibraryFeatures } from "../db/repo/libraryFeaturesRepo";
import type { TrackProfile } from "../db/repo/trackProfilesRepo";
import type { RankedCandidate } from "../turn/recommendationPolicy";
import { getSceneEvidence, normalizeScenes, type SceneKey } from "./sceneTaxonomy";

const NEIGHBORS: Record<SceneKey, readonly SceneKey[]> = {
  雨天: ["深夜", "专注"],
  深夜: ["雨天", "专注"],
  专注: ["深夜", "雨天"],
  驾驶: ["运动"],
  运动: ["驾驶"],
};
const CALM = new Set<SceneKey>(["雨天", "深夜", "专注"]);

export function assessCandidateScene(
  requested: readonly SceneKey[],
  profile?: TrackProfile,
  features?: LibraryFeatures,
): Pick<RankedCandidate, "scene" | "evidence"> {
  if (!requested.length) return { scene: "unrestricted" };
  const evidence = getSceneEvidence(requested, profile, features);
  if (evidence.every((e) => e.source === "annotation")) {
    return { scene: "exact", evidence: `DJ 场景标签：${requested.join(" / ")}` };
  }

  const labels = normalizeScenes(profile?.scenes);
  const calmRequest = requested.every((scene) => CALM.has(scene));
  const explicitActivityConflict = calmRequest && labels.includes("运动") &&
    !labels.some((scene) => CALM.has(scene));
  const acoustic = features?.acoustics;
  const energeticPulse = (features?.energy ?? 0) >= 0.3 &&
    (acoustic?.rhythm_bpm ?? 0) >= 125 && (acoustic?.rhythm_strength ?? 0) >= 0.55;
  if (explicitActivityConflict || (calmRequest && energeticPulse)) {
    return { scene: "conflict", evidence: "运动标签或强节奏与安静场景冲突" };
  }

  const calmFit = getSceneEvidence(["深夜", "专注"], null, features).some((e) => e.source === "weak");
  const hasAudioSupport = evidence.every((e) => e.source !== "unknown" || (e.scene === "雨天" && calmFit));
  const compatibleLabels = labels.length > 0 && requested.every((scene) =>
    labels.includes(scene) || NEIGHBORS[scene].some((neighbor) => labels.includes(neighbor)),
  );
  if (compatibleLabels) {
    const support = hasAudioSupport ? "，声学特征相容" : "";
    return { scene: "nearby", evidence: `相近场景标签：${labels.join(" / ")}${support}` };
  }
  if (hasAudioSupport) {
    return { scene: "acoustic", evidence: "节奏和能量相容；不等于已确认场景标签" };
  }
  if (requested.every((scene) => scene === "运动") && labels.length > 0 && labels.every((scene) => CALM.has(scene))) {
    return { scene: "conflict", evidence: "只有安静场景标签，且没有运动节奏证据" };
  }
  return { scene: "unknown", evidence: "场景证据不足" };
}
