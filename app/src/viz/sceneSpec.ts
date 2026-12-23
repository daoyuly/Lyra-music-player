import type { PAD } from "../types";
import type { ThemeSlot } from "./themeSlot";

/** LLM fills / tweaks this; geometry lives in the local runtime. */
export type SceneSpec = {
  theme: ThemeSlot;
  palette: {
    skyTop: string;
    skyMid: string;
    skyBot: string;
    fog: string;
    land: string;
    water: string;
    accent: string;
    light: string;
  };
  fogNear: number;
  fogFar: number;
  camera: {
    fov: number;
    height: number;
    distance: number;
    lookAtY: number;
    orbitSpeed: number;
  };
  terrain: {
    layers: number;
    amplitude: number;
    roughness: number;
  };
  water: {
    enabled: boolean;
    opacity: number;
    wave: number;
  };
  props: {
    moon: boolean;
    tree: boolean;
    lantern: boolean;
    rain: boolean;
    clouds: boolean;
  };
  /** Animation time scale, ~0.12–0.30 */
  tempo: number;
  /** Spectrum gain before smoothing, ~0.2–0.35 */
  audioGain: number;
};

const HEX = /^#([0-9a-fA-F]{6})$/;

function clamp(n: number, lo: number, hi: number): number {
  if (!Number.isFinite(n)) return lo;
  return Math.min(hi, Math.max(lo, n));
}

function hex(value: unknown, fallback: string): string {
  if (typeof value === "string" && HEX.test(value.trim())) return value.trim();
  return fallback;
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

/** Theme defaults — the “beautiful skeleton” the model may retint, not rewrite. */
export function defaultSceneSpec(
  theme: ThemeSlot,
  pad: PAD,
  energy: "low" | "mid" | "high" = "mid",
): SceneSpec {
  const tempo =
    energy === "low" ? 0.14 : energy === "high" ? 0.26 : 0.2;
  const audioGain =
    energy === "low" ? 0.22 : energy === "high" ? 0.34 : 0.28;

  const baseCamera = {
    fov: 48,
    height: 4.2,
    distance: 28,
    lookAtY: 1.2,
    orbitSpeed: 0.028,
  };

  switch (theme) {
    case "night-mist":
      return {
        theme,
        palette: {
          skyTop: "#0b1220",
          skyMid: "#1a2740",
          skyBot: "#2a3548",
          fog: "#1a2740",
          land: "#121820",
          water: "#1a2838",
          accent: "#b4c8e6",
          light: "#d8e4ff",
        },
        fogNear: 12,
        fogFar: 70,
        camera: { ...baseCamera, height: 3.6, distance: 26, orbitSpeed: 0.018 },
        terrain: { layers: 3, amplitude: 4.2, roughness: 0.7 },
        water: { enabled: true, opacity: 0.72, wave: 0.08 },
        props: { moon: true, tree: false, lantern: true, rain: false, clouds: true },
        tempo,
        audioGain,
      };
    case "gentle-rain":
      return {
        theme,
        palette: {
          skyTop: "#3a4555",
          skyMid: "#5a6878",
          skyBot: "#7a8794",
          fog: "#5a6878",
          land: "#2a3340",
          water: "#3a4858",
          accent: "#d2dce6",
          light: "#c8d0d8",
        },
        fogNear: 8,
        fogFar: 55,
        camera: { ...baseCamera, height: 3.8, distance: 24, orbitSpeed: 0.016 },
        terrain: { layers: 3, amplitude: 3.4, roughness: 0.85 },
        water: { enabled: true, opacity: 0.65, wave: 0.12 },
        props: { moon: false, tree: true, lantern: false, rain: true, clouds: true },
        tempo: Math.min(tempo, 0.18),
        audioGain,
      };
    case "warm-dusk":
      return {
        theme,
        palette: {
          skyTop: "#2a1840",
          skyMid: "#c45a2e",
          skyBot: "#e8a060",
          fog: "#c45a2e",
          land: "#3a2818",
          water: "#4a3020",
          accent: "#ffc88c",
          light: "#ffb070",
        },
        fogNear: 14,
        fogFar: 75,
        camera: { ...baseCamera, height: 4.8, distance: 30, lookAtY: 0.8, orbitSpeed: 0.022 },
        terrain: { layers: 4, amplitude: 5.0, roughness: 0.65 },
        water: { enabled: true, opacity: 0.55, wave: 0.06 },
        props: { moon: false, tree: true, lantern: false, rain: false, clouds: true },
        tempo,
        audioGain,
      };
    case "ink-cloud":
      return {
        theme,
        palette: {
          skyTop: "#121214",
          skyMid: "#2a2a30",
          skyBot: "#4a4a52",
          fog: "#2a2a30",
          land: "#1a1a1e",
          water: "#222228",
          accent: "#c8c8d2",
          light: "#d0d0d8",
        },
        fogNear: 6,
        fogFar: 48,
        camera: { ...baseCamera, height: 5.2, distance: 32, orbitSpeed: 0.014 },
        terrain: { layers: 4, amplitude: 5.5, roughness: 0.9 },
        water: { enabled: false, opacity: 0.4, wave: 0.04 },
        props: { moon: false, tree: false, lantern: false, rain: false, clouds: true },
        tempo: Math.min(tempo, 0.16),
        audioGain: Math.min(audioGain, 0.26),
      };
    case "still-lake":
      return {
        theme,
        palette: {
          skyTop: "#1a3040",
          skyMid: "#3a6070",
          skyBot: "#6a9aaa",
          fog: "#3a6070",
          land: "#1a2830",
          water: "#2a5060",
          accent: "#b4dce6",
          light: "#e0f0f8",
        },
        fogNear: 16,
        fogFar: 80,
        camera: { ...baseCamera, height: 3.2, distance: 26, lookAtY: 0.4, orbitSpeed: 0.012 },
        terrain: { layers: 2, amplitude: 2.4, roughness: 0.5 },
        water: { enabled: true, opacity: 0.85, wave: 0.035 },
        props: { moon: false, tree: true, lantern: false, rain: false, clouds: false },
        tempo: Math.min(tempo, 0.15),
        audioGain: Math.min(audioGain, 0.24),
      };
    case "river-breeze":
      return {
        theme,
        palette: {
          skyTop: "#204050",
          skyMid: "#4a8090",
          skyBot: "#80b0a0",
          fog: "#4a8090",
          land: "#243830",
          water: "#2a5860",
          accent: "#bee6d2",
          light: "#e8fff0",
        },
        fogNear: 12,
        fogFar: 68,
        camera: { ...baseCamera, height: 4.0, distance: 28, orbitSpeed: 0.03 },
        terrain: { layers: 3, amplitude: 3.6, roughness: 0.7 },
        water: { enabled: true, opacity: 0.7, wave: 0.14 },
        props: { moon: false, tree: true, lantern: false, rain: false, clouds: true },
        tempo,
        audioGain,
      };
    case "empty-court":
      return {
        theme,
        palette: {
          skyTop: "#c8b8a0",
          skyMid: "#e0d4c0",
          skyBot: "#f0e8d8",
          fog: "#e0d4c0",
          land: "#8a7a68",
          water: "#9a8a78",
          accent: "#50463c",
          light: "#fff4e0",
        },
        fogNear: 10,
        fogFar: 60,
        camera: { ...baseCamera, height: 3.0, distance: 18, lookAtY: 1.0, fov: 45, orbitSpeed: 0.01 },
        terrain: { layers: 2, amplitude: 1.2, roughness: 0.4 },
        water: { enabled: false, opacity: 0.3, wave: 0.02 },
        props: { moon: false, tree: true, lantern: true, rain: false, clouds: false },
        tempo: Math.min(tempo, 0.14),
        audioGain: Math.min(audioGain, 0.22),
      };
    case "distant-mountain":
    default: {
      const warm = pad.p > 0;
      return {
        theme: "distant-mountain",
        palette: warm
          ? {
              skyTop: "#6a90b8",
              skyMid: "#b8c8d8",
              skyBot: "#e8e0d0",
              fog: "#b8c8d8",
              land: "#4a5848",
              water: "#5a7080",
              accent: "#ffffff",
              light: "#fff5e8",
            }
          : {
              skyTop: "#3a4a60",
              skyMid: "#6a7a90",
              skyBot: "#a0a8b0",
              fog: "#6a7a90",
              land: "#2a3038",
              water: "#3a4850",
              accent: "#c8d2dc",
              light: "#e8eef4",
            },
        fogNear: 14,
        fogFar: 78,
        camera: { ...baseCamera, height: 5.0, distance: 34, orbitSpeed: 0.024 },
        terrain: { layers: 4, amplitude: 5.8, roughness: 0.75 },
        water: { enabled: true, opacity: 0.5, wave: 0.07 },
        props: { moon: false, tree: false, lantern: false, rain: false, clouds: true },
        tempo,
        audioGain,
      };
    }
  }
}

/**
 * Merge a partial / LLM JSON object onto theme defaults.
 * Forces `theme` to the locally chosen slot.
 */
export function mergeSceneSpec(
  theme: ThemeSlot,
  pad: PAD,
  partial: unknown,
  energy: "low" | "mid" | "high" = "mid",
): SceneSpec {
  const base = defaultSceneSpec(theme, pad, energy);
  if (!partial || typeof partial !== "object") return base;
  const p = partial as Record<string, unknown>;

  const paletteIn = (p.palette && typeof p.palette === "object"
    ? (p.palette as Record<string, unknown>)
    : {}) as Record<string, unknown>;
  const cameraIn = (p.camera && typeof p.camera === "object"
    ? (p.camera as Record<string, unknown>)
    : {}) as Record<string, unknown>;
  const terrainIn = (p.terrain && typeof p.terrain === "object"
    ? (p.terrain as Record<string, unknown>)
    : {}) as Record<string, unknown>;
  const waterIn = (p.water && typeof p.water === "object"
    ? (p.water as Record<string, unknown>)
    : {}) as Record<string, unknown>;
  const propsIn = (p.props && typeof p.props === "object"
    ? (p.props as Record<string, unknown>)
    : {}) as Record<string, unknown>;

  return {
    theme,
    palette: {
      skyTop: hex(paletteIn.skyTop, base.palette.skyTop),
      skyMid: hex(paletteIn.skyMid, base.palette.skyMid),
      skyBot: hex(paletteIn.skyBot, base.palette.skyBot),
      fog: hex(paletteIn.fog, base.palette.fog),
      land: hex(paletteIn.land, base.palette.land),
      water: hex(paletteIn.water, base.palette.water),
      accent: hex(paletteIn.accent, base.palette.accent),
      light: hex(paletteIn.light, base.palette.light),
    },
    fogNear: clamp(Number(p.fogNear ?? base.fogNear), 4, 40),
    fogFar: clamp(Number(p.fogFar ?? base.fogFar), 30, 120),
    camera: {
      fov: clamp(Number(cameraIn.fov ?? base.camera.fov), 40, 55),
      height: clamp(Number(cameraIn.height ?? base.camera.height), 1.5, 12),
      distance: clamp(Number(cameraIn.distance ?? base.camera.distance), 12, 50),
      lookAtY: clamp(Number(cameraIn.lookAtY ?? base.camera.lookAtY), -1, 6),
      orbitSpeed: clamp(Number(cameraIn.orbitSpeed ?? base.camera.orbitSpeed), 0.005, 0.05),
    },
    terrain: {
      layers: Math.round(clamp(Number(terrainIn.layers ?? base.terrain.layers), 2, 4)),
      amplitude: clamp(Number(terrainIn.amplitude ?? base.terrain.amplitude), 0.8, 8),
      roughness: clamp(Number(terrainIn.roughness ?? base.terrain.roughness), 0.2, 1),
    },
    water: {
      enabled: bool(waterIn.enabled, base.water.enabled),
      opacity: clamp(Number(waterIn.opacity ?? base.water.opacity), 0.2, 0.95),
      wave: clamp(Number(waterIn.wave ?? base.water.wave), 0.01, 0.25),
    },
    props: {
      moon: bool(propsIn.moon, base.props.moon),
      tree: bool(propsIn.tree, base.props.tree),
      lantern: bool(propsIn.lantern, base.props.lantern),
      rain: bool(propsIn.rain, base.props.rain),
      clouds: bool(propsIn.clouds, base.props.clouds),
    },
    tempo: clamp(Number(p.tempo ?? base.tempo), 0.1, 0.32),
    audioGain: clamp(Number(p.audioGain ?? base.audioGain), 0.15, 0.4),
  };
}

/** Pull a JSON object from model output (raw or fenced). */
export function extractJsonObject(raw: string): unknown | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = (fenced ? fenced[1] : trimmed).trim();

  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) return null;

  try {
    return JSON.parse(body.slice(start, end + 1));
  } catch {
    return null;
  }
}

export function parseSceneSpec(
  raw: string,
  theme: ThemeSlot,
  pad: PAD,
  energy: "low" | "mid" | "high" = "mid",
): SceneSpec | null {
  const obj = extractJsonObject(raw);
  if (!obj) return null;
  return mergeSceneSpec(theme, pad, obj, energy);
}
