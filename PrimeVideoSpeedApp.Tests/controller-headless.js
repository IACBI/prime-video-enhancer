// Behaviour test for speed-control.js in a real (headless) Chromium browser.
//
//   node PrimeVideoSpeedApp.Tests/controller-headless.js
//
// Unlike browser-smoke.js this needs no running app and no Prime Video account:
// it starts its own Edge on a throwaway profile, serves a small fixture page that
// looks enough like Prime's player for the controller to attach, and drives the
// controller the way a user and the page would. Set PVSC_BROWSER to use another
// Chromium-based browser, and PVSC_SHARD=1/3 (2/3, 3/3) to run a third of the
// tests, so that three copies can share the work.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const script = readFileSync(join(here, "..", "speed-control.js"), "utf8");
const version = /const VERSION = "([^"]+)"/.exec(script)?.[1];
if (!version) throw new Error("Could not read VERSION out of speed-control.js.");

function findBrowser() {
  const candidates = [
    process.env.PVSC_BROWSER,
    process.env["ProgramFiles(x86)"] && join(process.env["ProgramFiles(x86)"], "Microsoft", "Edge", "Application", "msedge.exe"),
    process.env.ProgramFiles && join(process.env.ProgramFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
    "/usr/bin/microsoft-edge",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser"
  ];
  const found = candidates.find((candidate) => candidate && existsSync(candidate));
  if (!found) throw new Error("No Chromium-based browser found. Set PVSC_BROWSER to its path.");
  return found;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, description, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${description}.`);
    await sleep(100);
  }
}

function check(condition, message) {
  if (!condition) throw new Error(message);
}

// Player-shaped fixture: a video inside Prime's container class, and a caption
// block low in the picture. Positions are absolute so the geometry gates in the
// controller see the same layout on every machine.
const fixturePage = (videoAttributes) => `<!doctype html><html><head>
<meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="margin:0;overflow:hidden">
<div id="player" class="webPlayerSDKContainer" style="position:relative;width:800px;height:450px">
  <video id="v" ${videoAttributes} style="position:absolute;left:0;top:0;width:800px;height:450px"></video>
  <div class="atvwebplayersdk-subtitle-text" style="position:absolute;left:150px;top:380px;width:500px;height:40px"><span id="staticCue">Existing line</span></div>
</div></body></html>`;

// 30 seconds of 8 kHz mono silence: enough for a real timeline without shipping a
// binary fixture.
function makeWav(seconds) {
  const rate = 8000;
  const dataBytes = rate * seconds * 2;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataBytes, 40);
  return Buffer.concat([header, Buffer.alloc(dataBytes)]);
}
const wav = makeWav(30);

const server = http.createServer((request, response) => {
  if (request.url === "/tone.wav") {
    const range = /bytes=(\d*)-(\d*)/.exec(request.headers.range ?? "");
    const start = range && range[1] ? Number(range[1]) : 0;
    const end = range && range[2] ? Number(range[2]) : wav.length - 1;
    response.writeHead(range ? 206 : 200, {
      "content-type": "audio/wav",
      "accept-ranges": "bytes",
      "content-length": end - start + 1,
      ...(range ? { "content-range": `bytes ${start}-${end}/${wav.length}` } : {})
    });
    response.end(wav.subarray(start, end + 1));
    return;
  }
  response.writeHead(200, { "content-type": "text/html" });
  response.end(fixturePage(request.url === "/play" ? `src="/tone.wav" loop muted` : ""));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}/`;

const PROFILE_PREFIX = "pvsc-headless-";

/** Deletes profiles that earlier runs could not; recent ones may still be in use. */
function sweepOldProfiles() {
  for (const name of readdirSync(tmpdir())) {
    if (!name.startsWith(PROFILE_PREFIX)) continue;
    const path = join(tmpdir(), name);
    try {
      if (Date.now() - statSync(path).mtimeMs > 3600000) rmSync(path, { recursive: true, force: true });
    } catch {}
  }
}

sweepOldProfiles();
const profile = mkdtempSync(join(tmpdir(), PROFILE_PREFIX));
const browser = spawn(findBrowser(), [
  "--headless=new",
  "--remote-debugging-port=0",
  "--remote-debugging-address=127.0.0.1",
  `--user-data-dir=${profile}`,
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-extensions",
  "--disable-sync",
  "--disable-background-networking",
  "--disable-gpu",
  // The panel's wording follows the browser language; pin it so the assertions
  // read the same on every machine.
  "--lang=en-US",
  "--autoplay-policy=no-user-gesture-required",
  "about:blank"
], { stdio: "ignore" });

let debugPort = 0;

async function browserIsUp() {
  try {
    await fetch(`http://127.0.0.1:${debugPort}/json/version`);
    return true;
  } catch {
    return false;
  }
}

async function shutdown() {
  server.close();

  // The process spawned above is only a launcher: msedge.exe hands the session to
  // a detached browser process and exits, so its pid is useless for cleanup and
  // killing it would orphan the real browser. Ask the browser to close itself.
  if (debugPort && (await browserIsUp())) {
    try {
      const { webSocketDebuggerUrl } = await fetch(`http://127.0.0.1:${debugPort}/json/version`).then((response) => response.json());
      const control = new WebSocket(webSocketDebuggerUrl);
      await new Promise((resolve) => {
        control.addEventListener("open", () => {
          control.send(JSON.stringify({ id: 1, method: "Browser.close" }));
          resolve();
        }, { once: true });
        control.addEventListener("error", resolve, { once: true });
      });
    } catch {
      // Fall through to the forced cleanup below.
    }
    for (let attempt = 0; attempt < 50 && (await browserIsUp()); attempt += 1) await sleep(100);
  }

  // The endpoint closing does not mean the browser is gone. End whatever still
  // carries this run's profile on its command line, then try briefly: Windows can
  // hold a dead process's files for many seconds, and waiting that out would only
  // slow the run down. sweepOldProfiles() removes what is left next time.
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      rmSync(profile, { recursive: true, force: true });
      return;
    } catch {
      if (attempt === 1) killProfileProcesses();
      await sleep(250);
    }
  }
}

function killProfileProcesses() {
  if (process.platform === "win32") {
    // Excludes the PowerShell doing the search, which names the profile as well.
    spawnSync("powershell", ["-NoProfile", "-Command",
      `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*${profile}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`], { stdio: "ignore" });
  } else {
    spawnSync("pkill", ["-9", "-f", profile], { stdio: "ignore" });
  }
}

const [shard, shards] = (process.env.PVSC_SHARD || "1/1").split("/").map(Number);
if (!(shard >= 1 && shard <= shards)) throw new Error("PVSC_SHARD must look like 1/3.");
// These share one page and build on each other, so they stay together.
const SEQUENTIAL_TESTS = 9;
let testIndex = 0;

let failures = 0;
try {
  const port = debugPort = await waitFor(() => {
    try {
      return Number(readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]) || 0;
    } catch {
      return 0;
    }
  }, "the browser to publish its debugging port");

  const targets = await waitFor(async () => {
    try {
      const list = await fetch(`http://127.0.0.1:${port}/json`).then((response) => response.json());
      return list.some((target) => target.type === "page") ? list : null;
    } catch {
      return null;
    }
  }, "a page target");
  const target = targets.find((candidate) => candidate.type === "page");

  const socket = new WebSocket(target.webSocketDebuggerUrl);
  const pending = new Map();
  let nextId = 1;
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (message.error) request.reject(new Error(message.error.message));
    else request.resolve(message.result);
  });
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", () => reject(new Error("CDP WebSocket connection failed.")), { once: true });
  });

  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });

  async function evaluate(expression) {
    const result = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    }
    return result.result.value;
  }

  async function open(url) {
    await send("Page.navigate", { url });
    await waitFor(async () => (await evaluate("document.readyState")) === "complete" && (await evaluate("location.href")) === url, `${url} to load`);
  }

  const press = (key) => evaluate(
    `document.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true })), true`);
  const install = () => evaluate(script);
  const control = "window.__primeVideoSpeedControl";
  const css = (element, property) => evaluate(`getComputedStyle(${element}).${property}`);
  const byLabel = (label) => `document.querySelector('[aria-label="${label}"]')`;

  /** A clean page with the controller installed and no settings left over from an earlier test. */
  async function freshPage(path = "") {
    await open(baseUrl + path);
    await evaluate("localStorage.clear()");
    check((await install()) === "installed", "controller did not install on a fresh page");
  }

  async function test(name, run) {
    const slot = Math.max(0, testIndex - SEQUENTIAL_TESTS + 1) % shards;
    testIndex += 1;
    if (slot !== shard - 1) return;
    try {
      await run();
      console.log(`PASS ${name}`);
    } catch (error) {
      failures += 1;
      console.error(`FAIL ${name}: ${error.message}`);
    }
  }

  // ── Ad helpers ───────────────────────────────────────────────────────────────

  const adState = () => evaluate(`(() => {
    const v = document.getElementById("v");
    return { muted: v.muted, rate: v.playbackRate, hidden: v.style.opacity === "0", cover: !!document.getElementById("pvsc-ad-freeze-canvas") };
  })()`);

  async function showAd(text) {
    await evaluate(`(() => {
      const ad = document.createElement("div");
      ad.id = "ad"; ad.className = "atvwebplayersdk-ad-timer-countdown"; ad.textContent = ${JSON.stringify(text)};
      ad.style.cssText = "position:absolute;left:10px;top:10px;width:60px;height:20px";
      document.getElementById("player").appendChild(ad);
      ${control}.checkAndHandleAds();
      return true;
    })()`);
  }

  async function endAd() {
    await evaluate(`document.getElementById("ad")?.remove(), ${control}.checkAndHandleAds(), true`);
    await sleep(500);
    await evaluate(`${control}.checkAndHandleAds()`);
  }

  const isOpen = () => evaluate(`document.getElementById("pvsc-root").classList.contains("pvsc-menu-open")`);

  async function openMenu() {
    const point = await evaluate(`(() => { const r = document.querySelector(".pvsc-launcher").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 });
    await waitFor(isOpen, "the menu to open", 2000);
    await sleep(400);
  }

  // ── Install, subtitles, speed, ad shield, teardown ───────────────────────────

  await open(baseUrl);

  await test("installs once and is idempotent", async () => {
    check((await install()) === "installed", "first injection did not report 'installed'");
    check((await evaluate(`${control}.version`)) === version, "installed version does not match the script");
    check((await evaluate(`document.querySelectorAll("#pvsc-root").length`)) === 1, "expected one panel");
    check(!(await evaluate(`document.getElementById("pvsc-root").classList.contains("pvsc-no-video")`)), "panel stayed hidden although a video is present");
    check((await install()) === "already-installed", "second injection did not report 'already-installed'");
    check((await evaluate(`document.querySelectorAll("#pvsc-root").length`)) === 1, "second injection duplicated the panel");
  });

  // refresh() runs every idle tick. Rewriting the stylesheet each time forces a
  // document-wide style recalculation once a second for the whole session.
  await test("subtitle stylesheet is not rewritten while idle", async () => {
    await evaluate(`(() => {
      window.__styleWrites = 0;
      window.__styleObserver = new MutationObserver((records) => { window.__styleWrites += records.length; });
      window.__styleObserver.observe(document.getElementById("pvsc-subtitle-style"), { childList: true, characterData: true, subtree: true });
      return true;
    })()`);
    await sleep(3500);
    const writes = await evaluate("window.__styleWrites");
    await evaluate("window.__styleObserver.disconnect()");
    check(writes === 0, `stylesheet was rewritten ${writes} times in 3.5s`);
  });

  await test("subtitle toggle empties and restores the stylesheet", async () => {
    const length = () => evaluate(`document.getElementById("pvsc-subtitle-style").textContent.length`);
    const enabled = await length();
    check(enabled > 500, "stylesheet is unexpectedly small while enabled");
    await press("s");
    check((await length()) === 0, "stylesheet was not cleared when subtitles were switched off");
    await press("s");
    check((await length()) === enabled, "stylesheet was not restored when subtitles were switched on");
  });

  await test("existing caption line takes the configured colour", async () => {
    check((await css(`document.getElementById("staticCue")`, "color")) === "rgb(255, 204, 0)", "caption did not take the default yellow");
    check((await css(`document.getElementById("staticCue")`, "fontWeight")) === "700", "caption did not take the bold weight");
  });

  await test("new cue is styled, a title near the top is left alone", async () => {
    await evaluate(`(() => {
      const player = document.getElementById("player");
      const cue = document.createElement("div");
      cue.id = "newCue"; cue.className = "timedText"; cue.textContent = "Fresh line";
      cue.style.cssText = "position:absolute;left:150px;top:330px;width:500px;height:40px";
      const title = document.createElement("div");
      title.id = "title"; title.className = "timedText"; title.textContent = "Episode title";
      title.style.cssText = "position:absolute;left:100px;top:20px;width:500px;height:40px";
      player.append(cue, title);
      return true;
    })()`);
    await waitFor(() => evaluate(`document.getElementById("newCue").hasAttribute("data-pvsc-sub-cue")`), "the new cue to be stamped", 3000);
    check((await css(`document.getElementById("newCue")`, "color")) === "rgb(255, 204, 0)", "new cue was not coloured");
    await sleep(300);
    check(!(await evaluate(`document.getElementById("title").hasAttribute("data-pvsc-sub-cue")`)), "the episode title was stamped as a subtitle");
    check((await css(`document.getElementById("title")`, "color")) !== "rgb(255, 204, 0)", "the episode title picked up the subtitle colour");
  });

  await test("speed keys change the rate and are remembered", async () => {
    const rate = () => evaluate(`document.getElementById("v").playbackRate`);
    check((await rate()) === 1, "initial rate is not 1x");
    await press("]");
    check(Math.abs((await rate()) - 1.1) < 1e-9, "']' did not step the rate to 1.1x");
    await sleep(500);
    check((await evaluate(`localStorage.getItem("primeVideoSpeedControl.speed")`)) === "1.1", "speed was not persisted");
    await press("\\");
    check((await rate()) === 1, "'\\' did not reset the rate");
    await press("-");
    check(Math.abs((await rate()) - 0.9) < 1e-9, "'-' did not step the rate down");
    await press("\\");
  });

  await test("ad shield engages on a countdown and releases afterwards", async () => {
    await showAd("0:27");
    const engaged = await adState();
    // 16x, or the 8x fallback: a video with no source fires 'waiting' as soon as
    // the shield asks it to play, which is exactly the stall the fallback is for.
    check(engaged.muted && (engaged.rate === 16 || engaged.rate === 8) && engaged.hidden && engaged.cover, `shield did not engage: ${JSON.stringify(engaged)}`);

    await endAd();
    const released = await adState();
    check(!released.muted && released.rate === 1 && !released.hidden && !released.cover, `shield did not release: ${JSON.stringify(released)}`);
    await sleep(400);
    check(/^1 ads blocked/.test(await evaluate(`document.querySelector(".pvsc-stats").textContent`)), "the ad was not counted");
  });

  await test("ad shield ignores look-alike UI", async () => {
    await evaluate(`(() => {
      for (const name of ["loadTimer", "threadIndicator", "broadBreak"]) {
        const el = document.createElement("div");
        el.className = name; el.textContent = "0:27";
        el.style.cssText = "position:absolute;left:10px;top:60px;width:60px;height:20px";
        document.getElementById("player").appendChild(el);
      }
      ${control}.checkAndHandleAds();
      return true;
    })()`);
    const v = await evaluate(`({ muted: document.getElementById("v").muted, rate: document.getElementById("v").playbackRate, cover: !!document.getElementById("pvsc-ad-freeze-canvas") })`);
    check(!v.muted && v.rate === 1 && !v.cover, `shield engaged on ordinary UI: ${JSON.stringify(v)}`);
  });

  await test("destroy leaves nothing behind and the controller can reinstall", async () => {
    await evaluate(`${control}.destroy()`);
    const leftovers = await evaluate(`({
      globals: typeof window.__primeVideoSpeedControl,
      nodes: document.querySelectorAll("#pvsc-root, #pvsc-style, #pvsc-subtitle-style, #pvsc-ad-shield-style, #pvsc-ad-freeze-canvas, [data-pvsc-sub-cue], [data-pvsc-sub-root]").length,
      token: document.documentElement.style.getPropertyValue("--pvsc-sub-color") + document.documentElement.style.getPropertyValue("--pvsc-sub-lift")
    })`);
    check(leftovers.globals === "undefined" && leftovers.nodes === 0 && leftovers.token === "", `destroy left state behind: ${JSON.stringify(leftovers)}`);
    check((await install()) === "installed", "could not reinstall after destroy");
    await evaluate(`${control}.destroy()`);
  });

  // ── Ad detection in the languages Prime ships in ─────────────────────────────

  await test("ad countdown is recognised in other languages, and only as a countdown", async () => {
    await freshPage();
    for (const text of ["0:27", "27 s", "27 sec", "27 Sek.", "27 Sekunden", "27 seg", "27 secondes", "27 secondi", "27 saniye", "27 сек", "27 秒"]) {
      await showAd(text);
      const state = await adState();
      check(state.cover && state.muted, `'${text}' did not engage the shield`);
      await endAd();
    }
    for (const text of ["0:00", "0 Sek.", "Werbung", "3 Sekundenzeiger", "27 segway", ""]) {
      await showAd(text);
      const state = await adState();
      check(!state.cover && !state.muted, `'${text}' engaged the shield`);
      await evaluate(`document.getElementById("ad")?.remove(), true`);
    }
  });

  await test("ad skip buttons are pressed in other languages, plain skip controls only during an ad", async () => {
    await freshPage();
    await evaluate(`(() => {
      window.__skipClicks = [];
      for (const label of ["Werbung überspringen", "Passer la publicité", "Omitir anuncio", "Salta annuncio", "Pular anúncio", "Reklamı atla"]) {
        const button = document.createElement("button");
        button.setAttribute("aria-label", label);
        button.style.cssText = "position:absolute;left:10px;top:120px;width:90px;height:30px";
        button.addEventListener("click", () => window.__skipClicks.push(label));
        document.getElementById("player").appendChild(button);
      }
      return true;
    })()`);
    // An ordinary player control that merely says "skip" must be left alone
    // outside an ad break.
    await evaluate(`(() => {
      window.__forwardClicks = 0;
      const button = document.createElement("button");
      button.title = "Skip forward 10 seconds";
      button.style.cssText = "position:absolute;left:10px;top:160px;width:90px;height:30px";
      button.addEventListener("click", () => { window.__forwardClicks += 1; });
      document.getElementById("player").appendChild(button);
      return true;
    })()`);
    await sleep(1300);
    check((await evaluate("window.__forwardClicks")) === 0, "a plain skip-forward control was pressed outside an ad");
    await showAd("0:27");
    await sleep(200);
    const clicked = await evaluate("window.__skipClicks.length");
    check(clicked === 6, `expected all six localized ad-skip buttons to be pressed, got ${clicked}`);
    check((await evaluate("window.__forwardClicks")) === 1, "the generic skip control was not pressed during the ad");
    await endAd();
  });

  await test("the episode is back at its own speed the moment the countdown leaves", async () => {
    await freshPage();
    await press("]");
    await showAd("0:27");
    const after = await evaluate(`(async () => {
      document.getElementById("ad").remove();
      await new Promise((resolve) => setTimeout(resolve, 0));
      const v = document.getElementById("v");
      return { rate: v.playbackRate, covered: v.style.opacity === "0" };
    })()`);
    check(after.rate === 1.1, `the episode kept playing at ad speed: ${after.rate}x`);
    check(after.covered, "the cover came off before the end of the ad was confirmed");
    await waitFor(async () => !(await adState()).cover, "the cover to come off by itself", 2000);
  });

  await test("a video that leaves during an ad gets its sound and speed back", async () => {
    await freshPage();
    await showAd("0:27");
    await evaluate(`(() => {
      window.__old = document.getElementById("v");
      window.__old.remove();
      document.getElementById("ad").remove();
      return true;
    })()`);
    await waitFor(() => evaluate(`!window.__old.muted && window.__old.playbackRate === 1 && window.__old.style.opacity !== "0"`), "the removed video to be released", 3000);
    await waitFor(() => evaluate(`!document.getElementById("pvsc-ad-freeze-canvas")`), "the cover to go with it", 3000);
  });

  await test("an ad never presses the panel's own Skip intro button", async () => {
    await freshPage();
    await openMenu();
    await evaluate(`window.__own = 0, document.querySelector(".pvsc-skip").disabled = false,
      document.querySelector(".pvsc-skip").addEventListener("click", () => { window.__own += 1; }), true`);
    await showAd("0:27");
    await sleep(1200);
    check((await evaluate("window.__own")) === 0, "the shield pressed the controller's own button");
    await endAd();
  });

  await test("the speed keys are left to the page while it has no video", async () => {
    await freshPage();
    await evaluate(`document.getElementById("v").remove(), true`);
    await sleep(1200);
    const untouched = await evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "]", bubbles: true, cancelable: true }))`);
    check(untouched, "a key was swallowed on a page with nothing to control");
  });

  await test("the title is controlled after a preview that was playing first", async () => {
    await freshPage("play");
    await evaluate(`(async () => {
      const preview = document.getElementById("v");
      await preview.play();
      const title = preview.cloneNode(true);
      title.id = "title";
      preview.after(title);
      preview.pause();
      await title.play();
      return true;
    })()`);
    await sleep(1200);
    await press("]");
    check((await evaluate(`document.getElementById("title").playbackRate`)) === 1.1, "the speed went to the paused preview");
  });

  // ── Auto-skip ────────────────────────────────────────────────────────────────

  await test("auto-skip presses Skip intro, and can be switched off from the panel", async () => {
    await freshPage();
    const addSkip = (id) => evaluate(`(() => {
      window.__introClicks = window.__introClicks || 0;
      const button = document.createElement("button");
      button.id = ${JSON.stringify(id)}; button.className = "atvwebplayersdk-skip-button"; button.textContent = "Skip";
      button.style.cssText = "position:absolute;left:10px;top:200px;width:90px;height:30px";
      button.addEventListener("click", () => { window.__introClicks += 1; });
      document.getElementById("player").appendChild(button);
      ${control}.checkAndHandleAds();
      return true;
    })()`);
    const clicks = () => evaluate("window.__introClicks");

    await addSkip("first");
    check((await clicks()) === 1, "Skip intro was not pressed automatically");

    await evaluate(`${byLabel("Toggle automatic skipping")}.click()`);
    await sleep(400);
    check((await evaluate(`localStorage.getItem("primeVideoSpeedControl.autoSkip")`)) === "false", "the switch was not persisted");
    await addSkip("second");
    await sleep(200);
    check((await clicks()) === 1, "Skip intro was pressed although auto-skip is off");

    await press("n");
    check((await clicks()) >= 2, "the manual shortcut stopped working while auto-skip is off");

    const before = await clicks();
    await evaluate(`${byLabel("Toggle automatic skipping")}.click()`);
    await waitFor(async () => (await clicks()) > before, "auto-skip to resume when switched back on", 2000);
  });

  // ── Subtitle raise ───────────────────────────────────────────────────────────

  await test("subtitles can be raised, cleared and are never raised twice", async () => {
    await freshPage();
    const setLift = (value) => evaluate(`(() => {
      const input = ${byLabel("Raise subtitles, percent of the picture height")};
      input.value = ${JSON.stringify(String(value))};
      input.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    })()`);
    await evaluate(`(() => {
      const player = document.getElementById("player");
      const wrapper = document.createElement("div");
      wrapper.id = "wrapper"; wrapper.setAttribute("data-pvsc-sub-root", "");
      wrapper.style.cssText = "position:absolute;left:100px;top:300px;width:600px;height:100px";
      const nested = document.createElement("div");
      nested.id = "nested"; nested.className = "atvwebplayersdk-subtitle-text"; nested.textContent = "Nested line";
      wrapper.appendChild(nested);
      player.appendChild(wrapper);
      return true;
    })()`);
    const caption = `document.getElementById("staticCue").parentElement`;

    check((await css(caption, "translate")) === "none", "a caption moved although nothing was raised");
    check(!(await evaluate(`document.getElementById("pvsc-subtitle-style").textContent.includes("translate")`)), "the stylesheet carries a positioning rule at zero lift");

    await setLift(10);
    // The picture is the 800x450 fixture, so ten percent of it is 45px.
    check((await css(caption, "translate")) === "0px -45px", "the caption was not raised by ten percent of the picture");
    check((await css(`document.getElementById("wrapper")`, "translate")) === "0px -45px", "the stamped caption container was not raised");
    check((await css(`document.getElementById("nested")`, "translate")) === "none", "a caption inside a raised container was raised a second time");

    await setLift(90);
    await sleep(400);
    check((await evaluate(`localStorage.getItem("primeVideoSpeedControl.subtitleLift")`)) === "40", "the raise was not clamped to 40 percent");

    await setLift("");
    await sleep(400);
    check((await evaluate(`localStorage.getItem("primeVideoSpeedControl.subtitleLift")`)) === "40", "clearing the field moved the subtitles");

    await setLift(0);
    check((await css(caption, "translate")) === "none", "the caption stayed raised at zero");
    check(!(await evaluate(`document.getElementById("pvsc-subtitle-style").textContent.includes("translate")`)), "the positioning rule stayed in the stylesheet at zero lift");
  });

  // ── Real playback: time saved by speed, sleep timer ──────────────────────────

  const playing = () => evaluate(`(() => { const v = document.getElementById("v"); return !v.paused && v.readyState >= 3 && v.currentTime > 0.2; })()`);
  const paused = () => evaluate(`document.getElementById("v").paused`);
  const savedSeconds = () => evaluate(`${control}.stats().speedSavedSecs`);

  await test("time saved by speed counts only real, faster-than-normal playback", async () => {
    await freshPage("play");
    await evaluate(`document.getElementById("v").play()`);
    await waitFor(playing, "the media to start playing");

    // At 1x nothing is saved.
    await sleep(2500);
    check((await savedSeconds()) < 0.05, "time was credited at normal speed");

    await evaluate(`document.querySelector('.pvsc-rail button[data-speed="2"]').click()`);
    check((await evaluate(`document.getElementById("v").playbackRate`)) === 2, "the 2x preset did not apply");
    const start = await savedSeconds();
    await sleep(5500);
    const gained = (await savedSeconds()) - start;
    // 5.5s at 2x plays 11s of the title: 5.5s saved, less a tick not yet counted.
    check(gained > 4.25 && gained < 6.25, `expected about 5.5s saved after 5.5s at 2x, got ${gained.toFixed(2)}`);

    await evaluate(`document.getElementById("v").pause()`);
    await sleep(300);
    const whenPaused = await savedSeconds();
    await sleep(2500);
    check((await savedSeconds()) - whenPaused < 0.05, "time was credited while paused");

    // The figure survives the page going away and shows in the panel.
    await evaluate(`${control}.destroy()`);
    const stored = Number(await evaluate(`localStorage.getItem("primeVideoSpeedControl.speedTimeSavedSecs")`));
    check(stored >= 1, `the saved time was not persisted (stored ${stored})`);
    await install();
    check((await savedSeconds()) >= 1, "the saved time was not restored on the next install");
    check(/saved by speed/.test(await evaluate(`document.querySelector(".pvsc-stats").textContent`)), "the saved time is missing from the panel");
  });

  await test("sleep timer pauses playback, cycles through its presets and counts down", async () => {
    await freshPage("play");
    await evaluate(`document.getElementById("v").play()`);
    await waitFor(playing, "the media to start playing");

    const label = () => evaluate(`${byLabel("Sleep timer")}.textContent`);
    const labelIs = (text) => waitFor(async () => (await label()) === text, `the sleep label to read '${text}'`, 2000);

    await labelIs("Off");
    for (const expected of ["15m", "30m", "45m", "60m", "90m", "Off"]) {
      await evaluate(`${byLabel("Sleep timer")}.click()`);
      await labelIs(expected);
    }
    check(await playing(), "changing the timer interrupted playback");

    await evaluate(`${control}.setSleepTimer(0.03)`);
    await labelIs("1m");
    check(await playing(), "the timer fired early");
    await waitFor(paused, "the timer to pause playback", 6000);
    await labelIs("Off");

    // An ad break does not use up the timer: it waits for the episode to be back.
    await evaluate(`document.getElementById("v").play()`);
    await waitFor(playing, "playback to resume");
    await evaluate(`${control}.setSleepTimer(0.03)`);
    await showAd("0:27");
    await sleep(2600);
    check(!(await paused()), "the timer paused the ad instead of waiting for it to end");
    await endAd();
    await waitFor(paused, "the timer to pause once the ad ended", 5000);
  });

  // ── Speed per title ──────────────────────────────────────────────────────────

  await test("each title keeps its own speed as the page moves between titles", async () => {
    const first = "AAAAAAAAAA";
    const second = "BBBBBBBBBB";
    await open(`${baseUrl}detail/${first}/`);
    await evaluate("localStorage.clear()");
    check((await install()) === "installed", "controller did not install on a title page");

    const rate = () => evaluate(`document.getElementById("v").playbackRate`);
    const preset = (value) => evaluate(`document.querySelector('.pvsc-rail button[data-speed="${value}"]').click()`);
    // Prime Video is a single-page app: moving between titles rewrites the
    // address without loading a page.
    const goTo = (path) => evaluate(`history.pushState({}, "", ${JSON.stringify(path)}), true`);
    const rateBecomes = (expected, what) => waitFor(async () => (await rate()) === expected, what, 4000);

    await preset(1.5);
    check((await rate()) === 1.5, "the preset did not apply");

    // A title with no history of its own inherits the speed in use, as before.
    await goTo(`/detail/${second}/`);
    await sleep(1600);
    check((await rate()) === 1.5, "an unknown title did not inherit the current speed");

    await preset(2);
    await goTo(`/detail/${first}/`);
    await rateBecomes(1.5, "the first title to return to its own speed");
    await goTo(`/detail/${second}/`);
    await rateBecomes(2, "the second title to return to its own speed");

    // A page that is not a title neither changes the speed nor forgets anything.
    await goTo("/");
    await sleep(1600);
    check((await rate()) === 2, "leaving the title pages changed the speed");

    // The remembered speed is there from the first moment of a fresh load, and
    // the "last used" speed follows the title.
    await open(`${baseUrl}detail/${first}/`);
    check((await install()) === "installed", "controller did not install on the reloaded title");
    check((await rate()) === 1.5, "a reload did not restore the title's speed");
    await sleep(400);
    check((await evaluate(`localStorage.getItem("primeVideoSpeedControl.speed")`)) === "1.5", "the last-used speed was not kept");
  });

  await test("only the most recent titles are remembered", async () => {
    await open(`${baseUrl}detail/AAAAAAAAAA/`);
    await evaluate("localStorage.clear()");
    check((await install()) === "installed", "controller did not install");
    // Ids made only of digits are integer-like; the order they were remembered
    // in must still be the order they are forgotten in.
    const id = (index) => String(1000000000 + index);
    for (let index = 0; index < 120; index += 1) {
      await evaluate(`history.pushState({}, "", "/detail/${id(index)}/"), true`);
      await press("]");
    }
    await sleep(500);
    const stored = JSON.parse(await evaluate(`localStorage.getItem("primeVideoSpeedControl.titleSpeeds")`));
    const keys = stored.map(([key]) => key);
    check(keys.length === 100, `expected 100 remembered titles, found ${keys.length}`);
    check(keys[0] === id(20) && keys[99] === id(119), `the wrong titles were forgotten: kept ${keys[0]} to ${keys[99]}`);
    check(stored.every(([, value]) => value >= 0.25 && value <= 4), "a remembered speed is outside the allowed range");
  });

  await test("corrupt remembered speeds are ignored", async () => {
    await open(`${baseUrl}detail/CCCCCCCCCC/`);
    await evaluate("localStorage.clear()");
    await evaluate(`localStorage.setItem("primeVideoSpeedControl.titleSpeeds", '{"not":"an array"}')`);
    check((await install()) === "installed", "controller failed to install over corrupt data");
    check((await evaluate(`document.getElementById("v").playbackRate`)) === 1, "corrupt data changed the speed");
    await evaluate(`${control}.destroy()`);
    await evaluate(`localStorage.setItem("primeVideoSpeedControl.titleSpeeds", '[["CCCCCCCCCC", 99], ["DDDDDDDDDD", "fast"], [7, 1.5]]')`);
    check((await install()) === "installed", "controller failed to install over out-of-range data");
    check((await evaluate(`document.getElementById("v").playbackRate`)) === 1, "an out-of-range speed was applied");
  });

  // ── Language and layout ──────────────────────────────────────────────────────

  await test("the panel speaks Turkish when the browser does, and English otherwise", async () => {
    await open(baseUrl);
    const userAgent = await evaluate("navigator.userAgent");
    await send("Emulation.setUserAgentOverride", { userAgent, acceptLanguage: "tr-TR" });
    try {
      await freshPage();
      check((await evaluate("navigator.language")) === "tr-TR", "the language override did not take effect");
      check((await evaluate(`document.querySelector(".pvsc-launcher").title`)) === "Oynatma hızı ve altyazı kontrolleri", "launcher title is not Turkish");
      check((await evaluate(`${byLabel("Altyazı stilini aç/kapat")}.previousSibling.textContent`)) === "Altyazı", "subtitle switch is not Turkish");
      check((await evaluate(`[...document.querySelectorAll("[data-backdrop]")].map((el) => el.textContent).join()`)) === "Yok,Hafif,Dolu", "the backdrop choices are not Turkish");
      check((await evaluate(`document.querySelector(".pvsc-swatch").getAttribute("aria-label")`)) === "Sarı", "swatch name is not Turkish");
      check(/reklam engellendi/.test(await evaluate(`document.querySelector(".pvsc-stats").textContent`)), "the statistics are not Turkish");
    } finally {
      await send("Emulation.setUserAgentOverride", { userAgent, acceptLanguage: "en-US" });
    }
    await freshPage();
    check((await evaluate(`document.querySelector(".pvsc-launcher").title`)) === "Playback speed and subtitle controls", "English did not come back");
  });

  // Every row has to be visible at once, with its text unclipped, on a phone held
  // either way up.
  for (const [name, language, viewport] of [
    ["phone landscape, English", "en-US", { width: 724, height: 332 }],
    ["phone landscape, Turkish", "tr-TR", { width: 724, height: 332 }],
    ["small phone portrait, Turkish", "tr-TR", { width: 360, height: 592 }],
    ["phone portrait, English", "en-US", { width: 390, height: 780 }],
    ["phone portrait, Turkish", "tr-TR", { width: 390, height: 780 }]
  ]) {
    await test(`the panel fits the screen: ${name}`, async () => {
      await open(baseUrl);
      const userAgent = await evaluate("navigator.userAgent");
      await send("Emulation.setUserAgentOverride", { userAgent, acceptLanguage: language });
      await send("Emulation.setDeviceMetricsOverride", { ...viewport, deviceScaleFactor: 1, mobile: true });
      await send("Emulation.setTouchEmulationEnabled", { enabled: true });
      try {
        await freshPage();
        await openMenu();
        const fit = await evaluate(`(() => {
          const panel = document.querySelector(".pvsc-panel");
          const launcher = document.querySelector(".pvsc-launcher").getBoundingClientRect();
          const covers = panel.getBoundingClientRect();
          const overflowing = [...panel.querySelectorAll("button, input, span")].filter((el) => el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0)
            .map((el) => el.className + ":" + el.textContent);
          return { vertical: panel.scrollHeight - panel.clientHeight, horizontal: panel.scrollWidth - panel.clientWidth, overflowing,
                   panelHeight: Math.round(panel.getBoundingClientRect().height), viewportHeight: innerHeight,
                   launcherCovered: launcher.right > covers.left && launcher.bottom > covers.top && launcher.top < covers.bottom };
        })()`);
        check(fit.horizontal <= 0, `the panel overflows sideways: ${JSON.stringify(fit)}`);
        check(fit.overflowing.length === 0, `text is clipped in: ${JSON.stringify(fit.overflowing)}`);
        check(fit.panelHeight <= fit.viewportHeight, `the panel is taller than the screen: ${JSON.stringify(fit)}`);
        // A sheet may scroll on a screen this short, but never cover its own button.
        check(fit.vertical <= 0 || viewport.height < 600, `the panel scrolls: ${JSON.stringify(fit)}`);
        check(!fit.launcherCovered, "the sheet covers the launcher, its own close button");

        // The idle tick re-places the panel every second; nothing may move.
        const seen = new Set();
        for (let sample = 0; sample < 12; sample += 1) {
          seen.add(await evaluate(`Math.round(document.querySelector(".pvsc-launcher").getBoundingClientRect().left)`));
          await sleep(200);
        }
        check(seen.size === 1, `the launcher moves by itself while the menu is open: ${[...seen]}`);
      } finally {
        await send("Emulation.clearDeviceMetricsOverride");
        await send("Emulation.setTouchEmulationEnabled", { enabled: false });
        await send("Emulation.setUserAgentOverride", { userAgent, acceptLanguage: "en-US" });
      }
    });
  }

  // ── Panel: placement, keyboard, themes ───────────────────────────────────────

  await test("the panel opens on screen wherever the launcher was dragged", async () => {
    const box = () => evaluate(`(() => { const r = document.querySelector(".pvsc-panel").getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: innerWidth, height: innerHeight }; })()`);
    try {
      for (const [width, height, left, top] of [
        [1280, 720, 20, 80], [1280, 720, 1190, 80], [1280, 720, 900, 660], [1280, 720, 20, 660],
        [1280, 700, 600, 330], [1000, 480, 500, 220], [800, 400, 300, 180]
      ]) {
        await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
        await open(baseUrl);
        await evaluate(`localStorage.clear(), localStorage.setItem("primeVideoSpeedControl.position", '${JSON.stringify({ left, top })}')`);
        await install();
        await openMenu();
        const at = await box();
        check(at.left >= 7 && at.top >= 7 && at.right <= at.width - 7 && at.bottom <= at.height - 7,
          `launcher at ${left},${top} in ${width}x${height} opened the panel off screen: ${JSON.stringify(at)}`);
      }
    } finally {
      await send("Emulation.clearDeviceMetricsOverride");
    }
  });

  await test("dragging the launcher off an open sheet carries it along", async () => {
    await send("Emulation.setDeviceMetricsOverride", { width: 724, height: 332, deviceScaleFactor: 1, mobile: true });
    await send("Emulation.setTouchEmulationEnabled", { enabled: true });
    try {
      await freshPage();
      await openMenu();
      const centre = () => evaluate(`(() => { const r = document.querySelector(".pvsc-launcher").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
      const from = await centre();
      const to = { x: from.x - 120, y: from.y + 40 };
      const mouse = (type, { x, y }) => send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: 1, clickCount: 1 });
      await mouse("mousePressed", from);
      await mouse("mouseMoved", { x: from.x - 60, y: from.y + 20 });
      await mouse("mouseMoved", to);
      await mouse("mouseReleased", to);
      await sleep(500);
      const at = await centre();
      check(!(await isOpen()), "the sheet stayed open over the drag");
      check(Math.abs(at.x - to.x) <= 2 && Math.abs(at.y - to.y) <= 2, `dropped at ${JSON.stringify(to)}, the launcher sits at ${JSON.stringify(at)}`);
    } finally {
      await send("Emulation.clearDeviceMetricsOverride");
      await send("Emulation.setTouchEmulationEnabled", { enabled: false });
    }
  });

  const pressKey = async (key, code, text) => {
    await send("Input.dispatchKeyEvent", { type: "keyDown", key, code: key, windowsVirtualKeyCode: code, ...(text ? { text } : {}) });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key, code: key, windowsVirtualKeyCode: code });
    await sleep(100);
  };

  await test("the panel works from the keyboard and closes completely", async () => {
    await freshPage();
    await evaluate(`window.__pageKeys = 0, document.addEventListener("keydown", (event) => { if (event.key === "Enter") window.__pageKeys += 1; }), document.querySelector(".pvsc-launcher").focus()`);
    await pressKey("Enter", 13, "\r");
    check(await isOpen(), "Enter on the launcher did not open the panel");
    await evaluate(`document.querySelector('.pvsc-rail button[data-speed="1.5"]').focus()`);
    await pressKey("Enter", 13, "\r");
    check((await evaluate(`document.getElementById("v").playbackRate`)) === 1.5, "Enter did not press the focused speed");
    check((await evaluate("window.__pageKeys")) === 0, "the page also saw the key and could act on it");

    await pressKey("Escape", 27);
    check(!(await isOpen()), "Escape did not close the panel");
    check(await evaluate(`document.activeElement === document.querySelector(".pvsc-launcher")`), "focus did not return to the launcher");
    await sleep(300);
    check((await css(`document.querySelector(".pvsc-panel")`, "visibility")) === "hidden", "the closed panel can still be reached");
  });

  await test("typed subtitle sizes are clamped and the field shows what applies", async () => {
    await freshPage();
    const field = byLabel("Subtitle size, percent");
    for (const [typed, applied] of [["900", "400"], ["5", "50"], ["", "50"]]) {
      await evaluate(`${field}.value = "${typed}", ${field}.dispatchEvent(new Event("change", { bubbles: true })), true`);
      await waitFor(async () => (await evaluate(`${field}.value`)) === applied, `'${typed}' to become ${applied}`, 1500);
    }
    await evaluate(`${byLabel("Larger subtitles")}.click()`);
    await waitFor(async () => (await evaluate(`${field}.value`)) === "60", "the step button to raise the size", 1500);
  });

  await test("a subtitle colour saved by an older version stays selected", async () => {
    await open(baseUrl);
    await evaluate(`localStorage.clear(), localStorage.setItem("primeVideoSpeedControl.subtitleColor", "#00ff66")`);
    await install();
    check((await evaluate(`document.querySelector(".pvsc-swatch.pvsc-on")?.getAttribute("aria-label")`)) === "Green", "the old green is no longer selected");
  });

  await test("Skip intro can only be pressed while there is something to skip", async () => {
    await freshPage();
    await evaluate(`${byLabel("Toggle automatic skipping")}.click()`);
    await openMenu();
    check(await evaluate(`document.querySelector(".pvsc-skip").disabled`), "the button is enabled with nothing to skip");
    await evaluate(`(() => {
      const button = document.createElement("button");
      button.className = "atvwebplayersdk-skip-button"; button.textContent = "Skip";
      button.style.cssText = "position:absolute;left:10px;top:200px;width:90px;height:30px";
      button.addEventListener("click", () => { window.__skipped = true; });
      document.getElementById("player").appendChild(button);
      return true;
    })()`);
    await waitFor(() => evaluate(`!document.querySelector(".pvsc-skip").disabled`), "the button to become available", 3000);
    await evaluate(`document.querySelector(".pvsc-skip").click()`);
    check(await evaluate("window.__skipped === true"), "the button did not press Prime's");
  });

  await test("every theme is readable, remembered and survives a bad saved value", async () => {
    await freshPage();
    const ids = await evaluate(`[...document.querySelectorAll("[data-theme]")].map((el) => el.getAttribute("data-theme"))`);
    check(ids.length >= 5, `expected at least five themes, got ${ids}`);
    const channel = (value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    const luminance = (hex) => [0.2126, 0.7152, 0.0722]
      .reduce((sum, weight, i) => sum + weight * channel(parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) / 255), 0);
    const contrast = (a, b) => {
      const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
      return (light + 0.05) / (dark + 0.05);
    };
    for (const id of ids) {
      await evaluate(`document.querySelector('[data-theme="${id}"]').click()`);
      await sleep(100);
      const colors = await evaluate(`(() => { const s = getComputedStyle(document.getElementById("pvsc-root"));
        return Object.fromEntries(["surface","raised","hover","press","text","dim","track","accent","on-accent"].map((n) => [n, s.getPropertyValue("--pvsc-" + n).trim()])); })()`);
      for (const [front, back, least] of [
        ["text", "surface", 4.5], ["text", "raised", 4.5], ["text", "hover", 4.5], ["text", "press", 4.5],
        ["dim", "surface", 4.5], ["dim", "raised", 4.5], ["accent", "raised", 4.5], ["accent", "hover", 4.5],
        ["on-accent", "accent", 4.5], ["track", "surface", 3], ["accent", "surface", 3]
      ]) {
        const ratio = contrast(colors[front], colors[back]);
        check(ratio >= least, `${id}: ${front} on ${back} is ${ratio.toFixed(2)}:1, needs ${least}:1`);
      }
    }
    await sleep(400);
    const last = ids.at(-1);
    await evaluate(`${control}.destroy()`);
    await install();
    check((await evaluate(`document.getElementById("pvsc-root").getAttribute("data-pvsc-theme")`)) === last, "the chosen theme was not restored");

    await evaluate(`${control}.destroy(), localStorage.setItem("primeVideoSpeedControl.theme", "no-such-theme")`);
    await install();
    check((await evaluate(`document.getElementById("pvsc-root").getAttribute("data-pvsc-theme")`)) === ids[0], "an unknown theme did not fall back to the default");
  });

  // ── Installation edge cases ──────────────────────────────────────────────────

  // The Android host injects before the parser has created <html>, and CDP's
  // script-on-new-document does the same on desktop. Until this was deferred,
  // that injection threw and the page was left with no controller.
  await test("installs when injected before the document exists", async () => {
    await open("about:blank");
    await send("Page.enable");
    const { identifier } = await send("Page.addScriptToEvaluateOnNewDocument", { source: script });
    try {
      await send("Page.navigate", { url: baseUrl });
      await waitFor(() => evaluate(`!!${control}?.installed`).catch(() => false), "the controller to install from a document-start script", 8000);
      check((await evaluate(`document.querySelectorAll("#pvsc-root").length`)) === 1, "expected one panel");
      check((await evaluate(`${control}.version`)) === version, "installed version does not match the script");
    } finally {
      await send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    }
  });

  // No origin means no localStorage; touching it throws. The panel must still come up.
  await test("installs on a page where storage is blocked", async () => {
    await open("data:text/html,<video></video>");
    check((await evaluate(`(() => { try { localStorage.length; return "available"; } catch { return "blocked"; } })()`)) === "blocked", "fixture unexpectedly has storage");
    check((await install()) === "installed", "controller failed to install without storage");
    check((await evaluate(`!!document.getElementById("pvsc-root")`)), "panel is missing without storage");
  });

  socket.close();
} catch (error) {
  failures += 1;
  console.error(`FAIL harness: ${error.stack || error.message}`);
} finally {
  await shutdown();
}

process.exit(failures === 0 ? 0 : 1);
