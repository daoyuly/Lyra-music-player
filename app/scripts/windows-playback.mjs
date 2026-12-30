// Run against the installed build on a clean Windows Actions runner.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright-core";

const restart = process.argv.includes("--restart");
const marker = join(process.env.RUNNER_TEMP, "measure-tone");
const saved = join(process.env.RUNNER_TEMP, "fixture-dir.txt");
const report = process.env.LYRA_REPORT;
const tracks = ["01-清晨", "02-远山", "03-微风"];
const checks = [];
let browser, page, stage, playing;

// Quiet diagnostic tones. No external media, network or codec dependencies.
function wav(hz) {
  const rate = 44100;
  const samples = rate * 8;
  const data = Buffer.alloc(44 + samples * 2);
  data.write("RIFF");
  data.writeUInt32LE(data.length - 8, 4);
  data.write("WAVEfmt ", 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(rate, 24);
  data.writeUInt32LE(rate * 2, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write("data", 36);
  data.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) {
    data.writeInt16LE(Math.round(500 * Math.sin(2 * Math.PI * hz * i / rate)), 44 + i * 2);
  }
  return data;
}

async function until(read, timeout = 15000) {
  const end = Date.now() + timeout;
  do {
    const value = await read();
    if (value) return value;
    await sleep(100);
  } while (Date.now() < end);
  throw new Error("Timeout");
}

function pass(detail = "") {
  checks.push({ stage, detail, passed: true });
  console.log(`::notice::PASS ${stage} ${detail}`);
}

const button = (scope, name) => scope.getByRole("button", { name, exact: true });
const invoke = (command, args = {}) => page.evaluate(
  ([cmd, params]) => window.__TAURI_INTERNALS__.invoke(cmd, params), [command, args],
);
const progress = () => invoke("audio_progress");

async function nextTrack(previous, timeout = 20000) {
  return until(async () => {
    const frame = await progress();
    if (!frame || frame.id <= (previous?.id ?? -1) || frame.ms < 300) return;
    const title = await page.locator(".win-now h1").innerText();
    const track = tracks.findIndex(name => title.includes(name.split("-")[1]));
    if (track >= 0 && track !== previous?.track) return { ...frame, track };
  }, timeout);
}

try {
  if (!restart) {
    stage = "Create three PCM WAVs in a Unicode folder with spaces";
    assert.equal(process.platform, "win32");
    assert.equal(process.env.GITHUB_ACTIONS, "true");
    await mkdir(report, { recursive: true });
    const folder = await mkdtemp(join(process.env.RUNNER_TEMP, "雪山 音乐 Lyra-"));
    for (const [index, name] of tracks.entries()) {
      await writeFile(join(folder, name + ".wav"), wav(300 + index * 130));
    }
    await writeFile(saved, folder);
  }
  const folder = await readFile(saved, "utf8");

  stage = "Connect to installed Lyra WebView2";
  browser = await until(() => chromium.connectOverCDP("http://127.0.0.1:9222", {
    timeout: 4000,
  }).catch(() => null), 45000);
  page = await until(() => browser.contexts().flatMap(c => c.pages())
    .find(p => /^(https?:\/\/tauri\.localhost|tauri:\/\/localhost)(\/|$)/.test(p.url())));
  page.setDefaultTimeout(15000);
  await page.context().setOffline(true);

  if (restart) {
    stage = "Reopen player and restore saved Unicode folder after restart";
    await button(page.locator(".win-player"), "设置").click();
    const field = page.getByRole("textbox", { name: "音乐文件夹", exact: true });
    await until(() => field.isEnabled());
    assert.equal(await field.inputValue(), folder);
    const encrypted = await readFile(join(process.env.LOCALAPPDATA, "com.daoyu.lyra", "secrets.dpapi"));
    assert.ok(encrypted.length && !encrypted.includes(Buffer.from("雪山 音乐 Lyra-")));
    pass();
  } else {
    stage = "First launch shows the empty library";
    const welcome = page.locator(".library-welcome");
    await button(welcome, "选择音乐文件夹").waitFor();
    await page.screenshot({ path: join(report, "welcome.png") });
    pass();

    stage = "All nine cloud permissions default to off";
    await button(welcome, "设置").click();
    const settings = page.getByRole("dialog", { name: "设置" });
    const cloud = settings.locator("details").filter({ hasText: "云端授权与费用" });
    await cloud.locator("summary").click();
    assert.equal(await cloud.getByRole("checkbox").count(), 9);
    assert.equal(await cloud.getByRole("checkbox", { checked: true }).count(), 0);
    await cloud.locator("summary").click();
    pass();

    // Use the supported text field so no native picker or IPC mocks are needed.
    stage = "Import through Settings and verify three local tracks in SQLite";
    const input = settings.getByRole("textbox", { name: "音乐文件夹", exact: true });
    await until(() => input.isEnabled());
    assert.equal(await input.inputValue(), "");
    await input.fill(folder);
    await button(settings, "保存").click();
    await settings.waitFor({ state: "hidden", timeout: 30000 });
    const player = page.locator(".win-player");
    await player.waitFor();
    const rows = await invoke("plugin:sql|select", {
      db: "sqlite:lyra.db", query: "SELECT COUNT(*) AS n FROM library_tracks WHERE origin='local'", values: [],
    });
    assert.equal(rows[0].n, 3);
    pass();

    stage = "Play a local WAV and verify advancing native audio frames";
    await button(player, "播放").click();
    playing = true;
    const first = await nextTrack();
    await writeFile(marker, "1");
    await sleep(650);
    await unlink(marker);
    const moving = await progress();
    assert.equal(moving.id, first.id);
    assert.ok(moving.ms > first.ms);
    pass(`${first.ms} -> ${moving.ms} ms`);
    await page.screenshot({ path: join(report, "playing.png") });

    stage = "Pause freezes native audio frames";
    await button(player, "暂停").click();
    await until(() => invoke("audio_is_paused"));
    await sleep(250);
    const paused = await progress();
    assert.equal(paused.id, first.id);
    // Let queued WASAPI buffers drain before measuring sustained silence.
    await sleep(1500);
    const silent = marker + "-paused";
    await writeFile(silent, "1");
    await sleep(800);
    await unlink(silent);
    assert.deepEqual(await progress(), paused);
    pass(`held at ${paused.ms} ms`);

    stage = "Resume advances the same track";
    await button(player, "继续").click();
    const resumed = await until(async () => {
      const frame = await progress();
      return frame?.id === paused.id && frame.ms > paused.ms + 300 && frame;
    });
    pass(`${paused.ms} -> ${resumed.ms} ms`);

    stage = "Skip starts a different local WAV";
    const start = Date.now();
    await button(player, "换一首").click();
    const second = await nextTrack(first, 3000);
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 3000 && resumed.ms < 3500);
    pass(`track ${second.track + 1} in ${elapsed} ms`);

    stage = "Natural end advances to another local WAV";
    await until(async () => {
      const frame = await progress();
      return frame?.id === second.id && frame.ms >= 6500;
    });
    const third = await nextTrack(second);
    pass(`track ${third.track + 1}, ${third.ms} ms`);
  }
} catch (error) {
  // Raw Playwright errors may include page content, credentials or paths.
  const reason = error?.name === "AssertionError" ? "assertion failed" :
    error?.name === "TimeoutError" || error?.message === "Timeout" ? "timeout" : "operation failed";
  console.error(`::error::FAIL ${stage} (${reason})`);
  checks.push({ stage, detail: reason, passed: false });
  process.exitCode = 1;
} finally {
  if (playing) await invoke("audio_stop").catch(() => {});
  // Disconnect CDP only. The workflow owns the desktop process lifetime.
  await browser?.close().catch(() => {});
  if (report) await writeFile(join(report, restart ? "restart.json" : "playback.json"), JSON.stringify(checks, null, 2));
}
