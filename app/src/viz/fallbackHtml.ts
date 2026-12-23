import type { PAD } from "../types";
import type { ThemeSlot } from "./themeSlot";

function skyColors(theme: ThemeSlot, pad: PAD): { top: string; mid: string; bot: string; land: string; accent: string } {
  switch (theme) {
    case "night-mist":
      return { top: "#0b1020", mid: "#1a2740", bot: "#2a3548", land: "#121820", accent: "rgba(180,200,230,0.35)" };
    case "gentle-rain":
      return { top: "#3a4555", mid: "#5a6878", bot: "#7a8794", land: "#2a3340", accent: "rgba(210,220,230,0.4)" };
    case "warm-dusk":
      return { top: "#2a1840", mid: "#c45a2e", bot: "#e8a060", land: "#3a2818", accent: "rgba(255,200,140,0.45)" };
    case "ink-cloud":
      return { top: "#121214", mid: "#2a2a30", bot: "#4a4a52", land: "#1a1a1e", accent: "rgba(200,200,210,0.3)" };
    case "still-lake":
      return { top: "#1a3040", mid: "#3a6070", bot: "#6a9aaa", land: "#1a2830", accent: "rgba(180,220,230,0.4)" };
    case "river-breeze":
      return { top: "#204050", mid: "#4a8090", bot: "#80b0a0", land: "#243830", accent: "rgba(190,230,210,0.4)" };
    case "empty-court":
      return { top: "#c8b8a0", mid: "#e0d4c0", bot: "#f0e8d8", land: "#8a7a68", accent: "rgba(80,70,60,0.25)" };
    case "distant-mountain":
    default: {
      const warm = pad.p > 0;
      return warm
        ? { top: "#6a90b8", mid: "#b8c8d8", bot: "#e8e0d0", land: "#4a5848", accent: "rgba(255,255,255,0.3)" }
        : { top: "#3a4a60", mid: "#6a7a90", bot: "#a0a8b0", land: "#2a3038", accent: "rgba(200,210,220,0.35)" };
    }
  }
}

/**
 * Offline full-bleed fallback scene while remote Three.js HTML loads / fails.
 * Canvas2D landscape silhouette — opaque, so the room never goes empty-black.
 */
export function buildFallbackHtml(theme: ThemeSlot, pad: PAD): string {
  const c = skyColors(theme, pad);
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<style>
  html,body{margin:0;width:100%;height:100%;overflow:hidden;background:${c.bot}}
  canvas{display:block;width:100%;height:100%}
</style>
</head>
<body>
<canvas id="c"></canvas>
<script>
(function () {
  var theme = ${JSON.stringify(theme)};
  var topC = ${JSON.stringify(c.top)};
  var midC = ${JSON.stringify(c.mid)};
  var botC = ${JSON.stringify(c.bot)};
  var land = ${JSON.stringify(c.land)};
  var accent = ${JSON.stringify(c.accent)};
  var canvas = document.getElementById("c");
  var ctx = canvas.getContext("2d");
  var dpr = Math.min(window.devicePixelRatio || 1, 2);
  var w = 0, h = 0;
  var audio = { low: 0, mid: 0, high: 0, pulse: 0 };
  var smooth = { low: 0, mid: 0, high: 0, pulse: 0 };
  var t0 = performance.now();
  var alive = true;

  function resize() {
    w = window.innerWidth;
    h = window.innerHeight;
    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function lerp(a, b, k) { return a + (b - a) * k; }

  function mountainPath(baseY, amp, seed) {
    ctx.beginPath();
    ctx.moveTo(0, h);
    ctx.lineTo(0, baseY);
    for (var x = 0; x <= w; x += 12) {
      var n = Math.sin(x * 0.01 + seed) * amp + Math.sin(x * 0.023 + seed * 1.7) * amp * 0.45;
      ctx.lineTo(x, baseY - n);
    }
    ctx.lineTo(w, h);
    ctx.closePath();
  }

  function frame(now) {
    if (!alive) return;
    var dt = Math.min(0.05, (now - t0) / 1000);
    t0 = now;
    var k = 1 - Math.exp(-1.2 * dt);
    smooth.low = lerp(smooth.low, audio.low * 0.35, k);
    smooth.mid = lerp(smooth.mid, audio.mid * 0.35, k);
    smooth.high = lerp(smooth.high, audio.high * 0.3, k);
    smooth.pulse = lerp(smooth.pulse, audio.pulse * 0.25, k);

    var breath = Math.sin(now * 0.00018) * 5 + smooth.low * 10;
    var drift = now * (0.0025 + smooth.mid * 0.006);

    var g = ctx.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0, topC);
    g.addColorStop(0.45, midC);
    g.addColorStop(1, botC);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, w, h);

    // far ridge
    ctx.fillStyle = land;
    ctx.globalAlpha = 0.35;
    mountainPath(h * 0.55 + breath * 0.3, 28 + smooth.low * 20, drift * 0.2);
    ctx.fill();
    // near ridge
    ctx.globalAlpha = 0.72;
    mountainPath(h * 0.68 + breath * 0.15, 42 + smooth.low * 28, 1.7 + drift * 0.15);
    ctx.fill();
    ctx.globalAlpha = 1;

    // water / ground band
    var waterTop = h * 0.78;
    var wg = ctx.createLinearGradient(0, waterTop, 0, h);
    wg.addColorStop(0, accent);
    wg.addColorStop(1, land);
    ctx.fillStyle = wg;
    ctx.globalAlpha = 0.55;
    ctx.fillRect(0, waterTop, w, h - waterTop);
    ctx.globalAlpha = 1;

    // ripples
    ctx.strokeStyle = accent;
    for (var i = 0; i < 5; i++) {
      var yy = waterTop + 12 + i * 14 + Math.sin(now * 0.00035 + i) * (1.2 + smooth.pulse * 3);
      ctx.globalAlpha = 0.1 + smooth.high * 0.1;
      ctx.beginPath();
      ctx.moveTo(0, yy);
      for (var x = 0; x <= w; x += 16) {
        ctx.lineTo(x, yy + Math.sin(x * 0.015 + now * 0.0007 + i) * (1 + smooth.mid * 1.5));
      }
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    // rain
    if (theme === "gentle-rain") {
      ctx.strokeStyle = accent;
      for (var r = 0; r < 70; r++) {
        var rx = ((r * 97 + now * (0.04 + smooth.high * 0.08)) % (w + 40)) - 20;
        var ry = ((r * 53 + now * (0.12 + smooth.pulse * 0.12)) % (h + 40)) - 20;
        ctx.globalAlpha = 0.2;
        ctx.beginPath();
        ctx.moveTo(rx, ry);
        ctx.lineTo(rx - 1, ry + 10);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }

    requestAnimationFrame(frame);
  }

  window.__lyraViz = {
    setAudio: function (a) {
      if (!a) return;
      audio.low = +a.low || 0;
      audio.mid = +a.mid || 0;
      audio.high = +a.high || 0;
      audio.pulse = +a.pulse || 0;
    },
    dispose: function () { alive = false; }
  };

  window.addEventListener("message", function (ev) {
    var data = ev.data;
    if (!data || data.type !== "lyra-audio") return;
    window.__lyraViz.setAudio(data.payload);
  });
  window.addEventListener("resize", resize);

  resize();
  requestAnimationFrame(frame);
})();
</script>
</body>
</html>`;
}
