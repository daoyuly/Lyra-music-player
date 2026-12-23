import { THREE_CDN } from "./prepareHtml";
import type { SceneSpec } from "./sceneSpec";

/**
 * Persistent Three.js landscape runtime (one WebGL context).
 * Host posts `{ type: "lyra-spec", payload: SceneSpec }` to rebuild the world
 * without reloading three.js — remounting the library each song was crashing
 * the WebView under memory/GPU pressure.
 */
export function buildSceneRuntimeHtml(initialBg = "#243044"): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<style>
  html,body{margin:0;width:100%;height:100%;overflow:hidden;background:${initialBg}}
  canvas{display:block;width:100%;height:100%}
</style>
</head>
<body>
<script src="${THREE_CDN}"></script>
<script>
(function () {
  var SPEC = null;
  var P = null;
  var audio = { low: 0, mid: 0, high: 0, pulse: 0 };
  var smooth = { low: 0, mid: 0, high: 0, pulse: 0 };
  var alive = true;
  var raf = 0;
  var t0 = performance.now();
  var clock = 0;
  var orbit = 0;
  var world = [];
  var ridges = [];
  var waterMesh = null;
  var waterGeo = null;
  var rain = null;
  var clouds = [];
  var moon = null;
  var hemi = null;
  var sun = null;
  var fill = null;
  var readySent = false;

  var renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
  renderer.setClearColor(new THREE.Color(${JSON.stringify(initialBg)}), 1);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  document.body.appendChild(renderer.domElement);

  var scene = new THREE.Scene();
  var camera = new THREE.PerspectiveCamera(48, 1, 0.1, 200);

  function track(obj) {
    world.push(obj);
    scene.add(obj);
    return obj;
  }

  function clearWorld() {
    for (var i = 0; i < world.length; i++) {
      var obj = world[i];
      scene.remove(obj);
      obj.traverse(function (node) {
        if (node.geometry) node.geometry.dispose();
        if (node.material) {
          var mats = Array.isArray(node.material) ? node.material : [node.material];
          for (var m = 0; m < mats.length; m++) {
            if (mats[m].map) mats[m].map.dispose();
            mats[m].dispose();
          }
        }
      });
    }
    world = [];
    ridges = [];
    waterMesh = null;
    waterGeo = null;
    rain = null;
    clouds = [];
    moon = null;
    hemi = null;
    sun = null;
    fill = null;
    if (scene.background && scene.background.dispose) {
      scene.background.dispose();
      scene.background = null;
    }
  }

  function makeSkyTexture() {
    var c = document.createElement("canvas");
    c.width = 4; c.height = 256;
    var ctx = c.getContext("2d");
    var g = ctx.createLinearGradient(0, 0, 0, 256);
    g.addColorStop(0, P.skyTop);
    g.addColorStop(0.45, P.skyMid);
    g.addColorStop(1, P.skyBot);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 4, 256);
    var tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.magFilter = THREE.LinearFilter;
    tex.minFilter = THREE.LinearFilter;
    return tex;
  }

  function ridgeMesh(z, width, depth, amp, color, opacity, seed) {
    var segX = 48, segZ = 16;
    var geo = new THREE.PlaneGeometry(width, depth, segX, segZ);
    geo.rotateX(-Math.PI / 2);
    var pos = geo.attributes.position;
    for (var i = 0; i < pos.count; i++) {
      var x = pos.getX(i);
      var zz = pos.getZ(i);
      var n =
        Math.sin(x * 0.11 + seed) * amp +
        Math.sin(x * 0.23 + zz * 0.08 + seed * 1.7) * amp * SPEC.terrain.roughness * 0.55 +
        Math.sin(x * 0.05 + seed * 0.4) * amp * 0.35;
      var edge = 1 - Math.min(1, Math.abs(x) / (width * 0.48));
      pos.setY(i, Math.max(0.02, n * edge));
    }
    geo.computeVertexNormals();
    var mat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(color),
      roughness: 0.92,
      metalness: 0.02,
      transparent: opacity < 0.99,
      opacity: opacity,
    });
    var mesh = new THREE.Mesh(geo, mat);
    mesh.position.z = z;
    return track(mesh);
  }

  function buildTerrain() {
    var layers = SPEC.terrain.layers;
    var amp = SPEC.terrain.amplitude;
    var colors = [P.land, P.land, P.fog, P.skyMid];
    for (var i = 0; i < layers; i++) {
      var t = i / Math.max(1, layers - 1);
      ridges.push(ridgeMesh(
        -8 - i * 9,
        70 + i * 18,
        18 + i * 4,
        amp * (0.55 + t * 0.7),
        colors[i % colors.length],
        0.95 - t * 0.25,
        1.3 + i * 2.1
      ));
    }
  }

  function buildGround() {
    var geo = new THREE.PlaneGeometry(120, 80, 1, 1);
    geo.rotateX(-Math.PI / 2);
    var mesh = new THREE.Mesh(
      geo,
      new THREE.MeshStandardMaterial({ color: new THREE.Color(P.land), roughness: 1, metalness: 0 })
    );
    mesh.position.y = -0.02;
    mesh.position.z = 10;
    track(mesh);
  }

  function buildWater() {
    waterGeo = new THREE.PlaneGeometry(90, 50, 40, 24);
    waterGeo.rotateX(-Math.PI / 2);
    waterMesh = new THREE.Mesh(
      waterGeo,
      new THREE.MeshStandardMaterial({
        color: new THREE.Color(P.water),
        roughness: 0.12,
        metalness: 0.35,
        transparent: true,
        opacity: SPEC.water.opacity,
      })
    );
    waterMesh.position.set(0, 0.05, 8);
    track(waterMesh);
  }

  function buildTree(x, y, z) {
    var group = new THREE.Group();
    var trunk = new THREE.Mesh(
      new THREE.CylinderGeometry(0.12, 0.18, 1.4, 6),
      new THREE.MeshStandardMaterial({ color: 0x3a2a1a, roughness: 0.95 })
    );
    trunk.position.y = 0.7;
    group.add(trunk);
    var leafMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(P.land).offsetHSL(0.05, 0.1, -0.05),
      roughness: 0.88,
    });
    for (var i = 0; i < 3; i++) {
      var cone = new THREE.Mesh(new THREE.ConeGeometry(1.1 - i * 0.22, 1.5 - i * 0.15, 7), leafMat);
      cone.position.y = 1.5 + i * 0.85;
      group.add(cone);
    }
    group.position.set(x, y, z);
    track(group);
  }

  function buildLantern(x, y, z) {
    var post = new THREE.Mesh(
      new THREE.CylinderGeometry(0.08, 0.12, 2.2, 6),
      new THREE.MeshStandardMaterial({ color: 0x2a2218, roughness: 0.9 })
    );
    post.position.set(x, 1.1, z);
    track(post);
    var lamp = new THREE.Mesh(
      new THREE.SphereGeometry(0.22, 10, 10),
      new THREE.MeshStandardMaterial({
        color: new THREE.Color(P.accent),
        emissive: new THREE.Color(P.light),
        emissiveIntensity: 0.65,
        roughness: 0.4,
      })
    );
    lamp.position.set(x, 2.25, z);
    track(lamp);
    var glow = new THREE.PointLight(P.light, 0.55, 10, 2);
    glow.position.copy(lamp.position);
    track(glow);
  }

  function buildMoon() {
    moon = new THREE.Mesh(
      new THREE.SphereGeometry(1.6, 16, 16),
      new THREE.MeshStandardMaterial({
        color: 0xf2f4ff,
        emissive: 0xc8d4ff,
        emissiveIntensity: 0.8,
        roughness: 1,
      })
    );
    moon.position.set(-14, 16, -30);
    track(moon);
  }

  function buildClouds() {
    var mat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(P.accent),
      transparent: true,
      opacity: 0.18,
      roughness: 1,
      depthWrite: false,
    });
    for (var i = 0; i < 5; i++) {
      var c = new THREE.Mesh(new THREE.PlaneGeometry(14 + i * 2, 4 + (i % 2)), mat.clone());
      c.position.set(-20 + i * 10, 10 + (i % 3) * 1.5, -28 - i * 3);
      c.rotation.y = 0.2;
      track(c);
      clouds.push(c);
    }
  }

  function buildRain() {
    var count = 280;
    var geo = new THREE.BufferGeometry();
    var positions = new Float32Array(count * 3);
    for (var i = 0; i < count; i++) {
      positions[i * 3] = (Math.random() - 0.5) * 50;
      positions[i * 3 + 1] = Math.random() * 28;
      positions[i * 3 + 2] = (Math.random() - 0.5) * 40;
    }
    geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    rain = new THREE.Points(
      geo,
      new THREE.PointsMaterial({
        color: new THREE.Color(P.accent),
        size: 0.06,
        transparent: true,
        opacity: 0.35,
        depthWrite: false,
      })
    );
    track(rain);
  }

  function applySpec(next) {
    if (!next || typeof next !== "object") return;
    SPEC = next;
    P = SPEC.palette;
    document.body.style.background = P.skyBot;
    renderer.setClearColor(new THREE.Color(P.skyBot), 1);
    clearWorld();
    scene.fog = new THREE.Fog(new THREE.Color(P.fog), SPEC.fogNear, SPEC.fogFar);
    scene.background = makeSkyTexture();
    camera.fov = SPEC.camera.fov;
    camera.updateProjectionMatrix();
    hemi = new THREE.HemisphereLight(P.skyTop, P.land, 0.55);
    track(hemi);
    sun = new THREE.DirectionalLight(P.light, 1.05);
    sun.position.set(18, 22, 10);
    track(sun);
    fill = new THREE.DirectionalLight(P.accent, 0.22);
    fill.position.set(-12, 8, -16);
    track(fill);
    buildTerrain();
    if (SPEC.water.enabled) buildWater();
    if (SPEC.props.tree) {
      buildTree(-6, 0, -4);
      buildTree(9, 0, -8);
    }
    if (SPEC.props.lantern) buildLantern(3.5, 0, 2.5);
    if (SPEC.props.moon) buildMoon();
    if (SPEC.props.clouds) buildClouds();
    if (SPEC.props.rain) buildRain();
    buildGround();
    resize();
  }

  function resize() {
    var w = window.innerWidth;
    var h = window.innerHeight;
    camera.aspect = w / Math.max(1, h);
    camera.updateProjectionMatrix();
    renderer.setSize(w, h, false);
  }

  function lerp(a, b, k) { return a + (b - a) * k; }

  function updateWater(t) {
    if (!waterMesh || !waterGeo || !SPEC) return;
    var pos = waterGeo.attributes.position;
    var wave = SPEC.water.wave * (1 + smooth.low * 0.8);
    for (var i = 0; i < pos.count; i++) {
      var x = pos.getX(i);
      var z = pos.getZ(i);
      var y =
        Math.sin(x * 0.18 + t * 0.7) * wave +
        Math.sin(z * 0.22 + t * 0.55) * wave * 0.65 +
        Math.sin((x + z) * 0.09 + t * 0.35) * wave * 0.4;
      pos.setY(i, y);
    }
    pos.needsUpdate = true;
    waterGeo.computeVertexNormals();
  }

  function frame(now) {
    if (!alive) return;
    var dt = Math.min(0.05, (now - t0) / 1000);
    t0 = now;
    if (SPEC) {
      clock += dt * SPEC.tempo;
      var k = 1 - Math.exp(-1.1 * dt);
      var g = SPEC.audioGain;
      smooth.low = lerp(smooth.low, audio.low * g, k);
      smooth.mid = lerp(smooth.mid, audio.mid * g, k);
      smooth.high = lerp(smooth.high, audio.high * g * 0.9, k);
      smooth.pulse = lerp(smooth.pulse, audio.pulse * g * 0.7, k);

      orbit += SPEC.camera.orbitSpeed * dt * (0.85 + smooth.mid * 0.3);
      var breath = Math.sin(clock * 0.55) * 0.15;
      var dist = SPEC.camera.distance + breath + smooth.low * 0.4;
      var h = SPEC.camera.height + Math.sin(clock * 0.35) * 0.12;
      camera.position.set(
        Math.sin(orbit) * dist,
        h,
        Math.cos(orbit) * dist * 0.92 + 4
      );
      camera.lookAt(0, SPEC.camera.lookAtY + smooth.high * 0.15, -6);

      if (sun) sun.intensity = 0.95 + smooth.pulse * 0.2;
      if (scene.fog) {
        scene.fog.far = SPEC.fogFar - smooth.low * 6;
        scene.fog.near = SPEC.fogNear + smooth.mid * 2;
      }
      for (var i = 0; i < ridges.length; i++) {
        ridges[i].position.y = Math.sin(clock * 0.25 + i) * 0.04 * (1 + smooth.low * 0.5);
      }
      updateWater(clock);
      for (var c = 0; c < clouds.length; c++) {
        clouds[c].position.x += dt * (0.15 + c * 0.02) * SPEC.tempo * 3;
        if (clouds[c].position.x > 36) clouds[c].position.x = -36;
        clouds[c].material.opacity = 0.14 + smooth.high * 0.08;
      }
      if (rain) {
        var rp = rain.geometry.attributes.position;
        for (var r = 0; r < rp.count; r++) {
          var y = rp.getY(r) - dt * (4.5 + smooth.high * 2);
          if (y < 0) y = 26;
          rp.setY(r, y);
        }
        rp.needsUpdate = true;
      }
      if (moon) moon.position.y = 15.5 + Math.sin(clock * 0.2) * 0.3;
      renderer.render(scene, camera);
    }
    raf = requestAnimationFrame(frame);
  }

  function dispose() {
    alive = false;
    cancelAnimationFrame(raf);
    window.removeEventListener("resize", resize);
    window.removeEventListener("message", onMessage);
    clearWorld();
    renderer.dispose();
    if (renderer.domElement.parentNode) {
      renderer.domElement.parentNode.removeChild(renderer.domElement);
    }
  }

  function onMessage(ev) {
    var data = ev.data;
    if (!data) return;
    if (data.type === "lyra-audio") {
      window.__lyraViz.setAudio(data.payload);
      return;
    }
    if (data.type === "lyra-spec") {
      window.__lyraViz.setSpec(data.payload);
    }
  }

  window.__lyraViz = {
    setAudio: function (a) {
      if (!a) return;
      audio.low = +a.low || 0;
      audio.mid = +a.mid || 0;
      audio.high = +a.high || 0;
      audio.pulse = +a.pulse || 0;
    },
    setSpec: function (s) { applySpec(s); },
    dispose: dispose,
  };

  window.addEventListener("message", onMessage);
  window.addEventListener("resize", resize);
  resize();
  raf = requestAnimationFrame(frame);
  if (!readySent) {
    readySent = true;
    try { parent.postMessage({ type: "lyra-viz-ready" }, "*"); } catch (e) {}
  }
})();
</script>
</body>
</html>`;
}

/** @deprecated Prefer runtime + postMessage; kept for tests that assert HTML shape. */
export function buildSceneHtml(spec: SceneSpec): string {
  // Embed an immediate setSpec after boot for standalone documents.
  const runtime = buildSceneRuntimeHtml(spec.palette.skyBot);
  const boot =
    `<script>window.addEventListener("load",function(){` +
    `if(window.__lyraViz)window.__lyraViz.setSpec(${JSON.stringify(spec)});` +
    `});</script>`;
  return runtime.replace(/<\/body>/i, `${boot}</body>`);
}
