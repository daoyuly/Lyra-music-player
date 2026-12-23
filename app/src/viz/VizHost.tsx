import { useEffect, useRef } from "react";
import type { VizStatus } from "../home/a2ui/protocol";
import type { SceneSpec } from "./sceneSpec";

export type VizHostProps = {
  /** @deprecated Ignored. */
  html?: string;
  spec?: SceneSpec | null;
  status?: VizStatus;
  playing?: boolean;
};

type AudioBands = { low: number; mid: number; high: number; pulse: number };

function hexToRgba(hex: string, alpha: number): string {
  const h = hex.replace("#", "");
  if (h.length !== 6) return `rgba(180,200,220,${alpha})`;
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  return `rgba(${r},${g},${b},${alpha})`;
}

/** Time-based envelope. No Tauri invoke — polling IPC was leaking WKWebView. */
function ambientBands(now: number, playing: boolean, tempo: number): AudioBands {
  const t = now * 0.001 * Math.max(0.08, tempo) * 6;
  const energy = playing ? 1 : 0.42;
  const breath = 0.5 + 0.5 * Math.sin(t * 0.55);
  return {
    low: energy * (0.22 + 0.18 * breath),
    mid: energy * (0.18 + 0.14 * Math.sin(t * 0.37 + 1.1)),
    high: energy * (0.12 + 0.1 * Math.sin(t * 0.81 + 0.4)),
    pulse: playing ? Math.max(0, Math.sin(t * 1.7)) * 0.28 : 0,
  };
}

/**
 * Main-document Canvas2D landscape (no iframe / WebGL / three.js).
 * One rAF loop for the host lifetime while a spec exists; song changes only
 * update specRef. Spectrum IPC is not used.
 */
export function VizHost({
  spec = null,
  status = "idle",
  playing = false,
}: VizHostProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const specRef = useRef(spec);
  const playingRef = useRef(playing);
  specRef.current = spec;
  playingRef.current = playing;

  const active = !!spec;

  useEffect(() => {
    if (!active) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext("2d", { alpha: false });
    } catch {
      ctx = null;
    }
    if (!ctx) return;

    let alive = true;
    let raf = 0;
    let w = 0;
    let h = 0;
    let t0 = performance.now();
    let lastFrame = 0;
    const smooth: AudioBands = { low: 0, mid: 0, high: 0, pulse: 0 };
    const minFrameMs = 40;
    let skyGrad: CanvasGradient | null = null;
    let waterGrad: CanvasGradient | null = null;
    let gradKey = "";
    let painted = false;

    const resize = () => {
      const parent = canvas.parentElement;
      const nextW = Math.max(
        parent?.clientWidth || 0,
        canvas.clientWidth || 0,
        window.innerWidth || 0,
      );
      const nextH = Math.max(
        parent?.clientHeight || 0,
        canvas.clientHeight || 0,
        window.innerHeight || 0,
      );
      if (nextW < 2 || nextH < 2) return;
      if (nextW === w && nextH === h && canvas.width === nextW && canvas.height === nextH) {
        return;
      }
      w = nextW;
      h = nextH;
      // DPR 1: high-DPI backing stores were a crash/memory contributor.
      canvas.width = Math.max(1, Math.floor(w));
      canvas.height = Math.max(1, Math.floor(h));
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      skyGrad = null;
      waterGrad = null;
      gradKey = "";
    };

    const lerp = (a: number, b: number, k: number) => a + (b - a) * k;

    const mountainPath = (baseY: number, amp: number, seed: number) => {
      ctx.beginPath();
      ctx.moveTo(0, h);
      ctx.lineTo(0, baseY);
      for (let x = 0; x <= w; x += 18) {
        const n =
          Math.sin(x * 0.01 + seed) * amp +
          Math.sin(x * 0.023 + seed * 1.7) * amp * 0.45;
        ctx.lineTo(x, baseY - n);
      }
      ctx.lineTo(w, h);
      ctx.closePath();
    };

    const ensureGradients = (s: SceneSpec) => {
      const key = `${s.palette.skyTop}|${s.palette.skyMid}|${s.palette.skyBot}|${s.palette.accent}|${s.palette.water}|${h}`;
      if (key === gradKey && skyGrad) return;
      gradKey = key;
      const g = ctx.createLinearGradient(0, 0, 0, h);
      g.addColorStop(0, s.palette.skyTop);
      g.addColorStop(0.45, s.palette.skyMid);
      g.addColorStop(1, s.palette.skyBot);
      skyGrad = g;
      const waterTop = h * 0.76;
      const wg = ctx.createLinearGradient(0, waterTop, 0, h);
      wg.addColorStop(0, hexToRgba(s.palette.accent, 0.35));
      wg.addColorStop(1, s.palette.water);
      waterGrad = wg;
    };

    const frame = (now: number) => {
      if (!alive) return;
      raf = requestAnimationFrame(frame);
      if (document.hidden && painted) return;
      if (now - lastFrame < minFrameMs) return;
      lastFrame = now;

      const s = specRef.current;
      if (!s || w < 2 || h < 2) return;

      try {
        const dt = Math.min(0.05, (now - t0) / 1000);
        t0 = now;
        const k = 1 - Math.exp(-1.15 * dt);
        const gain = s.audioGain;
        const audio = ambientBands(now, playingRef.current, s.tempo);
        smooth.low = lerp(smooth.low, audio.low * gain, k);
        smooth.mid = lerp(smooth.mid, audio.mid * gain, k);
        smooth.high = lerp(smooth.high, audio.high * gain * 0.9, k);
        smooth.pulse = lerp(smooth.pulse, audio.pulse * gain * 0.7, k);

        const tempo = s.tempo;
        const breath = Math.sin(now * 0.00018 * tempo * 6) * 5 + smooth.low * 10;
        const drift = now * (0.0022 + smooth.mid * 0.005) * tempo * 4;
        const p = s.palette;
        ensureGradients(s);

        ctx.fillStyle = skyGrad ?? p.skyBot;
        ctx.fillRect(0, 0, w, h);
        painted = true;

        const layers = Math.max(2, Math.min(3, s.terrain.layers));
        const amp = 22 + s.terrain.amplitude * 6;
        for (let i = 0; i < layers; i++) {
          const t = i / Math.max(1, layers - 1);
          ctx.globalAlpha = 0.28 + t * 0.4;
          ctx.fillStyle = i === layers - 1 ? p.land : p.fog;
          mountainPath(
            h * (0.52 + t * 0.16) + breath * (0.35 - t * 0.1),
            amp * (0.55 + t * 0.55) + smooth.low * 18,
            1.2 + i * 2.1 + drift * (0.12 + t * 0.05),
          );
          ctx.fill();
        }
        ctx.globalAlpha = 1;

        const waterTop = h * 0.76;
        if (s.water.enabled) {
          ctx.globalAlpha = s.water.opacity;
          ctx.fillStyle = waterGrad ?? p.water;
          ctx.fillRect(0, waterTop, w, h - waterTop);
          ctx.globalAlpha = 1;
          ctx.strokeStyle = hexToRgba(p.accent, 0.35);
          for (let i = 0; i < 3; i++) {
            const yy =
              waterTop +
              10 +
              i * 14 +
              Math.sin(now * 0.0003 * tempo * 5 + i) * (1 + smooth.pulse * 2.5);
            ctx.globalAlpha = 0.08 + smooth.high * 0.1;
            ctx.beginPath();
            ctx.moveTo(0, yy);
            for (let x = 0; x <= w; x += 20) {
              ctx.lineTo(
                x,
                yy +
                  Math.sin(x * 0.015 + now * 0.0006 * tempo * 5 + i) *
                    (1 + s.water.wave * 12 + smooth.mid * 1.4),
              );
            }
            ctx.stroke();
          }
          ctx.globalAlpha = 1;
        } else {
          ctx.fillStyle = p.land;
          ctx.globalAlpha = 0.55;
          ctx.fillRect(0, waterTop, w, h - waterTop);
          ctx.globalAlpha = 1;
        }

        if (s.props.moon) {
          const mx = w * 0.78;
          const my = h * 0.18 + Math.sin(now * 0.0002) * 3;
          ctx.fillStyle = hexToRgba(p.light, 0.85);
          ctx.beginPath();
          ctx.arc(mx, my, 14, 0, Math.PI * 2);
          ctx.fill();
        }

        if (s.props.rain) {
          ctx.strokeStyle = hexToRgba(p.accent, 0.35);
          for (let r = 0; r < 40; r++) {
            const rx = ((r * 97 + now * (0.035 + smooth.high * 0.06) * tempo * 4) % (w + 40)) - 20;
            const ry = ((r * 53 + now * (0.1 + smooth.pulse * 0.1) * tempo * 4) % (h + 40)) - 20;
            ctx.globalAlpha = 0.18;
            ctx.beginPath();
            ctx.moveTo(rx, ry);
            ctx.lineTo(rx - 1, ry + 9);
            ctx.stroke();
          }
          ctx.globalAlpha = 1;
        }

        if (s.props.clouds) {
          ctx.fillStyle = hexToRgba(p.accent, 0.12 + smooth.high * 0.06);
          for (let c = 0; c < 3; c++) {
            const cx = ((c * 180 + now * 0.008 * tempo * 3) % (w + 120)) - 60;
            const cy = h * (0.12 + (c % 3) * 0.05);
            ctx.beginPath();
            ctx.ellipse(cx, cy, 70 + c * 10, 16, 0, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      } catch {
        // Keep the loop alive if a single frame fails in WKWebView.
      }
    };

    resize();
    window.addEventListener("resize", resize);
    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => resize())
        : null;
    if (canvas.parentElement) ro?.observe(canvas.parentElement);
    raf = requestAnimationFrame(frame);

    return () => {
      alive = false;
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", resize);
      ro?.disconnect();
    };
    // Remount only when viz turns on/off — not on every song/status flap.
  }, [active]);

  if (!active || !spec) return null;

  return (
    <canvas
      ref={canvasRef}
      data-testid="lyra-viz-host"
      data-viz-status={status}
      aria-hidden
      style={{
        position: "absolute",
        inset: 0,
        width: "100%",
        height: "100%",
        border: "none",
        pointerEvents: "none",
        zIndex: 0,
        display: "block",
        background: spec.palette.skyBot,
      }}
    />
  );
}
