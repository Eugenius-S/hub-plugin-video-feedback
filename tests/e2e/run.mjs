// A recording in a real headless Chrome: a canvas instead of the screen, an oscillator instead of the microphone, a fake
// server instead of the hub. Run: node tests/e2e/run.mjs [scenario]  (Chrome comes from VF_CHROME or the usual places;
// no Chrome: exit code 77, "skipped"). Chrome gets its own throwaway profile and a random debugging port (port 0).
// The page is served from the plugin folder; the harness hub has no language (so en) until a scenario sets hub.lang.
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import zlib from "node:zlib";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CHROMES = [process.env.VF_CHROME, "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome", "/usr/bin/chromium"].filter(Boolean);
const chrome = CHROMES.find((p) => fs.existsSync(p));
if (!chrome) { console.log("no Chrome - skipped"); process.exit(77); }

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const until = async (fn, what, ms = 60000) => {
  const t = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t > ms) throw new Error(`timed out waiting for: ${what}`);
    await sleep(200);
  }
};
const check = (cond, what) => { if (!cond) throw new Error(`WRONG: ${what}`); console.log(`ok  ${what}`); };

// ───── fake hub: caches nothing, can "restart" in the middle of a video upload ─────
function newHub(opts = {}) {
  const s = { uploads: [], sends: [], voice: 0, restarts: 0, port: 0, server: null, connections: new Set(), ...opts };
  s.dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-hub-"));
  s.handler = (req, res) => {
    const url = new URL(req.url, "http://x");
    if (req.method === "GET") {
      const file = url.pathname === "/" ? "tests/e2e/harness.html" : url.pathname.slice(1);
      const full = file === "style.css" && process.env.VF_CSS ? path.resolve(process.env.VF_CSS) : path.join(ROOT, file);   // VF_CSS: a stylesheet to compare against (before/after snapshots)
      if ((!full.startsWith(ROOT) && !process.env.VF_CSS) || !fs.existsSync(full)) { res.writeHead(404); return res.end(); }
      const type = { ".js": "text/javascript", ".html": "text/html", ".css": "text/css" }[path.extname(full)] || "application/octet-stream";
      res.writeHead(200, { "Content-Type": type + "; charset=utf-8", "Cache-Control": "no-store" });
      return res.end(fs.readFileSync(full));
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf-8") || "{}"); } catch { /* not JSON */ }
      const reply = (code, obj) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
      if (url.pathname === "/api/voice") {
        const n = ++s.voice;
        s.busy = (s.busy || 0) + 1;
        s.maxBusy = Math.max(s.maxBusy || 0, s.busy);
        const sum = zlib.crc32 ? String(zlib.crc32(String(body.data || ""))) : String(String(body.data || "").length);
        s.sums = s.sums || [];
        if (s.sums.includes(sum)) s.again = (s.again || 0) + 1;
        s.sums.push(sum);
        if (n <= (s.voiceSilent || 0)) { s.busy--; s.quiet = (s.quiet || 0) + 1; return reply(422, { error: "no speech" }); }
        // voiceDown: the recognizer refuses everything until a scenario takes it back
        if (s.voiceDown) return setTimeout(() => { s.busy--; reply(502, { error: "speech recognition did not work", reason: "HTTP 503: the service is overloaded." }); }, s.voiceDownDelay || 0);
        if (n <= (s.voiceFail || 0)) { s.busy--; s.failed = (s.failed || 0) + 1; return reply(502, { error: "the engine is restarting" }); }
        return setTimeout(() => { s.busy--; s.heard = (s.heard || 0) + 1; reply(200, { text: `phrase ${s.heard}` }); }, s.voiceDelay || 0);
      }
      if (url.pathname === "/api/upload") {
        if (s.audioDown && /^voice-/.test(body.name || "")) { s.audioRefused = (s.audioRefused || 0) + 1; return reply(503, { error: "hub busy" }); }
        if (s.dieOnVideo && /^screen-video/.test(body.name || "") && s.restarts < s.dieOnVideo) {
          s.restarts++;
          return s.restart();   // the hub restarted in the middle of a video upload: the connection drops, the port is silent for 3 s
        }
        const data = Buffer.from(body.data || "", "base64");
        const p = path.join(s.dir, `${s.uploads.length}-${body.name}`);
        fs.writeFileSync(p, data);
        s.uploads.push({ name: body.name, mime: body.mime, size: data.length, path: p });
        return reply(200, { path: p, name: body.name, mime: body.mime, size: data.length });
      }
      if (url.pathname === "/__send") {
        if (s.failSends) { s.failSends--; return reply(503, { error: "hub busy" }); }
        s.sends.push(body);
        if (s.holdFirstSend && s.sends.length === 1) return;   // accepted, but its receipt did not reach the tab
        return reply(200, { ok: true });
      }
      reply(404, { error: "not found" });
    });
  };
  s.listen = () => new Promise((ok) => {
    s.server = http.createServer(s.handler);
    s.server.on("connection", (c) => { s.connections.add(c); c.on("close", () => s.connections.delete(c)); });
    s.server.listen(s.port, "127.0.0.1", () => { s.port = s.server.address().port; ok(); });
  });
  // gallery: a fake Motion Gallery on the hub port + 12 (where the plugin looks for it), with CORS: the page is another origin
  s.listenGallery = () => new Promise((ok, bad) => {
    const g = http.createServer((req, res) => {
      const url = new URL(req.url, "http://x");
      const head = { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" };
      if (url.pathname === "/gallery.json") {
        res.writeHead(200, { ...head, "Content-Type": "application/json" });
        return res.end(JSON.stringify({ ready: true, configured: true, items: GALLERY }));
      }
      const m = /^\/posters\/(\d+)\.svg$/.exec(url.pathname);
      if (m) {
        res.writeHead(200, { ...head, "Content-Type": "image/svg+xml" });
        return res.end(`<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="hsl(${m[1] * 70} 60% 50%)"/></svg>`);
      }
      res.writeHead(404, head);
      res.end();
    });
    g.on("error", bad);
    g.listen(s.port + 12, "127.0.0.1", () => { s.galleryServer = g; ok(); });
  });
  const listenOnly = s.listen;
  s.listen = async () => {
    if (!s.gallery || s.galleryServer) return listenOnly();
    for (let i = 0; i < 20; i++) {   // the hub port + 12 must be free too
      s.port = 0;
      await listenOnly();
      if (s.port + 12 > 65535) { s.server.close(); continue; }
      try { await s.listenGallery(); return; } catch { s.server.close(); }
    }
    throw new Error("no free pair of ports for the hub and the gallery");
  };
  s.restart = () => {
    for (const c of s.connections) c.destroy();
    s.server.close();
    setTimeout(() => s.listen(), 3000);
  };
  s.close = () => { for (const c of s.connections) c.destroy(); s.server?.close(); s.galleryServer?.close(); s.galleryServer?.closeAllConnections?.(); };
  return s;
}

const GALLERY = [
  { slug: "fade-in", title: "Soft fade in", tags: ["fade"], duration: 2.4, poster: "/posters/1.svg" },
  { slug: "slide-up", title: "Slide up", tags: ["move"], duration: 1.8, poster: "/posters/2.svg" },
  { slug: "bounce", title: "Bounce pop", tags: ["spring"], duration: 3, poster: "/posters/3.svg" },
  { slug: "typewriter", title: "Typewriter text", tags: ["text"], duration: 65, poster: "/posters/4.svg" },
];

// ───── Chrome over CDP ─────
// VF_SHOT_DIR: a few snapshots of the full screen and the floating island, for showing (numbered in the order taken)
let shotN = 0;
const shotOf = async (b, name, clip) => {
  const dir = process.env.VF_SHOT_DIR;
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
  await sleep(250);
  fs.writeFileSync(`${dir}/${String(++shotN).padStart(2, "0")}-${name}.png`, Buffer.from((await b.page("Page.captureScreenshot", clip ? { format: "png", clip: { ...clip, scale: 2 } } : { format: "png" })).data, "base64"));
};
// launch() and close(), one piece (from here to the end of launch): no Chrome of a run outlives it. With
// --remote-debugging-pipe Chrome quits when the pipe (fd 3 and 4) closes, and it closes when node is gone, however it went,
// SIGKILL included. The rest kills it at once and removes the profile this run made.
const running = new Map();   // the Chrome process -> its throwaway profile
function killChrome(proc) {
  const dir = running.get(proc);
  if (!dir) return;
  running.delete(proc);
  try { proc.kill("SIGKILL"); } catch { /* already gone */ }   // not SIGTERM: process.exit may follow at once, a loaded machine leaves the browser behind
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* throwaway anyway */ }
}
process.on("exit", () => { for (const proc of [...running.keys()]) killChrome(proc); });
for (const s of ["SIGHUP", "SIGINT", "SIGTERM", "SIGALRM"]) process.on(s, () => process.exit(143));   // "exit" does not fire on a signal by itself

async function launch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-chrome-"));   // a fresh profile: the cache of an old main.js does not interfere
  const mode = process.env.VF_HEADED ? ["--window-position=60,40", "--window-size=1296,800"] : ["--headless=new"];   // VF_HEADED: a real window with the GPU
  const proc = spawn(chrome, [...mode, "--remote-debugging-port=0", "--remote-debugging-pipe", `--user-data-dir=${dir}`, "--no-first-run",
    "--no-default-browser-check", "--autoplay-policy=no-user-gesture-required", "--disable-extensions",
    // a throwaway profile must not touch the real Keychain: on macOS Chrome asks to create/unlock it (a system dialog)
    "--use-mock-keychain", "--password-store=basic", "--disable-features=MacAppCodeSignClone", ...(process.env.VF_FLAGS ? process.env.VF_FLAGS.split(" ") : []), "about:blank"],
  { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] });
  running.set(proc, dir);
  for (const pipe of [proc.stdio[3], proc.stdio[4]]) pipe?.on("error", () => { /* Chrome is gone */ });
  const connect = async () => {
    const ws = await new Promise((ok, bad) => {
      let err = "";
      proc.stderr.on("data", (d) => { err += d; const m = /DevTools listening on (ws:\/\/\S+)/.exec(err); if (m) ok(m[1]); });
      proc.on("error", bad);
      proc.on("exit", () => bad(new Error("Chrome exited: " + err.slice(-500))));
    });
    const browser = new WebSocket(ws);
    await new Promise((ok, bad) => { browser.onopen = ok; browser.onerror = () => bad(new Error("no connection to Chrome")); });
    let id = 0;
    const waiting = new Map();
    // a reload after a trusted click would stop on the "leave the page?" dialog of a running recording: accept it
    browser.onmessage = (m) => {
      const j = JSON.parse(m.data);
      waiting.get(j.id)?.(j);
      if (j.method === "Page.javascriptDialogOpening") browser.send(JSON.stringify({ id: ++id, method: "Page.handleJavaScriptDialog", params: { accept: true }, sessionId: j.sessionId }));
    };
    const send = (method, params = {}, sessionId) => new Promise((ok, bad) => {
      const n = ++id;
      waiting.set(n, (j) => (j.error ? bad(new Error(JSON.stringify(j.error))) : ok(j.result)));
      browser.send(JSON.stringify({ id: n, method, params, sessionId }));
    });
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    const page = (method, params) => send(method, params, sessionId);
    await page("Page.enable");
    await page("Runtime.enable");
    const ev = async (expr) => {
      const r = await page("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error("page: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
      return r.result.value;
    };
    return { page, ev, send, close: () => { try { browser.close(); } catch { /* already closed */ } killChrome(proc); } };
  };
  let timer;
  const late = new Promise((_, bad) => { timer = setTimeout(() => bad(new Error("Chrome did not start")), Number(process.env.VF_START_MS || 60000)); });
  try {
    return await Promise.race([connect(), late]);   // any failure of the start, a silent one too, closes this Chrome
  } catch (e) {
    killChrome(proc);
    throw e;
  } finally { clearTimeout(timer); }
}

const held = (b) => b.ev("document.documentElement.hasAttribute('data-hub-hold')");
const phase = (b) => b.ev("globalThis.__videoFeedback?.()?.phase || null");

async function load(b, h, query = "") {
  await b.page("Page.navigate", { url: `http://127.0.0.1:${h.port}/${query}` });
  await until(() => b.ev("window.__ready === true").catch(() => false), "the harness page");
  // the island floats out into its own window at once where the browser has one: scenarios about the island on the page have
  // none (the ones about the window put a fake in, see fakePip)
  await b.ev("Object.defineProperty(window, 'documentPictureInPicture', { configurable: true, value: undefined }); 0");
}

async function record(b, seconds) {
  await b.ev("window.__root.querySelector('.vf-btn').click()");
  await until(async () => (await phase(b)) === "rec", "recording is running", 20000);
  await sleep(seconds * 1000);
}

const isWebm = (p) => { const b = fs.readFileSync(p); return b.length > 1000 && b.readUInt32BE(0) === 0x1a45dfa3; };
const videos = (h) => h.uploads.filter((u) => /^screen-video/.test(u.name)).sort((a, b) => (a.name < b.name ? -1 : 1));

// 1. a normal stop: the video arrives as a file, the path is in the message text
async function normal() {
  const h = newHub();
  await h.listen();
  const b = await launch();
  try {
    await load(b, h);
    await record(b, 6);
    check(await held(b), "while recording, the page is held (data-hub-hold)");
    await b.ev("window.__root.querySelector('.vf-btn').click()");
    await until(() => h.sends.length, "the message in the chat");
    const text = h.sends[0].text;
    const vids = videos(h);
    check(vids.length === 1, `the video was uploaded as one file (${vids.length})`);
    check(vids.length === 1 && isWebm(vids[0].path), "it is a real webm");
    check(text.startsWith("Video feedback, "), "the message is in English by default");
    check(/“phrase \d+”/.test(text), "the phrase is in English quotes");
    check(!text.includes("The video was not saved"), "the text does not say \"The video was not saved\"");
    check(vids.length === 1 && text.includes(vids[0].path), "the text has the video path");
    check(h.uploads.some((u) => /^screen-.*\.jpg$/.test(u.name)), "the frames arrived too");
    check(h.sends.length === 1, "one message");
    await until(async () => !(await held(b)), "the page is released after delivery", 10000);
    check(true, "after a confirmed delivery the page is released");
  } finally { b.close(); h.close(); }
}

// 1d. the shared hub (1.9.4, no composer.tools): the button stands above the input (session.composer), the recording goes as an
// owner message through hub.send to the open session, with the video and the frames, one message
async function sharedCore() {
  const h = newHub();
  await h.listen();
  const b = await launch();
  try {
    await load(b, h, "?core=release");
    check(await b.ev("window.__place") === "session.composer", "the button asks for the slot above the input");
    check(await b.ev("!!window.__root.querySelector('.vf-btn')"), "the camera button is drawn");
    await record(b, 4);
    await b.ev("window.__root.querySelector('.vf-btn').click()");
    await until(() => h.sends.length, "the message in the chat");
    const m = h.sends[0];
    check(m.session === "chat", `it goes to the open session (${m.session})`);
    check(typeof m.client_id === "string" && m.client_id, "with a client id (the core drops a repeat of it)");
    check(m.text.startsWith("Video feedback, "), "the text is the recording's");
    check(Array.isArray(m.attachments) && m.attachments.length > 0, `the frames go as attachments (${m.attachments?.length})`);
    const vids = videos(h);
    check(vids.length === 1 && m.text.includes(vids[0].path), "the video path is in the text");
    check(h.sends.length === 1, "one message");
  } finally { b.close(); h.close(); }
}

// The core accepted the send before the page reloaded. The resumed recording must use the same client ID.
async function reloadAfterAccept() {
  const h = newHub({ holdFirstSend: true });
  await h.listen();
  const b = await launch();
  try {
    await load(b, h, "?core=release");
    await record(b, 2);
    await b.ev("window.__root.querySelector('.vf-btn').click()");
    await until(() => h.sends.length === 1, "the first message accepted without a receipt");
    await load(b, h, "?core=release");
    await until(async () => {
      // The real page redraws the plugin slot as the chat updates.
      await b.ev("window.__slot.render(window.__root, { voice: true }, window.__ctx); 0");
      return h.sends.length >= 2;
    }, "the recording retried after the reload", 15000);
    const [first, retry] = h.sends;
    check(first.client_id && retry.client_id === first.client_id, "the retry kept the original client ID");
    check(first.session === retry.session, "the retry kept the original destination");
    check(videos(h).length === 1, "the video was uploaded once");
    await until(async () => !(await held(b)), "the page is released after delivery", 10000);
  } finally { b.close(); h.close(); }
}

// 1e. the shared hub's dock: the camera stands in the field's bottom row before the mic, not in a card of its own above the
// field (Clean draws session.composer's host as a card): the slot root stays empty and the host is not shown; the core's
// redraw of the row drops the button and it comes back; a new snapshot draws no second one
async function fieldRow() {
  const h = newHub();
  await h.listen();
  const b = await launch();
  try {
    await load(b, h, "?core=release&dock");
    const where = `(() => { const bar = document.querySelector("form.composer > .bar"), k = [...bar.children];
      const btn = document.querySelectorAll(".vf-btn"), host = document.querySelector(".slot-host.composer");
      return { n: btn.length, inBar: !!btn[0]?.closest(".bar"), beforeMic: k.indexOf(btn[0]?.closest(".bar > *")) === k.indexOf(bar.querySelector(".mic")) - 1,
        afterSpacer: k.indexOf(btn[0]?.closest(".bar > *")) > k.indexOf(bar.querySelector(".spacer")),
        rootEmpty: !window.__root.childElementCount, hostShown: host.getClientRects().length > 0 }; })()`;
    let w = await b.ev(where);
    check(w.n === 1 && w.inBar && w.beforeMic && w.afterSpacer, "the camera is in the field's row, after the spacer, before the mic " + JSON.stringify(w));
    check(w.rootEmpty && !w.hostShown, "the slot above the field is empty and its host is not shown " + JSON.stringify(w));
    await b.ev("(() => { const bar = document.querySelector('form.composer > .bar'); bar.replaceChildren(bar.querySelector('.spacer'), bar.querySelector('.mic')); return 0; })()");
    await sleep(50);
    w = await b.ev(where);
    check(w.n === 1 && w.inBar && w.beforeMic, "after the core redraws the row the camera is back in it " + JSON.stringify(w));
    await b.ev("window.__slot.render(window.__root, { voice: true }, window.__ctx); 0");
    await sleep(50);
    w = await b.ev(where);
    check(w.n === 1 && w.inBar && w.beforeMic && w.rootEmpty, "a new snapshot draws no second camera " + JSON.stringify(w));
    await b.ev("document.querySelector('.vf-btn').click()");
    await until(async () => (await phase(b)) === "rec", "the camera in the row starts a recording", 20000);
    await sleep(3000);
    await b.ev("document.querySelector('.vf-btn').click()");
    await until(() => h.sends.length, "the message in the chat");
    check(h.sends.length === 1 && h.sends[0].session === "chat", "one message to the open session");
  } finally { b.close(); h.close(); }
}

// 1c. no ceiling: past 10 minutes and past an hour the recording goes on with no warning (the time is moved, not waited for)
async function noLimit() {
  const h = newHub();
  await h.listen();
  const b = await launch();
  try {
    await load(b, h, "?bg=light");
    await view(b);
    await island(b);
    await b.ev("globalThis.__videoFeedback().t0 -= 61 * 60e3");
    await sleep(1500);
    check(await phase(b) === "rec", "an hour in, the recording goes on");
    check(await b.ev("!document.querySelector('.vfd-toast')"), "no limit warning");
    check(h.sends.length === 0, "nothing was sent by itself");
  } finally { b.close(); h.close(); }
}

// 1b. one recording per page: started in chat A, the button in chat B looks like a stop and stops it, the video goes to chat A
async function stopAnywhere() {
  const h = newHub();
  await h.listen();
  const b = await launch();
  try {
    await load(b, h);
    await b.ev(`(() => {
      const send = window.__ctx.send;
      window.__via = [];
      window.__ctx.send = (text, metas) => { window.__via.push("A"); return send(text, metas); };
      const rootB = document.createElement("div");
      rootB.id = "rootB";
      document.body.append(rootB);
      window.__slot.render(rootB, { voice: true }, { key: "chat2", send: (text, metas) => { window.__via.push("B"); return send(text, metas); } });
      return 1;
    })()`);
    const btnB = "document.querySelector('#rootB .vf-btn')";
    check(await b.ev(`${btnB}.className.includes('vf-idle') && !${btnB}.disabled`), "before the recording the button in chat B is idle");
    await record(b, 6);
    await sleep(600);
    check(await b.ev(`${btnB}.className.includes('vf-rec') && !${btnB}.disabled`), "while recording, the button in chat B is a stop button, not disabled");
    check(await b.ev(`!!${btnB}.querySelector('.vf-time')`), "chat B shows the timer too");
    check(await b.ev("!document.querySelector('#rootB .vf-trash').hidden"), "the bin in chat B is there while recording");
    await b.ev(`${btnB}.click()`);
    await until(() => h.sends.length, "the message in the chat after the stop in chat B");
    check(h.sends.length === 1, "one message");
    check(await b.ev("JSON.stringify(window.__via)") === '["A"]', "the video went to chat A, where the recording was started");
    check(videos(h).length === 1 && isWebm(videos(h)[0].path), "a real webm arrived");
    await until(async () => !(await held(b)), "the page is released after delivery", 10000);
  } finally { b.close(); h.close(); }
}

// 2. the hub restarted in the middle of the video upload (twice) and refused the first send: it still arrived, one message
async function restartMidSend() {
  const h = newHub({ dieOnVideo: 2, failSends: 1 });
  await h.listen();
  const b = await launch();
  try {
    await load(b, h);
    await record(b, 6);
    await b.ev("window.__root.querySelector('.vf-btn').click()");
    await until(() => h.restarts === 1, "the hub restarted in the middle of the video upload", 60000);
    check(await held(b) && !h.sends.length, "the hub is down, nothing delivered: the page is held");
    await until(() => h.sends.length, "the message in the chat after the hub restarts", 120000);
    const vids = videos(h);
    check(h.restarts === 2, `the hub restarted twice (${h.restarts})`);
    check(vids.length === 1 && isWebm(vids[0].path), "the whole video arrived after the restarts");
    check(vids.length === 1 && h.sends[0].text.includes(vids[0].path), "the video path is in the text");
    check(h.sends.length === 1, "one message");
  } finally { b.close(); h.close(); }
}

// 3. the page was reloaded in the middle of a recording: after loading, the recording is sent by itself, the video with it
async function reloadMidRecording() {
  const h = newHub();
  await h.listen();
  const b = await launch();
  try {
    await load(b, h);
    await record(b, 6);
    await load(b, h);   // the recording was cut off, the page opened anew
    await until(() => h.sends.length, "the recording sent after the reload", 90000);
    const vids = videos(h);
    check(vids.length === 1 && isWebm(vids[0].path), "cut-off recording: the video arrived");
    check(vids.length === 1 && h.sends[0].text.includes(vids[0].path), "the video path is in the text");
    check(h.sends.length === 1, "one message");
  } finally { b.close(); h.close(); }
}

// 4. the hub language is Russian (it is switched after the page loaded: the language is read at use time): the button
// hint and the message to the session are in Russian, the format is the same
async function russian() {
  const h = newHub();
  await h.listen();
  const b = await launch();
  try {
    await load(b, h);
    check((await b.ev("window.__root.querySelector('.vf-btn').title")).startsWith("Record the screen and voice"), "the button hint is in English at first");
    await b.ev("window.__hub.lang = 'ru'");
    await record(b, 6);
    check((await b.ev("window.__root.querySelector('.vf-btn').title")) === "Остановить и отправить", "the button hint switched to Russian");
    await b.ev("window.__root.querySelector('.vf-btn').click()");
    await until(() => h.sends.length, "the message in the chat");
    const text = h.sends[0].text;
    const vids = videos(h);
    check(text.startsWith("Видео-фидбэк, "), "the message is in Russian");
    check(text.includes("Видео экрана — путь внизу"), "the Russian text points to the video path");
    check(vids.length === 1 && text.includes(vids[0].path), "the video path is in the text");
    check(/\[Image #1\]/.test(text), "the [Image #N] marks are the same");
    check(/«phrase \d+»/.test(text), "the phrase is in the Russian quotes");
  } finally { b.close(); h.close(); }
}

// 5a. the engine fails on the first call (restart): that phrase is tried again at once, during the recording, not only at sending
async function voiceRetry() {
  const h = newHub({ voiceFail: 1 });
  await h.listen();
  const b = await launch();
  try {
    await load(b, h, "?pulse");
    await record(b, 12);
    await until(() => h.again >= 1, "the failed phrase is asked again while the recording still runs", 12000);
    await b.ev("window.__root.querySelector('.vf-btn').click()");
    await until(() => h.sends.length, "the message in the chat", 90000);
    const texts = h.sends[0].text.match(/“phrase \d+”/g) || [];
    check(h.failed === 1 && texts.length === h.heard && h.voice === 1 + h.heard, `the failed phrase was asked again, each phrase has its text (${texts.length} texts)`);
    check(!/without text|без расшифровки/.test(h.sends[0].text), "no phrase is left without text");
  } finally { b.close(); h.close(); }
}

// 5b. silence (the hub answers 422: no speech) is an answer: not asked again, the phrase is sent as "(unintelligible)"
async function voiceSilence() {
  const h = newHub({ voiceSilent: 2 });
  await h.listen();
  const b = await launch();
  try {
    await load(b, h, "?pulse");
    await record(b, 12);
    check(!(await b.ev(WARN)) && /^● /.test(await b.ev("document.title")), "silence is not a refusal: no warning");
    await b.ev("window.__root.querySelector('.vf-btn').click()");
    await until(() => h.sends.length, "the message in the chat", 90000);
    check(h.quiet === 2 && !h.again, `each silent phrase was asked once (${h.quiet}), no repeats (${h.again || 0})`);
    const text = h.sends[0].text;
    check((text.match(/^\d\S* \(unintelligible\)/gm) || []).length === 2 && !/not transcribed/.test(text), "the silent phrases are (unintelligible), not (not transcribed)");
  } finally { b.close(); h.close(); }
}

// 5b2. the recognizer refuses every phrase: the person sees it while recording, wherever the island is; before sending one phrase
// a round is asked, and the message says "not transcribed" with the reason and the whole audio
const WARN = "document.querySelector('.vfd-warn')?.textContent || ''";
const WARN_RU = "Слова не распознаются, но звук пишется. Можно продолжать";
const boxOf = (b, q) => b.ev(`(() => { const r = document.querySelector(${JSON.stringify(q)}).getBoundingClientRect(); return { x: r.x, y: r.y, r: r.right, b: r.bottom }; })()`);
const apart = (a, c) => a.r <= c.x || c.r <= a.x || a.b <= c.y || c.b <= a.y;
const stopRec = (b) => b.ev("window.__root.querySelector('.vf-btn').click()");
async function voiceDead() {
  const h = newHub({ voiceDown: true });
  await h.listen();
  const b = await launch();
  try {
    await load(b, h, "?pulse&bg=light");
    await view(b);
    await b.ev("window.__hub.lang = 'ru'; window.__vfFast = 10; 0");
    await record(b, 0);
    await until(() => b.ev(WARN), "the warning on the island", 25000);
    check(await b.ev(WARN) === WARN_RU, "the warning is in the owner's words");
    check(await phase(b) === "rec", "the recording goes on");
    await until(() => b.ev("document.title").then((x) => /^⚠ .*слова не распознаются/.test(x)), "the tab title says it too", 3000);
    check(apart(await boxOf(b, ".vfd-island"), await boxOf(b, ".vfd-warn")), "the warning does not cover the island's buttons");
    await shotOf(b, "recording-warning", { x: 0, y: 0, width: 1000, height: 700 });
    const near = async () => { const i = await boxOf(b, ".vfd-island"), w = await boxOf(b, ".vfd-warn");
      const x = Math.min(i.x, w.x) - 24, y = Math.min(i.y, w.y) - 20; return { x: Math.max(0, x), y: Math.max(0, y), width: Math.max(i.r, w.r) + 24 - x, height: Math.max(i.b, w.b) + 20 - y }; };
    await shotOf(b, "recording-warning-close", await near());
    await b.ev("document.querySelector('.vfd-color').click()");
    await sleep(400);
    check(apart(await boxOf(b, ".vfd-cpop"), await boxOf(b, ".vfd-warn")), "the colours open past the warning");
    await shotOf(b, "warning-and-colours");
    await b.ev("document.querySelector('.vfd-color').click()");
    await b.ev("document.querySelector('.vfd-collapse').click()");
    await sleep(400);
    check(await b.ev(WARN) === WARN_RU && apart(await boxOf(b, ".vfd-island"), await boxOf(b, ".vfd-warn")), "the folded island keeps the warning");
    await b.ev("document.querySelector('.vfd-collapse').click()");
    await b.ev("document.querySelector('.vfd-btn[data-act=close]').click()");
    check(await b.ev("document.querySelector('.vf-banner')?.textContent") === WARN_RU, "the island is closed: a banner says it");
    await b.ev("globalThis.__videoFeedback().island.open(); 0");
    check(await b.ev(WARN) === WARN_RU && !(await b.ev("!!document.querySelector('.vf-banner')")), "the island is back: the warning is on it, the banner is gone");
    await sleep(6000);
    const before = h.voice;
    await stopRec(b);
    await until(() => b.ev("document.querySelector('.vf-banner')?.textContent || ''").then((x) => /повторю через/.test(x)), "the wait before the next round is on the page", 15000);
    check(!(await b.ev(WARN)), "stopped: the warning is gone");
    await shotOf(b, "retry-wait");
    await until(() => h.sends.length, "the message in the chat", 60000);
    const text = h.sends[0].text, n = (text.match(/\(не распознано\)/g) || []).length - 1;   // one more in the explanation
    check(h.voice - before >= 7 && h.voice - before <= 10, `one phrase a round is asked, not all ${n} (${h.voice - before} calls)`);
    check(n >= 4 && !/неразборчиво/.test(text), `all ${n} phrases are (не распознано)`);
    const audio = h.uploads.filter((u) => /^voice-/.test(u.name));
    check(audio.length === 1 && isWebm(audio[0].path), "the whole audio is attached");
    const line = text.split("\n").filter((x) => x.includes(audio[0].path));
    check(line.length === 1 && line[0].includes("HTTP 503: the service is overloaded.") && line[0].includes(`hub voice transcribe "${audio[0].path}"`), "one line: the reason, the audio, the command");
    await until(() => b.ev("document.querySelector('.vf-banner')?.textContent || ''").then((x) => x === "Отправлено. Слова не распознались, звук ушёл целиком"), "the banner in plain words", 5000);
    await shotOf(b, "sent-banner", { x: 0, y: 0, width: 1000, height: 700 });
    await b.ev(`(() => { const d = document.createElement('div'); d.id = 'msg'; d.style.cssText = 'position:fixed;inset:0;z-index:99999999;background:var(--background);padding:32px;font-size:15px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere';
      d.textContent = ${JSON.stringify(text.replaceAll(h.dir, "/hub/attachments"))}; document.body.append(d); })()`);
    await shotOf(b, "message");
    check(h.sends.length === 1, "one message");
  } finally { b.close(); h.close(); }
}

// 5b7. the retry at its real pace: refused phrases are not counted as done, the seconds run down, the record button says why it
// does not record, "Send now" ends the wait - a real double click, one message with the audio, and the next recording starts
const BANNER = "document.querySelector('.vf-banner:not(.vf-note)')?.textContent || ''";
const NOTE = "document.querySelector('.vf-note')?.textContent || ''";
const click = async (b, q, count = 1) => {
  const r = await boxOf(b, q), x = (r.x + r.r) / 2, y = (r.y + r.b) / 2;
  await mouse(b, "mouseMoved", x, y);
  for (let i = 1; i <= count; i++) for (const type of ["mousePressed", "mouseReleased"])
    await b.page("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mousePressed" ? 1 : 0, clickCount: i });
};
async function voiceNow() {
  const h = newHub({ voiceDown: true });
  await h.listen();
  const b = await launch();
  try {
    await load(b, h, "?pulse&theme=clean-dark");
    await view(b);
    await b.ev("window.__hub.lang = 'ru'; window.__marks = []; setInterval(() => window.__marks.push(document.title + ' | ' + (" + BANNER + ")), 100); 0");
    await record(b, 10);
    await stopRec(b);
    await until(() => b.ev(BANNER).then((x) => /повторю через 10 с/.test(x)), "the ten second wait", 30000);
    await sleep(300);
    await b.ev("window.__sendNow = document.querySelector('.vf-banner-act'); 0");
    await shotOf(b, "retry-send-now");
    const all = await boxOf(b, ".vf-banner");
    await shotOf(b, "retry-send-now-close", { x: all.x - 24, y: all.y - 24, width: all.r - all.x + 40, height: all.b - all.y + 40 });
    await sleep(3000);
    const n = Number(/через (\d+) с/.exec(await b.ev(BANNER))?.[1]);
    check(n >= 4 && n <= 7, `the seconds run down (${n} after about 3.5 s of 10)`);
    check(await b.ev("window.__sendNow?.isConnected === true"), "the button stays the same node while the seconds change: a slow press is not lost");
    await click(b, ".vf-btn");
    check(/Прошлая запись ещё отправляется/.test(await b.ev(NOTE)), "a press on the busy record button says why");
    check(await phase(b) === "work" && /повторю через/.test(await b.ev(BANNER)), "and changes nothing else");
    await shotOf(b, "busy-note");
    const calls = h.voice, t0 = Date.now();
    await click(b, ".vf-banner-act", 2);
    await until(() => h.sends.length, "the message in the chat", 8000);
    check(Date.now() - t0 < 5000 && h.voice === calls, `sent at once, nothing more is asked (${Date.now() - t0} ms)`);
    const text = h.sends[0].text, audio = h.uploads.filter((u) => /^voice-/.test(u.name));
    check(audio.length === 1 && text.includes(`hub voice transcribe "${audio[0].path}"`) && /HTTP 503/.test(text) && !/неразборчиво/.test(text), "the message is the one after used-up retries: the reason, the audio, the command");
    await until(async () => (await phase(b)) === null, "the record button is free", 5000);
    check(!(await b.ev(NOTE)), "the note is gone with the sending");
    const marks = await b.ev("window.__marks");
    const wrong = marks.filter((x) => /◌ [1-9]\d*\/|Расшифровка [1-9]/.test(x));
    check(marks.some((x) => /◌ 0\/\d+ · расшифровка/.test(x)) && !wrong.length, `no refused phrase was counted as done (${wrong[0] || "0/N all the way"})`);
    await record(b, 1);
    check(true, "the next recording starts");
    await b.ev("document.querySelector('.vf-trash').click()");
    await sleep(1500);
    check(h.sends.length === 1, "one message");
  } finally { b.close(); h.close(); }
}

// 5b8. the refusals are slow: "Send now" is there during a call too, does not wait for its answer, and the late answer does not
// bring the sent recording back into the browser (a reload would send it again)
async function voiceNowSlow() {
  const h = newHub({ voiceDown: true, voiceDownDelay: 4000 });
  await h.listen();
  const b = await launch();
  try {
    await load(b, h, "?pulse");
    await b.ev("window.__marks = []; setInterval(() => window.__marks.push(document.title + ' | ' + (" + BANNER + ")), 100); 0");
    await record(b, 5);
    await stopRec(b);
    await until(() => b.ev("/Transcribing 0\\/\\d/.test(" + BANNER + ") && !!document.querySelector('.vf-banner-act')"), "a call of the retry is running, the button is there", 40000);
    const wrong = (await b.ev("window.__marks")).filter((x) => /◌ [1-9]\d*\/|Transcribing [1-9]/.test(x));
    check(!wrong.length, `a slow refusal is not counted as done either (${wrong[0] || "0/N all the way"})`);
    const t0 = Date.now();
    await click(b, ".vf-banner-act", 2);
    await until(() => h.sends.length, "the message in the chat", 8000);
    check(h.busy === 1 && Date.now() - t0 < 3500, `the message did not wait for the answer (${Date.now() - t0} ms)`);
    check(/\(not transcribed\)/.test(h.sends[0].text) && !/unintelligible/.test(h.sends[0].text), "the phrases are (not transcribed)");
    await until(() => !h.busy, "the late answer", 8000);
    await sleep(500);
    await load(b, h, "?pulse");
    await sleep(3000);
    check(h.sends.length === 1 && (await phase(b)) === null, "after a reload nothing is sent again");
  } finally { b.close(); h.close(); }
}

// 5b3. the recognizer comes back: while recording - the warning goes away with the first recognized phrase, under
// the island and in the tab title; refused again and back during the retry - every phrase has its text
async function voiceBack() {
  const h = newHub({ voiceDown: true });
  await h.listen();
  const b = await launch();
  const warn = "document.querySelector('.vfd-root .vfd-warn')?.textContent || ''";
  try {
    await load(b, h, "?pulse&bg=light");
    await view(b);
    await b.ev("window.__vfFast = 10; 0");
    await record(b, 0);
    await until(() => b.ev(warn), "the warning under the island", 25000);
    // another tab is open: the hub tab's title is all the person sees of it
    await until(() => b.ev("document.title").then((x) => x.startsWith("⚠")), "the tab title warns too", 5000);
    h.voiceDown = false;
    await until(async () => !(await b.ev(warn)), "a recognized phrase takes the warning away", 15000);
    check(await phase(b) === "rec" && h.heard >= 1, "the recording went on");
    await until(() => b.ev("document.title").then((x) => x.startsWith("●")), "the tab title is the usual one again", 5000);
    h.voiceDown = true;
    await until(() => b.ev(warn), "refused again: the warning is back", 25000);
    await stopRec(b);
    await until(() => b.ev("document.querySelector('.vf-banner')?.textContent || ''").then((x) => /retrying in/.test(x)), "the retry waits", 15000);
    h.voiceDown = false;
    await until(() => h.sends.length, "the message in the chat", 60000);
    const text = h.sends[0].text, said = (text.match(/“phrase \d+”/g) || []).length;
    check(said >= 4 && said === h.heard && !/not transcribed|unintelligible/.test(text), `every phrase has its text, each recognized once (${said})`);
    check(!h.uploads.some((u) => /^voice-/.test(u.name)), "all the words are there: no audio needed");
    check(h.sends.length === 1, "one message");
  } finally { b.close(); h.close(); }
}

// 5b4. the network breaks during the retry and again during the video upload: the recording is kept, one whole message
async function voiceOffline() {
  const h = newHub({ voiceDown: true, dieOnVideo: 1 });
  await h.listen();
  const b = await launch();
  try {
    await load(b, h, "?pulse");
    await b.ev("window.__vfFast = 5; 0");
    await record(b, 10);
    await stopRec(b);
    await until(() => b.ev("document.querySelector('.vf-banner')?.textContent || ''").then((x) => /retrying in/.test(x)), "the retry waits", 15000);
    h.restart();   // the connection drops, the port is silent for 3 s
    h.voiceDown = false;
    check(await held(b) && !h.sends.length, "no network: nothing is lost, the page is held");
    await until(() => h.sends.length, "the message in the chat after the network is back", 90000);
    const text = h.sends[0].text, vids = videos(h);
    check((text.match(/“phrase \d+”/g) || []).length >= 3 && !/not transcribed/.test(text), "every phrase has its text");
    check(h.restarts === 1 && vids.length === 1 && text.includes(vids[0].path), "the video arrived after the second break");
    check(h.sends.length === 1, "one message");
  } finally { b.close(); h.close(); }
}

// 5b6. no words and the audio does not upload: the recording stays in the browser with its audio, the next visit sends all of it
async function voiceAudioKept() {
  const h = newHub({ voiceDown: true, audioDown: true });
  await h.listen();
  const b = await launch();
  try {
    await load(b, h, "?pulse");
    await b.ev("window.__vfFast = 50; 0");
    await record(b, 8);
    await stopRec(b);
    await until(() => b.ev("document.querySelector('.vf-banner')?.textContent || ''").then((x) => /audio failed to upload/.test(x)), "the page says the audio is not sent", 60000);
    check(h.audioRefused > 5 && !h.sends.length, "no message without the only copy of the words");
    h.audioDown = false;
    await load(b, h, "?pulse");
    await b.ev("window.__vfFast = 50; 0");
    await until(() => h.sends.length, "sent on the next visit", 60000);
    const audio = h.uploads.filter((u) => /^voice-/.test(u.name));
    check(audio.length === 1 && isWebm(audio[0].path) && h.sends[0].text.includes(audio[0].path), "the whole audio is in the message");
    check(h.sends.length === 1, "one message");
  } finally { b.close(); h.close(); }
}

// 5b5. the tab is reloaded in the middle of the retry: the recording goes on from there, what was recognized is not asked again
async function voiceReload() {
  const h = newHub();
  await h.listen();
  const b = await launch();
  try {
    await load(b, h, "?pulse");
    await record(b, 0);
    await until(() => h.heard >= 1, "the first phrase is recognized", 15000);
    h.voiceDown = true;
    await sleep(8000);
    await stopRec(b);
    await until(() => b.ev("document.querySelector('.vf-banner')?.textContent || ''").then((x) => /retrying in 5 s/.test(x)), "the retry waits", 20000);
    await load(b, h, "?pulse");
    h.voiceDown = false;
    await until(() => h.sends.length, "the recording sent after the reload", 60000);
    const text = h.sends[0].text, said = (text.match(/“phrase \d+”/g) || []).length;
    check(said >= 3 && said === h.heard && !/not transcribed/.test(text), `every phrase has its text, each recognized once (${said})`);
    check(videos(h).length === 1, "the video arrived");
    await sleep(1500);
    check(h.sends.length === 1, "one message");
  } finally { b.close(); h.close(); }
}

// 5. a slow transcription (a local whisper loading its model per phrase): after the stop the page says how many phrases
// are done, the tab title too, two phrases go at once; then the message arrives and the title comes back
async function slowVoice() {
  const h = newHub({ voiceDelay: 7000 });
  await h.listen();
  const b = await launch();
  try {
    await load(b, h, "?pulse");
    const title = await b.ev("document.title");
    await record(b, 12);
    await b.ev("window.__root.querySelector('.vf-btn').click()");
    const said = await until(() => b.ev("document.querySelector('.vf-banner')?.textContent || ''")
      .then((x) => (/^◌ Transcribing \d+\/\d+$/.test(x) ? x : "")), "the transcription progress on the page", 20000);
    check(true, `the page says it: ${said.slice(0, 40)}`);
    // the progress is a small quiet line in the corner: it covers neither the chat nor the field, and clicks pass through it
    const box = await b.ev("(() => { const n = document.querySelector('.vf-banner'), r = n.getBoundingClientRect(), c = getComputedStyle(n); "
      + "return JSON.stringify({ mini: n.classList.contains('vf-banner-mini'), font: parseFloat(c.fontSize), pe: c.pointerEvents, w: r.width, h: r.height, "
      + "right: innerWidth - r.right, bottom: innerHeight - r.bottom, vw: innerWidth, title: n.title }); })()");
    const bx = JSON.parse(box);
    check(bx.mini && bx.font <= 13 && bx.pe === "none", `the progress is a small line that clicks pass through (${box})`);
    check(bx.h <= 32 && bx.w <= 320 && bx.right <= 24 && bx.bottom <= 24, "it sits in the corner, one line");
    check(/^◌ \d+\/\d+ · transcribing$/.test(await b.ev("document.title")), "the tab title shows the progress");
    await until(() => h.sends.length, "the message in the chat", 90000);
    check(h.voice >= 4, `several phrases (${h.voice})`);
    check(h.maxBusy === 2, `two phrases transcribed at once, not more (${h.maxBusy})`);
    check((h.sends[0].text.match(/“phrase \d+”/g) || []).length === h.voice, "every phrase has its text");
    check((await b.ev("document.title")) === title, "the tab title is back");
    check(h.sends.length === 1, "one message");
  } finally { b.close(); h.close(); }
}

// ───── the drawing island ─────
// a real mouse through CDP (pointer events reach the canvas the way a hand's do)
const mouse = (b, type, x, y) => b.page("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1 });
async function drag(b, a, c) {
  await mouse(b, "mouseMoved", a[0], a[1]);
  await mouse(b, "mousePressed", a[0], a[1]);
  for (let i = 1; i <= 6; i++) await mouse(b, "mouseMoved", a[0] + ((c[0] - a[0]) * i) / 6, a[1] + ((c[1] - a[1]) * i) / 6);
  await mouse(b, "mouseReleased", c[0], c[1]);
}
const tool = (b, id) => b.ev(`document.querySelector('.vfd-btn[data-tool="${id}"]').click()`);
const rec = (b) => b.ev("globalThis.__videoFeedback?.()");
const pixel = async (b, x, y) => { await sleep(150); return pixelNow(b, x, y); };   // the ink is painted by the next animation frame
const pixelNow = (b, x, y) => b.ev(`(() => { const d = document.querySelector('.vf-draw').getContext('2d').getImageData(${x}, ${y}, 1, 1).data; return [d[0], d[1], d[2], d[3]]; })()`);
async function view(b, w = 1000, h = 700) { await b.page("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false }); }
async function island(b, seconds = 1) {
  await record(b, 0);
  await until(() => b.ev("!!document.querySelector('.vfd-island')"), "the island is on the screen", 10000);
  await sleep(seconds * 1000);
}

// 6. four tools: each one is a toggle, draws a stroke, and the recording knows something was drawn
async function drawTools() {
  const h = newHub();
  await h.listen();
  const b = await launch();
  try {
    await load(b, h, "?bg=light");
    await view(b);
    await island(b);
    check(await b.ev("document.querySelector('.vfd-root').parentElement === document.documentElement"), "the island is outside <body> (so it can be cropped away)");
    check(await b.ev("document.querySelectorAll('.vfd-btn[data-tool]').length") === 4, "four tools: pencil, rectangle, oval, line");
    check(!(await rec(b)).drew, "nothing drawn yet");
    let n = 0;
    for (const id of ["pencil", "rect", "oval", "line"]) {
      await tool(b, id);
      check(await b.ev(`document.querySelector('.vfd-btn[data-tool="${id}"]').getAttribute('aria-pressed')`) === "true", `${id}: pressed`);
      await drag(b, [200, 200 + n * 60], [400, 240 + n * 60]);
      n++;
      check(await b.ev("globalThis.__videoFeedback().island.strokes()") === n, `${id}: a stroke is on the screen (${n})`);
    }
    check((await rec(b)).drew === true, "the recording knows it was drawn on");
    await tool(b, "line");
    check(await b.ev("document.querySelector('.vf-draw').classList.contains('vf-on')") === false, "the second click lets go of the tool: clicks go to the page again");
    await tool(b, "rect");
    await b.page("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    check(await b.ev("document.querySelector('.vf-draw').classList.contains('vf-on')") === false, "Escape lets go of the tool");

    // the right button lets go of the tool: on the canvas and on the pressed tool, with no context menu
    const rclick = async (x, y) => {
      await b.page("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "right", buttons: 2, clickCount: 1 });
      await b.page("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "right", buttons: 0, clickCount: 1 });
    };
    await b.ev(`window.__ctx = 0; window.__ctxPrevented = null; addEventListener("contextmenu", (e) => { window.__ctx++; setTimeout(() => { window.__ctxPrevented = e.defaultPrevented; }); }, true)`);
    // written by a setTimeout of the listener: wait for it, then take it (null again for the next click)
    const prevented = async () => {
      await until(() => b.ev("window.__ctxPrevented !== null"), "the context menu event", 5000);
      return b.ev("(() => { const v = window.__ctxPrevented; window.__ctxPrevented = null; return v; })()");
    };
    await tool(b, "oval");
    await rclick(600, 500);
    check(await b.ev("document.querySelector('.vf-draw').classList.contains('vf-on')") === false, "a right click on the canvas lets go of the tool");
    check(await prevented() === true, "the right click on the canvas opens no context menu");
    await tool(b, "oval");
    const at = await b.ev("(() => { const r = document.querySelector('.vfd-btn[data-tool=oval]').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()");
    await rclick(...at);
    check(await b.ev("document.querySelector('.vfd-btn[data-tool=oval]').getAttribute('aria-pressed')") === "false", "a right click on the pressed tool lets go of it");
    check(await prevented() === true, "the right click on the tool opens no context menu");
    check(await b.ev("/right/i.test(document.querySelector('.vfd-btn[data-tool=pencil]').dataset.tip)"), "the tool's tip says that a right click lets go");
  } finally { b.close(); h.close(); }
}

// 6b. the bin on the island: before the stop button, only while recording, same as the page's own bin: stops and erases, sends nothing
async function trashBtn() {
  const h = newHub();
  await h.listen();
  const b = await launch();
  try {
    await load(b, h, "?bg=light");
    await view(b);
    await island(b);
    const bin = "document.querySelector('.vfd-trash')";
    check(await b.ev(`!!${bin} && !${bin}.hidden && ${bin}.dataset.act === 'discard'`), "the bin is on the island while recording");
    check(await b.ev(`${bin}.nextElementSibling === document.querySelector('.vfd-rec')`), "the bin sits right before the stop button, no divider between them");
    check(await b.ev(`${bin}.dataset.tip`) === "Delete recording", "the bin's tip");
    await tool(b, "line");
    await drag(b, [100, 300], [300, 300]);
    await sleep(1200);
    await b.ev(`${bin}.click()`);
    await until(async () => !(await phase(b)), "the bin stops the recording", 20000);
    await sleep(500);
    check(h.sends.length === 0, "the bin sends nothing to the hub");
    check(await b.ev("!document.querySelector('.vfd-island')?.checkVisibility?.()"), "the bin closes the island");
    check(await b.ev("!!document.querySelector('.vf-banner')"), "the bin shows the note that the recording is in the bin");
    // 05.11: the bin erased 9 minutes at once. Now the recording stays in the tab for a day, and "Undo" sends it after all
    const kept = await b.ev("new Promise((ok) => { const q = indexedDB.open('hub-video-feedback', 1); q.onsuccess = () => { const g = q.result.transaction('rec').objectStore('rec').getAll(); g.onsuccess = () => ok(g.result.map((x) => !!x.trashed).join(',')); }; })");
    check(kept === "true", `the recording is kept in the bin (${kept})`);
    check(await b.ev("!!document.querySelector('.vf-banner .vf-banner-act')"), "the banner offers Undo");
    await b.ev("document.querySelector('.vf-banner .vf-banner-act').click()");
    await until(() => h.sends.length, "Undo sends the recording", 60000);
    check(h.sends.length === 1 && videos(h).length === 1, "one message with the video");
  } finally { b.close(); h.close(); }
}

// a screenshot of the page as the user sees it -> {w, h, px(x, y)}: 8-bit PNG from Chrome (RGB or RGBA, no interlace)
async function shot(b, clip) {
  const png = Buffer.from((await b.page("Page.captureScreenshot", { format: "png", ...(clip ? { clip } : {}) })).data, "base64");
  let w = 0, h = 0, bpp = 4, idat = [];
  for (let i = 8; i < png.length;) {
    const len = png.readUInt32BE(i), type = png.toString("latin1", i + 4, i + 8), body = png.subarray(i + 8, i + 8 + len);
    if (type === "IHDR") { w = body.readUInt32BE(0); h = body.readUInt32BE(4); bpp = body[9] === 6 ? 4 : 3; }
    if (type === "IDAT") idat.push(body);
    i += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat)), row = w * bpp, out = Buffer.alloc(h * row);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (row + 1)], src = raw.subarray(y * (row + 1) + 1, (y + 1) * (row + 1));
    for (let x = 0; x < row; x++) {
      const left = x >= bpp ? out[y * row + x - bpp] : 0, up = y ? out[(y - 1) * row + x] : 0, ul = x >= bpp && y ? out[(y - 1) * row + x - bpp] : 0;
      const pa = Math.abs(up - ul), pb = Math.abs(left - ul), pc = Math.abs(left + up - 2 * ul);
      const pred = f === 0 ? 0 : f === 1 ? left : f === 2 ? up : f === 3 ? (left + up) >> 1 : pa <= pb && pa <= pc ? left : pb <= pc ? up : ul;
      out[y * row + x] = (src[x] + pred) & 255;
    }
  }
  return { w, h, png, px: (x, y) => [...out.subarray(y * row + x * bpp, y * row + x * bpp + 3)] };
}

// 7. the ink: one colour for every tool, drawn as it is (no blending), so it shows the same on a white, a light grey and a black
// page; the same with the crop of the tab, where the body is isolated and has to paint the page colour itself
const near = (p, c, d = 8) => p.every((v, i) => Math.abs(v - c[i]) <= d);
const DEFAULT_INK = [255, 59, 48];
async function ink() {
  for (const tab of [false, true]) {
    const h = newHub();
    await h.listen();
    const b = await launch();
    try {
      await load(b, h, tab ? "?tab" : "");
      await view(b);
      await island(b, 1.5);
      await b.ev(`document.body.insertAdjacentHTML("beforeend", '<div style="position:fixed;inset:0 66% 0 0;background:#fff"></div><div style="position:fixed;inset:0 33% 0 34%;background:#d9d9d9"></div><div style="position:fixed;inset:0 0 0 67%;background:#000"></div>')`);
      check(await b.ev("getComputedStyle(document.querySelector('.vf-draw')).mixBlendMode") === "normal", "the stroke canvas does not blend");
      // a screen with a scale other than 100% (Windows 125%, retina): the canvas keeps the size of the viewport in CSS pixels
      await b.page("Emulation.setDeviceMetricsOverride", { width: 900, height: 600, deviceScaleFactor: 2, mobile: false });
      await sleep(300);
      const box = await b.ev("(() => { const r = document.querySelector('.vf-draw').getBoundingClientRect(); return [r.width, r.height, innerWidth, innerHeight]; })()");
      check(box[0] === box[2] && box[1] === box[3], `at scale 2 the stroke canvas is as big as the viewport (${box})`);
      await view(b);
      await sleep(300);
      const spots = [[100, "white"], [500, "light grey"], [900, "black"]];
      await tool(b, "line");
      for (const [x] of spots) await drag(b, [x - 50, 300], [x + 50, 300]);
      await tool(b, "pencil");
      for (const [x] of spots) await drag(b, [x - 50, 400], [x + 50, 400]);
      const tag = tab ? "tab" : "screen";
      check(near(await pixel(b, 100, 300), [...DEFAULT_INK, 255], 2), "the default ink is a saturated red");
      const s = await shot(b);
      for (const [x, bg] of spots) for (const [y, name] of [[300, "line"], [400, "pencil"]]) {
        const p = s.px(x, y);
        check(near(p, DEFAULT_INK), `${tag}: on the ${bg} part the ${name} is the ink colour as it is (${p})`);
      }
      const hb = await b.ev("document.documentElement.style.backgroundColor");
      check(tab ? hb !== "" : hb === "", `${tag}: the page colour is ${tab ? "painted by <html> and <body> while the crop holds" : "left alone"} (${hb})`);
      if (tab) {
        await b.ev("window.__root.querySelector('.vf-btn').click()");
        await until(async () => !(await phase(b)), "the recording stopped", 20000);
        check(await b.ev("document.documentElement.style.backgroundColor + document.body.style.backgroundColor + document.body.style.isolation") === "", "after the stop the page styles are back");
      }
    } finally { b.close(); h.close(); }
  }
}

// 7b. the colour popover: a colour picked once goes to every tool, to the next stroke on the open canvas (earlier strokes keep
// theirs), is remembered, and survives a reload; a broken stored value falls back to the default. The stroke is the picked colour as it is,
// with no halo round it
async function inkPick() {
  const h = newHub();
  await h.listen();
  const b = await launch();
  const KEY = "hub-video-feedback:ink";
  const cur = () => b.ev("getComputedStyle(document.querySelector('.vfd-color')).getPropertyValue('--ink').trim().toLowerCase()");
  const isOpen = () => b.ev("!!document.querySelector('.vfd-cpop')");
  const toggle = () => b.ev("document.querySelector('.vfd-color').click()");
  const typeHex = (hex) => b.ev(`(() => { const i = document.querySelector('.vfd-hex input'); i.value = "${hex}"; i.dispatchEvent(new Event("input", { bubbles: true })); return i.value; })()`);
  const swatch = (hex) => b.ev(`document.querySelector('.vfd-sw[data-hex="${hex}"]').click()`);
  const key = (k, code, vk) => b.page("Input.dispatchKeyEvent", { type: "keyDown", key: k, code, windowsVirtualKeyCode: vk });
  try {
    await load(b, h, "?bg=light");
    await view(b);
    await b.ev(`localStorage.setItem("${KEY}", "not a colour")`);
    await island(b);
    check(await b.ev("document.querySelectorAll('.vfd-btn[data-act=color]').length") === 1, "one colour button");
    check(await b.ev("(() => { const a = document.querySelector('.vfd-btn[data-act=color]'), g = document.querySelector('.vfd-grip'), t = document.querySelector('.vfd-btn[data-tool]'); return !!(g.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING) && !!(a.compareDocumentPosition(t) & Node.DOCUMENT_POSITION_FOLLOWING); })()"), "the colour button sits between the grip and the tools");
    check(await cur() === "#ff3b30", "a broken stored value: the default colour");
    check(!(await isOpen()), "the popover is closed at first");
    await tool(b, "line");
    await drag(b, [100, 300], [200, 300]);
    check(near(await pixel(b, 150, 300), [...DEFAULT_INK, 255], 2), "the first stroke has the default colour");
    // no halo: the row just outside the 4 px core is empty
    { const e = await pixelNow(b, 150, 302); check(e[3] === 0, `a light ink has no halo (${e})`); }
    await toggle();
    check(await isOpen(), "a click on the colour button opens the popover");
    check(await b.ev("document.querySelector('.vfd-color').getAttribute('aria-expanded')") === "true", "aria-expanded is true");
    check(await b.ev("document.querySelectorAll('.vfd-sw').length") === 8, "eight ready colours");
    check(await b.ev("document.querySelector('.vfd-sw[aria-checked=true]').dataset.hex") === "#FF3B30", "the current colour is checked");
    check(await b.ev("document.querySelector('.vfd-hex input').value") === "FF3B30", "the hex field shows the colour");
    check(await b.ev("document.querySelector('.vfd-cpop').offsetWidth") === 304, "the popover is 304 px wide");
    // the field takes a colour live and keeps the popover open
    check(await typeHex("2A9D8F") === "2A9D8F", "the hex field takes a colour");
    check(await cur() === "#2a9d8f", "the button shows the new colour");
    check(await b.ev(`localStorage.getItem("${KEY}")`) === "#2A9D8F", "the colour is remembered");
    check(await isOpen(), "typing a colour keeps the popover open");
    await typeHex("zz");
    check(await cur() === "#2a9d8f", "an invalid hex changes nothing");
    // the earlier stroke keeps its colour (checked at once, before it fades)
    check(near(await pixelNow(b, 150, 300), [...DEFAULT_INK, 255], 2), "the stroke drawn before keeps its colour");
    await key("Escape", "Escape", 27);
    check(!(await isOpen()), "Escape closes the popover");
    check(await b.ev("document.querySelector('.vf-draw').classList.contains('vf-on')") === true, "the first Escape does not drop the tool");
    const want = [0x2a, 0x9d, 0x8f, 255];
    for (const [id, a, c] of [["pencil", [100, 400], [200, 400]], ["line", [100, 350], [200, 350]], ["rect", [100, 450], [200, 520]], ["oval", [300, 450], [400, 520]]]) {
      await tool(b, id);
      await drag(b, a, c);
    }
    check(near(await pixel(b, 150, 350), want, 2), "line: the new colour");
    check(near(await pixel(b, 150, 400), want, 2), "pencil: the new colour");
    check(near(await pixel(b, 100, 485), want, 2), "rectangle: the new colour");
    check(near(await pixel(b, 300, 485), want, 2), "oval: the new colour");
    // a ready colour sets the ink and closes the popover; no halo around it
    await toggle();
    await swatch("#1C1C1E");
    check(!(await isOpen()), "a ready colour closes the popover");
    check(await cur() === "#1c1c1e", "a ready colour is taken");
    await tool(b, "line");
    await drag(b, [100, 560], [200, 560]);
    check(near(await pixel(b, 150, 560), [0x1c, 0x1c, 0x1e, 255], 2), "the black swatch draws black");
    { const e = await pixelNow(b, 150, 562); check(e[3] === 0, `a dark ink has no halo (${e})`); }
    // the square and the strip: a drag sets a colour, the popover stays
    await toggle();
    const sv = await b.ev("(() => { const r = document.querySelector('.vfd-sv').getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; })()");
    await drag(b, [sv[0] + sv[2] * 0.2, sv[1] + sv[3] * 0.5], [sv[0] + sv[2] * 0.9, sv[1] + sv[3] * 0.1]);
    check(await isOpen(), "a drag on the square keeps the popover open");
    const c1 = await cur();
    check(/^#[0-9a-f]{6}$/.test(c1) && c1 !== "#1c1c1e", `the square sets a colour (${c1})`);
    check(await b.ev("document.querySelector('.vfd-hex input').value.toLowerCase()") === c1.slice(1), "the hex field follows the square");
    const hu = await b.ev("(() => { const r = document.querySelector('.vfd-hue').getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; })()");
    await drag(b, [hu[0] + 2, hu[1] + hu[3] / 2], [hu[0] + hu[2] * 0.5, hu[1] + hu[3] / 2]);
    check(await cur() !== c1, "the strip changes the hue");
    // keys: arrows move over the ready colours and apply them
    await b.ev("document.querySelector('.vfd-sw').focus()");
    await key("ArrowRight", "ArrowRight", 39);
    check(await cur() === "#ff9500", "an arrow picks the next ready colour");
    await key("Escape", "Escape", 27);
    check(await b.ev("document.activeElement === document.querySelector('.vfd-color')"), "after Escape the focus is back on the colour button");
    // a click outside closes the popover
    await toggle();
    await b.page("Input.dispatchMouseEvent", { type: "mousePressed", x: 500, y: 650, button: "left", buttons: 1, clickCount: 1 });
    await b.page("Input.dispatchMouseEvent", { type: "mouseReleased", x: 500, y: 650, button: "left", buttons: 0, clickCount: 1 });
    check(!(await isOpen()), "a click outside closes the popover");
    // another window of the hub picked a colour: the open canvas follows, an open popover too
    await toggle();
    await b.ev(`dispatchEvent(new StorageEvent("storage", { key: "${KEY}", newValue: "#123456" }))`);
    check(await cur() === "#123456", "a colour picked in another window is taken");
    check(await b.ev("document.querySelector('.vfd-hex input').value") === "123456", "an open popover follows it");
    await b.ev(`dispatchEvent(new StorageEvent("storage", { key: "${KEY}", newValue: "red; x" }))`);
    check(await cur() === "#123456", "a broken value from another window is ignored");
    await typeHex("2A9D8F");
    // after a reload the choice is still there
    await load(b, h, "?bg=light");
    await view(b);
    await island(b);
    check(await cur() === "#2a9d8f", "after a reload the colour is the chosen one");
    await tool(b, "pencil");
    await drag(b, [100, 300], [200, 300]);
    check(near(await pixel(b, 150, 300), want, 2), "after a reload strokes use the chosen colour");
  } finally { b.close(); h.close(); }
}

// 8. stop while the crop of the tab is still being set up (the countdown): the page colours and isolation are put back
async function stopWhileCropping() {
  const h = newHub();
  await h.listen();
  const b = await launch();
  try {
    await load(b, h, "?tab&slowcrop&bg=light");
    await b.ev("window.__root.querySelector('.vf-btn').click()");
    await until(async () => (await phase(b)) === "count", "the countdown", 10000);
    check(await b.ev("document.body.style.isolation") === "isolate", "the crop is being set up: body is isolated");
    await b.ev("window.__root.querySelector('.vf-btn').click()");
    await until(async () => !(await phase(b)), "the countdown was cancelled", 10000);
    await sleep(2200);
    check(await b.ev("document.documentElement.style.backgroundColor + document.body.style.backgroundColor + document.body.style.isolation") === "", "after the stop the page styles are back");
  } finally { b.close(); h.close(); }
}

// 8. close wipes the drawing and hides the island; the pen button next to the bin brings it back
async function closePen() {
  const h = newHub();
  await h.listen();
  const b = await launch();
  try {
    await load(b, h, "?bg=light");
    await view(b);
    await island(b);
    const pen = "window.__root.querySelector('.vf-pen')";
    check(await b.ev(`${pen}.hidden`), "the island is open: no pen button");
    await tool(b, "rect");
    await drag(b, [200, 200], [400, 300]);
    check(await b.ev("globalThis.__videoFeedback().island.strokes()") === 1, "a rectangle is drawn");
    await b.ev("document.querySelector('.vfd-btn[data-act=close]').click()");
    check(await b.ev("globalThis.__videoFeedback().island.isOpen()") === false, "closed");
    check(await b.ev("globalThis.__videoFeedback().island.strokes()") === 0, "the drawing is wiped");
    check(await b.ev("(() => { const r = document.querySelector('.vfd-root'); return !r || getComputedStyle(r).display === 'none'; })()"), "the island is not on the screen");
    await until(() => b.ev(`!${pen}.hidden`), "the pen button appears");
    await b.ev(`${pen}.click()`);
    check(await b.ev("globalThis.__videoFeedback().island.isOpen()") === true, "the pen button brings the island back");
    check(await b.ev(`${pen}.hidden`) === true || await until(() => b.ev(`${pen}.hidden`), "the pen goes away again"), "no pen button while the island is open");
    check(await b.ev("globalThis.__videoFeedback().phase") === "rec", "the recording went on all along");
  } finally { b.close(); h.close(); }
}

// 8b. the island comes back where it was left (also after a reload and after a small window), the tool is not remembered
async function place() {
  const h = newHub();
  await h.listen();
  const b = await launch();
  try {
    await load(b, h, "?bg=light");
    await view(b);
    await island(b, 0.3);
    const at = "(() => { const r = document.querySelector('.vfd-root').getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top)]; })()";
    const grip = "(() => { const r = document.querySelector('.vfd-grip').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()";
    const dots = await b.ev("document.querySelectorAll('.vfd-grip svg path').length === 1 && /^M11 18c/.test(document.querySelector('.vfd-grip svg path').getAttribute('d'))");
    check(dots, "the grip is the six dots icon");
    await drag(b, await b.ev(grip), [200, 450]);
    const left = await b.ev(at);
    check(left[1] > 300, `the island is dragged (${left})`);
    await tool(b, "oval");
    await b.ev("document.querySelector('.vfd-btn[data-act=close]').click()");
    await b.ev("window.__root.querySelector('.vf-pen').click()");
    check((await b.ev(at)).join() === left.join(), "closed and opened again: the same place");
    check(await b.ev("document.querySelectorAll('.vfd-btn[aria-pressed=true]').length") === 0, "the tool is not remembered");
    await view(b, 580, 300);   // the island with the trash, the stop and the float buttons is about 540 px wide
    await sleep(300);
    const small = await b.ev("(() => { const r = document.querySelector('.vfd-island').getBoundingClientRect(); return [r.right <= innerWidth, r.bottom <= innerHeight, r.left >= 0, r.top >= 0]; })()");
    check(small.every(Boolean), `a small window keeps the island on the screen (${small})`);
    await view(b);
    await sleep(300);
    check((await b.ev(at)).join() === left.join(), "a big window again: back to the saved place");
    await b.ev("window.__root.querySelector('.vf-btn').click()");   // stop and send, so the reload cuts nothing off
    await until(() => h.sends.length, "the recording sent", 60000);
    await until(async () => !(await phase(b)), "the recording stopped", 20000);
    await load(b, h, "?bg=light");
    await view(b);
    await island(b, 0.3);
    check((await b.ev(at)).join() === left.join(), "after a reload of the page: the same place");
  } finally { b.close(); h.close(); }
}

// 9. the island takes its colours from the hub theme, and can be dragged by the grip
async function theme() {
  const bgs = {};
  for (const th of ["dark", "light"]) {
    const h = newHub();
    await h.listen();
    const b = await launch();
    try {
      await load(b, h, `?theme=${th}&bg=light`);
      await view(b);
      await island(b, 0.3);
      bgs[th] = await b.ev("getComputedStyle(document.querySelector('.vfd-island')).backgroundColor");
      if (th === "dark") {
        const where = "(() => { const r = document.querySelector('.vfd-root').getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top)]; })()";
        const before = (await b.ev(where))[0];
        await drag(b, [await b.ev("(() => { const r = document.querySelector('.vfd-grip').getBoundingClientRect(); return r.x + r.width / 2; })()"),
          await b.ev("(() => { const r = document.querySelector('.vfd-grip').getBoundingClientRect(); return r.y + r.height / 2; })()")], [300, 400]);
        const after = await b.ev(where);
        check(after[0] !== before && after[1] > 100, `the grip drags the island (${before} → ${after})`);
        check(await b.ev("!!localStorage.getItem('hub-video-feedback:island')"), "the place is remembered");
      }
    } finally { b.close(); h.close(); }
  }
  check(bgs.dark === "rgb(38, 38, 43)", `dark theme: dark island (${bgs.dark})`);
  check(bgs.light === "rgb(255, 255, 255)", `light theme: light island (${bgs.light})`);
}

// 9b. the Clean theme: no blue (the accent colour of the hub) on the pen and trash buttons, the island, its popovers and the toast,
// in the light and the dark Clean; before/after: VF_CSS=<old style.css>, the scenario then lists what turns blue
async function cleanTheme() {
  const scan = `(() => {
    const blue = (c) => { const m = c.match(/rgba?\\(([\\d.]+)[ ,]+([\\d.]+)[ ,]+([\\d.]+)(?:[ ,/]+([\\d.]+))?/); if (!m) return false; const [r, g, b] = [+m[1], +m[2], +m[3]], a = m[4] === undefined ? 1 : +m[4]; return a > 0.05 && b > r + 30 && b > g + 15; };
    const found = [];
    for (const el of document.querySelectorAll(".vf-btn, .vf-pen, .vf-trash, .vfd-root, .vfd-root *, .vfd-pop, .vfd-pop *, .vfd-cpop, .vfd-cpop *, .vfd-toast, .vfd-toast *")) {
      if (el.classList.contains("vfd-sw")) continue; // ready ink colours are the palette, blue by design
      const cs = getComputedStyle(el);
      for (const k of ["color", "backgroundColor", "borderTopColor", "outlineColor", "fill", "stroke"]) {
        if (blue(cs[k])) found.push((el.className.baseVal ?? el.className) + " " + k + " " + cs[k]);
      }
      if (blue(cs.boxShadow.split(") ")[0] + ")")) found.push((el.className.baseVal ?? el.className) + " boxShadow " + cs.boxShadow);
    }
    return [...new Set(found)];
  })()`;
  for (const th of ["clean-light", "clean-dark"]) {
    const h = newHub({ gallery: true });
    await h.listen();
    const b = await launch();
    try {
      await load(b, h, `?theme=${th}&bg=light`);
      await view(b);
      await island(b, 0.5);
      const btn = "document.querySelector('.vfd-btn[data-act=mg]')";
      await until(() => b.ev(`!${btn}.hidden`), "the Motion Gallery icon appears", 20000);
      const seen = {};
      seen.closed = await b.ev(scan);
      await tool(b, "pencil");
      seen.pressed = await b.ev(scan);
      await b.ev("document.querySelector('.vfd-color').click()");
      await sleep(300);
      seen.colour = await b.ev(scan);
      await b.ev("document.querySelector('.vfd-color').click()");
      await b.ev(`${btn}.click()`);
      await until(() => b.ev("document.querySelectorAll('.vfd-card').length === 4"), "four cards in the popover");
      seen.gallery = await b.ev(scan);
      await b.ev("document.querySelector('.vfd-card').click()");
      await until(() => b.ev("!!document.querySelector('.vfd-toast')"), "the toast");
      seen.toast = await b.ev(scan);
      const all = Object.entries(seen).flatMap(([state, list]) => list.map((x) => `${state}: ${x}`));
      check(all.length === 0, `${th}: no blue on the island, the pen, the trash, the popovers and the toast (${all.join("; ")})`);
    } finally { b.close(); h.close(); }
  }
}

// 10. Motion Gallery installed: its icon is on the island; a card puts a tag at the moment of the click, the tag goes
// into the message with its time, and Undo takes it back
async function tagMg() {
  const h = newHub({ gallery: true });
  await h.listen();
  const b = await launch();
  try {
    await load(b, h, "?bg=light");
    await view(b);
    await island(b, 0.5);
    const btn = "document.querySelector('.vfd-btn[data-act=mg]')";
    await until(() => b.ev(`!${btn}.hidden`), "the Motion Gallery icon appears (the gallery answered)", 20000);
    // the hint of the icon sits under the island, not inside it and not under it (z-order), and stays on the screen
    await b.ev(`${btn}.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }))`);
    const tipBox = await b.ev(`(() => { const t = document.querySelector(".vfd-tip"); if (!t) return null; const a = t.getBoundingClientRect(), r = document.querySelector(".vfd-root .vfd-island").getBoundingClientRect(); return { top: a.top, bottom: a.bottom, left: a.left, right: a.right, islandBottom: r.bottom, vw: innerWidth, vh: innerHeight, text: t.textContent }; })()`);
    check(!!tipBox, "the hint of the Motion Gallery icon is shown");
    check(tipBox.top >= tipBox.islandBottom && tipBox.left >= 0 && tipBox.right <= tipBox.vw && tipBox.bottom <= tipBox.vh, `the hint is under the island and on the screen (${JSON.stringify(tipBox)})`);
    await b.ev(`${btn}.dispatchEvent(new PointerEvent("pointerout", { bubbles: true }))`);
    await b.ev(`${btn}.click()`);
    await until(() => b.ev("document.querySelectorAll('.vfd-card').length === 4"), "four cards in the popover");
    check(await b.ev(`${btn}.getAttribute('aria-expanded')`) === "true", "the icon is pressed while the popover is open");
    const dur = await b.ev("[...document.querySelectorAll('.vfd-card')].map((c) => c.querySelector('.vfd-dur').textContent)");
    check(dur.includes("1:05") && dur.includes("0:03"), `durations on the posters (${dur})`);
    await b.ev("(() => { const f = document.querySelector('.vfd-find'); f.value = 'bounce'; f.dispatchEvent(new Event('input')); })()");
    check(await b.ev("document.querySelectorAll('.vfd-card').length") === 1, "search leaves one card");
    await b.ev("document.querySelector('.vfd-card').click()");
    check(await b.ev("globalThis.__videoFeedback().tags.length") === 1, "one tag is set");
    const tg = (await rec(b)).tags[0];
    check(tg.slug === "bounce" && tg.title === "Bounce pop" && tg.t > 0, `the tag keeps the card and the time (${JSON.stringify(tg)})`);
    check(await b.ev("!!document.querySelector('.vfd-toast')"), "a toast says the tag is placed");
    check(await b.ev("!document.querySelector('.vfd-pop')"), "the popover is closed after the pick");
    await b.ev(`${btn}.click()`);
    await until(() => b.ev("document.querySelectorAll('.vfd-card').length === 4"), "the popover opens again");
    await b.ev("(() => { const f = document.querySelector('.vfd-find'); f.value = 'slide'; f.dispatchEvent(new Event('input')); })()");
    await b.page("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    await b.ev("document.querySelector('.vfd-find')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))");
    await until(async () => (await rec(b)).tags.length === 2, "Enter in the search takes the first card");
    await b.ev("document.querySelector('.vfd-toast-undo').click()");
    check((await rec(b)).tags.filter((x) => x.gone).length === 1, "Undo marks the last tag as taken back");
    await sleep(500);
    await b.ev("window.__root.querySelector('.vf-btn').click()");
    await until(() => h.sends.length, "the message in the chat", 60000);
    const text = h.sends[0].text;
    check(/\d+:\d\d · Motion Gallery: Bounce pop \(bounce\)/.test(text), `the message has the tag with its time (${text.slice(0, 400)})`);
    check(!text.includes("(slide-up)"), "the tag taken back is not in the message");
    check(text.includes("Animation tags:"), "the message says what the tags mean");
    check(h.sends[0].metas?.length >= 1, "the frame of the tag is among the pictures");
  } finally { b.close(); h.close(); }
}

// 11. no Motion Gallery: no icon on the island
async function noGallery() {
  const h = newHub();
  await h.listen();
  const b = await launch();
  try {
    await load(b, h, "?bg=light");
    await view(b);
    await island(b, 4);
    check(await b.ev("document.querySelector('.vfd-btn[data-act=mg]').hidden"), "no gallery: no Motion Gallery icon");
    check(await b.ev("document.querySelectorAll('.vfd-btn[data-tool]').length") === 4, "the drawing tools are there anyway");
  } finally { b.close(); h.close(); }
}

// 12. a browser tab can be cropped to <body> (the island is left out of the video); a screen or a window cannot
async function confine() {
  for (const tab of [true, false]) {
    const h = newHub();
    await h.listen();
    const b = await launch();
    try {
      await load(b, h, tab ? "?tab" : "");
      await island(b, 0.3);
      const r = await rec(b);
      check(r.confined === tab, `${tab ? "tab" : "screen"}: confined is ${tab}`);
      check(await b.ev("window.__restricted || null") === (tab ? "BODY" : null), tab ? "the stream is cropped to <body>" : "the stream is not cropped");
    } finally { b.close(); h.close(); }
  }
}

// 15. smoothness while recording: how many frames of the page are longer than a frame, per kind of action (a measurement with
// numbers; the limits are loose, headless Chrome paints in software). VF_PERF_DSF sets the pixel ratio, VF_PERF_THROTTLE slows the CPU down N times, VF_PERF_SCREEN the recorded screen, VF_PERF_JSON a file for the numbers
async function smooth() {
  const h = newHub({ gallery: true });
  await h.listen();
  const b = await launch();
  const dsf = Number(process.env.VF_PERF_DSF) || 1;
  const out = {};
  try {
    await load(b, h, `?bg=light&pulse&screen=${process.env.VF_PERF_SCREEN || "2560x1440"}${process.env.VF_PERF_QUERY || ""}`);
    const [PW, PH] = (process.env.VF_PERF_PAGE || "1280x720").split("x").map(Number);   // VF_PERF_PAGE=3440x1440: a page as big as a wide monitor
    if (!process.env.VF_HEADED) await b.page("Emulation.setDeviceMetricsOverride", { width: PW, height: PH, deviceScaleFactor: dsf, mobile: false });
    out._run = { label: process.env.VF_LABEL || "", headed: !!process.env.VF_HEADED, dsf, throttle: Number(process.env.VF_PERF_THROTTLE) || 1,
      screen: process.env.VF_PERF_SCREEN || "2560x1440", page: await b.ev("[innerWidth, innerHeight, devicePixelRatio].join('x')"), ua: await b.ev("navigator.userAgent") };
    if (process.env.VF_PERF_THROTTLE) await b.page("Emulation.setCPUThrottlingRate", { rate: Number(process.env.VF_PERF_THROTTLE) });
    await island(b, 1);
    await b.page("Performance.enable");
    await b.ev(`(() => {
      const P = (window.__perf = { on: false, t: [], long: [], ev: [] });
      const loop = (t) => { if (P.on) P.t.push(t); requestAnimationFrame(loop); };
      requestAnimationFrame(loop);
      new PerformanceObserver((l) => { for (const e of l.getEntries()) if (P.on) P.long.push(e.duration); }).observe({ type: "longtask" });
      new PerformanceObserver((l) => { for (const e of l.getEntries()) if (P.on) P.ev.push(e.duration); }).observe({ type: "event", durationThreshold: 16 });
    })()`);
    const metric = async () => Object.fromEntries((await b.page("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]));
    const measure = async (name, fn) => {
      await b.ev("(() => { __perf.t = []; __perf.long = []; __perf.ev = []; __perf.on = true; })()");
      const m0 = await metric(), t0 = Date.now();
      await fn();
      await sleep(100);
      const m1 = await metric(), wall = (Date.now() - t0) / 1000;
      const r = await b.ev("(() => { __perf.on = false; return { t: __perf.t, long: __perf.long, ev: __perf.ev }; })()");
      const d = r.t.slice(1).map((x, i) => x - r.t[i]).sort((a, c) => a - c);
      const q = (p) => d.length ? +d[Math.min(d.length - 1, Math.floor(d.length * p))].toFixed(1) : 0;
      out[name] = { frames: d.length, over20: +(100 * d.filter((x) => x > 20).length / Math.max(1, d.length)).toFixed(1), over34: d.filter((x) => x > 34).length,
        p95: q(0.95), max: d.length ? +d[d.length - 1].toFixed(1) : 0, fps: +(d.length / wall).toFixed(1), long: r.long.length, longMax: Math.round(Math.max(0, ...r.long)),
        slowEvents: r.ev.length, busy: +(100 * ((m1.TaskDuration - m0.TaskDuration) / wall)).toFixed(1), script: +(100 * ((m1.ScriptDuration - m0.ScriptDuration) / wall)).toFixed(1),
        layout: +(100 * ((m1.LayoutDuration - m0.LayoutDuration) / wall)).toFixed(1), style: +(100 * ((m1.RecalcStyleDuration - m0.RecalcStyleDuration) / wall)).toFixed(1) };
      console.log(name.padEnd(10), JSON.stringify(out[name]));
    };
    // a hand moves the mouse about every 8 ms; the path is paced by the clock, not by the round trip
    const path = async (pts, ms) => {
      const t0 = Date.now();
      for (let i = 0; i < pts.length; i++) {
        await mouse(b, "mouseMoved", pts[i][0], pts[i][1]);
        const wait = t0 + ((i + 1) * ms) / pts.length - Date.now();
        if (wait > 0) await sleep(wait);
      }
    };
    const scribble = (cx, cy, n) => Array.from({ length: n }, (_, i) => [cx + 300 * Math.cos(i / 25) * (1 - i / (2 * n)), cy + 200 * Math.sin(i / 17)]);
    const grip = "(() => { const r = document.querySelector('.vfd-grip').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()";
    await measure("idle", () => sleep(2000));
    await measure("pencil", async () => {
      await tool(b, "pencil");
      for (let k = 0; k < 3; k++) {
        const pts = scribble(640, 400 + k * 30, 250);
        await mouse(b, "mouseMoved", pts[0][0], pts[0][1]);
        await mouse(b, "mousePressed", pts[0][0], pts[0][1]);
        await path(pts, 2000);
        await mouse(b, "mouseReleased", pts[pts.length - 1][0], pts[pts.length - 1][1]);
      }
    });
    // one long curve across the whole page: the stroke keeps growing, a real hand on a big monitor
    await measure("long", async () => {
      await tool(b, "pencil");
      const n = 900, pts = Array.from({ length: n }, (_, i) => [60 + ((PW - 120) * i) / n, PH / 2 + (PH / 3) * Math.sin(i / 45) * Math.cos(i / 170)]);
      await mouse(b, "mouseMoved", pts[0][0], pts[0][1]);
      await mouse(b, "mousePressed", pts[0][0], pts[0][1]);
      await path(pts, 4000);
      await mouse(b, "mouseReleased", pts[n - 1][0], pts[n - 1][1]);
    });
    await measure("shapes", async () => {
      for (const id of ["rect", "oval", "line"]) {
        await tool(b, id);
        await mouse(b, "mouseMoved", 200, 200);
        await mouse(b, "mousePressed", 200, 200);
        await path(Array.from({ length: 120 }, (_, i) => [200 + i * 5, 200 + i * 3]), 1000);
        await mouse(b, "mouseReleased", 800, 560);
      }
    });
    await measure("fade", () => sleep(7500));
    await tool(b, "line");   // let go of the tool
    await measure("dragbar", async () => {
      const [gx, gy] = await b.ev(grip);
      await mouse(b, "mouseMoved", gx, gy);
      await mouse(b, "mousePressed", gx, gy);
      await path(Array.from({ length: 250 }, (_, i) => [gx + i * 2, gy + 250 * Math.sin(i / 40) * (i / 250)]), 2000);
      await mouse(b, "mouseReleased", gx + 500, gy);
    });
    let openMs = 0;   // the script time of opening the popover (the click handler up to the forced layout)
    await measure("popover", async () => {
      await until(() => b.ev("!document.querySelector('.vfd-btn[data-act=mg]').hidden"), "the Motion Gallery icon", 20000);
      openMs = await b.ev("(() => { const t = performance.now(); document.querySelector('.vfd-btn[data-act=mg]').click(); return performance.now() - t; })()");
      await until(() => b.ev("document.querySelectorAll('.vfd-card').length === 4"), "cards");
      const [gx, gy] = await b.ev(grip);
      await mouse(b, "mouseMoved", gx, gy);
      await mouse(b, "mousePressed", gx, gy);
      await path(Array.from({ length: 150 }, (_, i) => [gx - i * 2, gy + i * 1.5]), 1200);
      await mouse(b, "mouseReleased", gx - 300, gy + 225);
      await sleep(500);
    });
    await measure("toast", async () => {
      await b.ev("document.querySelector('.vfd-card').click()");
      const [gx, gy] = await b.ev(grip);
      await mouse(b, "mouseMoved", gx, gy);
      await mouse(b, "mousePressed", gx, gy);
      await path(Array.from({ length: 150 }, (_, i) => [gx + i * 3, gy - i]), 1200);
      await mouse(b, "mouseReleased", gx + 450, gy - 150);
      await sleep(1500);
    });
    out.popover.openMs = +openMs.toFixed(1);
    console.log("popover opens in", out.popover.openMs, "ms of script");
    if (process.env.VF_PERF_JSON) fs.writeFileSync(process.env.VF_PERF_JSON, JSON.stringify(out, null, 1));
    for (const k of ["pencil", "shapes", "dragbar", "popover", "toast"]) {
      check(out[k].max < 100, `${k}: no frame longer than 100 ms (${out[k].max})`);
    }
  } finally { b.close(); h.close(); }
}

// snapshots for a review (not part of the default run): the island closed and with the colour popover open, strokes of
// every tool in several inks on a white, a light grey and a black page, in the light and the dark theme; VF_SHOTS = the folder
async function shots() {
  const dir = process.env.VF_SHOTS;
  if (!dir) throw new Error("VF_SHOTS is not set");
  fs.mkdirSync(dir, { recursive: true });
  const save = async (b, name) => fs.writeFileSync(`${dir}/${name}.png`, Buffer.from((await b.page("Page.captureScreenshot", { format: "png" })).data, "base64"));
  for (const th of (process.env.VF_THEMES || "light,dark").split(",")) {
    const h = newHub();
    await h.listen();
    const b = await launch();
    try {
      await load(b, h, `?theme=${th}&bg=light`);
      await view(b, 1000, 700);
      await b.ev("localStorage.removeItem('hub-video-feedback:ink')");
      await island(b, 0.6);
      await b.ev("(() => { const t = performance.now(); performance.now = () => t; })()");   // strokes do not fade while the shots are taken
      await b.ev("document.documentElement.style.background = document.body.style.background = '#fff'");
      await save(b, `${th}-1-closed`);
      await b.ev("document.querySelector('.vfd-color').click()");
      await sleep(500);
      await save(b, `${th}-2-popover`);
      await b.ev("document.querySelector('.vfd-color').click()");
      await sleep(300);
      const ink = (hex) => b.ev(`(() => { const i = (document.querySelector('.vfd-color').click(), document.querySelector('.vfd-hex input')); i.value = "${hex}"; i.dispatchEvent(new Event("input", { bubbles: true })); document.querySelector('.vfd-color').click(); })()`);
      for (const [bgName, bg] of [["white", "#ffffff"], ["grey", "#d9d9d9"], ["black", "#000000"]]) {
        await b.ev(`document.documentElement.style.background = document.body.style.background = "${bg}"`);
        // one row per ink: red (default), yellow, blue, black, white; each row draws pencil, line, rectangle, oval
        let row = 0;
        for (const hex of ["FF3B30", "FFD60A", "0A84FF", "1C1C1E", "FFFFFF"]) {
          await ink(hex);
          await sleep(200);
          const y = 180 + row * 90;
          await tool(b, "pencil");
          await drag(b, [120, y + 30], [260, y]);
          await tool(b, "line");
          await drag(b, [300, y + 30], [440, y]);
          await tool(b, "rect");
          await drag(b, [480, y - 20], [600, y + 40]);
          await tool(b, "oval");
          await drag(b, [640, y - 20], [760, y + 40]);
          row++;
        }
        await save(b, `${th}-3-strokes-${bgName}`);
        await b.ev("document.querySelector('.vfd-btn[data-act=clear], .vfd-btn[data-act=undo]')?.click()");
        await sleep(100);
      }
    } finally { b.close(); h.close(); }
  }
}

// 11. full screen: the island and the canvas move into the fullscreen element (the rest of the page is inert there), the island
// still takes the mouse and the canvas still draws; a video or an iframe cannot hold children, so there they stay on the page.
// The island also has a stop button while a recording runs
async function fullscreen() {
  const h = newHub();
  await h.listen();
  const b = await launch();
  const gesture = (expr) => b.page("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true, userGesture: true });
  const enter = async (id) => {
    const r = await gesture(`document.${id === "html" ? "documentElement" : `getElementById("${id}")`}.requestFullscreen().then(() => "ok", (e) => String(e))`);
    check(r.result.value === "ok", `${id}: full screen entered (${r.result.value})`);
    await until(() => b.ev("!!document.fullscreenElement"), `${id}: fullscreenElement is set`, 10000);
    await sleep(500);
  };
  const leave = async () => {
    await gesture("document.exitFullscreen().then(() => 1)");
    await until(() => b.ev("!document.fullscreenElement"), "full screen left", 10000);
    await sleep(500);
  };
  const where = () => b.ev("({ root: document.querySelector('.vfd-root').parentElement.localName + '#' + document.querySelector('.vfd-root').parentElement.id, canvas: document.querySelector('.vf-draw').parentElement.localName + '#' + document.querySelector('.vf-draw').parentElement.id })");
  const gripAt = () => b.ev("(() => { const r = document.querySelector('.vfd-grip').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()");
  const gripHit = () => b.ev("(() => { const r = document.querySelector('.vfd-grip').getBoundingClientRect(); const e = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return !!e && !!e.closest('.vfd-island'); })()");
  const inView = () => b.ev("(() => { const r = document.querySelector('.vfd-island').getBoundingClientRect(); return r.width > 0 && r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight; })()");
  try {
    await load(b, h, `?bg=light&fs${process.env.VF_THEME ? "&theme=" + process.env.VF_THEME : ""}`);   // VF_THEME: for the snapshots in the dark theme
    await view(b);
    await island(b, 0.3);
    // the stop button: only while recording, with the time of the hub's own button
    const stopBtn = "document.querySelector('.vfd-rec')";
    check(await b.ev(`!${stopBtn}.hidden && /^\\d+:\\d\\d$/.test(${stopBtn}.querySelector('.vf-time').textContent)`), "the stop button is on the island with the time");
    check(await b.ev(`${stopBtn}.nextElementSibling.classList.contains('vfd-sep') && !${stopBtn}.previousElementSibling.classList.contains('vfd-sep')`), "the stop button has a divider only after it, none before (the bin is its neighbour)");
    await tool(b, "pencil");
    await drag(b, [100, 300], [200, 300]);
    check(near(await pixel(b, 150, 300), [...DEFAULT_INK, 255], 2), "a stroke on the page before full screen");

    // the whole page
    await enter("html");
    check(await b.ev("document.querySelector('.vfd-root').parentElement === document.documentElement"), "the whole page: the island stays outside <body>");
    check(await gripHit(), "the whole page: the island takes the mouse");
    await tool(b, "line");
    await drag(b, [100, 400], [200, 400]);
    check(near(await pixel(b, 150, 400), [...DEFAULT_INK, 255], 2), "the whole page: the canvas draws");
    await leave();

    // a block
    await enter("fsbox");
    check(await b.ev("document.fullscreenElement.id") === "fsbox", "the block is the fullscreen element");
    let w = await where();
    check(w.root === "div#fsbox" && w.canvas === "div#fsbox", `a block: the island and the canvas are inside it (${JSON.stringify(w)})`);
    check(await inView(), "a block: the island is on the screen");
    check(await gripHit(), "a block: the island takes the mouse");
    const before = await gripAt();
    await drag(b, before, [before[0] + 150, before[1] + 120]);
    const after = await gripAt();
    check(Math.abs(after[0] - before[0] - 150) < 10 && Math.abs(after[1] - before[1] - 120) < 10, `a block: the grip drags the island (${before} → ${after})`);
    await tool(b, "pencil");   // another tool than before: a second click on the same one would put it down
    await drag(b, [100, 250], [200, 250]);
    check(near(await pixel(b, 150, 250), [...DEFAULT_INK, 255], 2), "a block: the canvas draws");
    await b.ev("document.querySelector('.vfd-color').click()");
    await sleep(300);
    check(await b.ev("(() => { const r = document.querySelector('.vfd-sw').getBoundingClientRect(); const e = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return !!e && !!e.closest('.vfd-cpop'); })()"), "a block: the colour popover is on the screen and takes the mouse");
    await b.ev("document.querySelector('.vfd-color').click()");
    await leave();
    w = await where();
    check(w.root === "html#" && w.canvas === "body#", `full screen left: back on the page (${JSON.stringify(w)})`);
    check(await inView(), "full screen left: the island is on the screen");

    // in full screen the island grows with the interface: scale = height / 900 within 1..1.5, only in full screen
    check(!(await b.ev("document.querySelector('.vfd-root').style.transform")).includes("scale"), "outside full screen the island is not scaled");
    await view(b, 1400, 1350);
    await sleep(300);
    await enter("fsbox");
    check((await b.ev("document.querySelector('.vfd-root').style.transform")).endsWith("scale(1.5)"), "full screen at 1350 px: the island is scaled 1.5");
    check(await b.ev("(() => { const r = document.querySelector('.vfd-root'), i = document.querySelector('.vfd-island').getBoundingClientRect(); return Math.abs(i.width - r.offsetWidth * 1.5) < 2; })()"), "the island is drawn 1.5 times bigger");
    check(await inView(), "the scaled island is on the screen");
    await shotOf(b, "fullscreen-island-scaled");
    check(await gripHit(), "the scaled island takes the mouse");
    await leave();
    check(!(await b.ev("document.querySelector('.vfd-root').style.transform")).includes("scale"), "full screen left: the island is not scaled again");
    await view(b);
    await sleep(300);

    // a video and an image cannot hold the island: the player's own fullscreen button cannot be taken over after the fact (the browser
    // wants a fresh click for a second fullscreen element), so while the island is open the native button is off and our own sits on
    // the video; the same box opens by a double click and by a script's requestFullscreen(). It holds a copy, the island and the canvas
    const fsBtn = "document.querySelector('.vfd-fs')";
    const vidCenter = () => b.ev("(() => { const r = document.getElementById('fsvid').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()");
    const btnCenter = () => b.ev(`(() => { const r = ${fsBtn}.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
    const click = async ([x, y], n = 1) => {
      await mouse(b, "mouseMoved", x, y);
      for (let i = 1; i <= n; i++) {
        await b.page("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: i });
        await b.page("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: i });
      }
    };
    let drawn = 0;
    const inViewer = async (id) => {
      await until(() => b.ev("document.fullscreenElement?.classList.contains('vfd-viewer')"), `${id}: our viewer box is the fullscreen element`, 10000);
      await sleep(400);
      w = await where();
      check(w.root === "div#" && w.canvas === "div#", `${id}: the island and the canvas are inside the viewer (${JSON.stringify(w)})`);
      check(await b.ev("document.querySelector('.vfd-viewer-media').localName") === (id.startsWith("fsimg") ? "img" : "video"), `${id}: the viewer holds a copy`);
      check(await inView(), `${id}: the island is on the screen`);
      check(await gripHit(), `${id}: the island takes the mouse`);
      if (!await b.ev("document.querySelector('.vfd-btn[aria-pressed=true][data-tool]')")) await tool(b, "line");   // a second click on the same tool would put it down
      const row = 500 + 10 * (++drawn);
      await drag(b, [100, row], [220, row]);
      check(near(await pixel(b, 160, row), [...DEFAULT_INK, 255], 2), `${id}: the canvas draws over the viewer`);
      check(await phase(b) === "rec", `${id}: the recording goes on`);
      if (drawn === 1) await shotOf(b, "fullscreen-island-and-stroke");
    };
    const back = async (id) => {
      w = await where();
      check(w.root === "html#" && w.canvas === "body#", `${id}: left: back on the page (${JSON.stringify(w)})`);
      check(await b.ev("!document.querySelector('.vfd-viewer')"), `${id}: our box is gone`);
      check(await inView(), `${id}: left: the island is on the screen`);
    };

    check(await b.ev("document.getElementById('fsvid').controlsList.contains('nofullscreen')"), "fsvid: the native fullscreen button is off while the island is open");
    await mouse(b, "mouseMoved", ...(await vidCenter()));
    await until(() => b.ev(`!${fsBtn}.hidden`), "fsvid: our fullscreen button shows on the video", 5000);

    // 1) our button
    await click(await btnCenter());
    await inViewer("fsvid");
    check(await b.ev("document.getElementById('fsvid').paused"), "the original video is paused while the copy is shown");
    check(await b.ev("document.querySelector('.vfd-viewer-media').controlsList.contains('nofullscreen')"), "fsvid: the copy has no native fullscreen button either");
    // the same button leaves
    await mouse(b, "mouseMoved", 5, 5);
    await mouse(b, "mouseMoved", ...(await b.ev("(() => { const r = document.querySelector('.vfd-viewer-media').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()")));
    await until(() => b.ev(`!${fsBtn}.hidden`), "fsvid: the button shows on the copy", 5000);
    // the button stands where the native one stood: circle 48 (icon 36); centre 72/48 from the corner up to 1440 px of the window, 112/56 over it (the browser's bar grows)
    const fsGeo = () => b.ev(`(() => { const m = document.querySelector('.vfd-viewer-media').getBoundingClientRect(), r = ${fsBtn}.getBoundingClientRect(); return [Math.round(r.width), Math.round(m.right - (r.x + r.width / 2)), Math.round(m.bottom - (r.y + r.height / 2))]; })()`);
    check(JSON.stringify(await fsGeo()) === "[48,72,48]", `fsvid: the leave button is 48 px, 72/48 from the corner (${await fsGeo()})`);
    await click(await btnCenter());
    await until(() => b.ev("!document.fullscreenElement"), "fsvid: the button leaves full screen", 10000);
    await sleep(500);
    await back("fsvid");

    // 2) a double click on the video
    // with a tool in hand a double click belongs to the drawing: put it down, so that the video gets the mouse
    const topAtVideo = async () => { const [x, y] = await vidCenter(); return b.ev(`document.elementFromPoint(${x}, ${y}).localName`); };
    if (await topAtVideo() !== "video") await b.ev("document.querySelector('.vfd-btn[aria-pressed=true][data-tool]')?.click()");
    check(await topAtVideo() === "video", "fsvid: with no tool the video takes the mouse");
    await click(await vidCenter(), 2);
    await inViewer("fsvid (double click)");
    await leave();
    await back("fsvid (double click)");

    // 3) a script (or the page's own button) asks for fullscreen on the video or the image: the same box
    for (const id of ["fsvid", "fsimg"]) {
      await enter(id);
      await inViewer(`${id} (script)`);
      await leave();
      await back(`${id} (script)`);
    }

    // a window wider than 1440 px: the browser's bar is bigger, so is our button
    await view(b, 1600, 900);
    await sleep(300);
    await enter("fsvid");
    await until(() => b.ev("document.fullscreenElement?.classList.contains('vfd-viewer')"), "wide: the viewer is the fullscreen element", 10000);
    await mouse(b, "mouseMoved", 5, 5);
    await mouse(b, "mouseMoved", ...(await b.ev("(() => { const r = document.querySelector('.vfd-viewer-media').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()")));
    await until(() => b.ev(`!${fsBtn}.hidden`), "wide: the button shows on the copy", 5000);
    check(JSON.stringify(await fsGeo()) === "[48,112,56]", `wide: the leave button is 48 px, 112/56 from the corner (${await fsGeo()})`);
    check(await b.ev(`Math.round(${fsBtn}.querySelector('.vfd-i, svg').getBoundingClientRect().width)`) === 36, "wide: the icon in it is 36 px");
    await leave();
    await back("wide");
    await view(b);
    await sleep(300);

    // an iframe cannot be copied: it stays in its own fullscreen, the island stays on the page (it floats out in a browser with
    // Picture-in-Picture for documents, which headless Chrome has not), nothing breaks
    await enter("fsifr");
    w = await where();
    check(w.root === "html#" && w.canvas === "body#", "fsifr: no children possible, the island stays on the page");
    check(await phase(b) === "rec", "fsifr: the recording goes on");
    await leave();

    // F11: the window gets big without a fullscreen element
    await view(b, 1600, 900);
    await sleep(300);
    check(await inView(), "a bigger window: the island is on the screen");
    check(await b.ev("document.querySelector('.vf-draw').width >= 1600"), "a bigger window: the canvas follows");

    // the stop button stops and sends, the island goes away
    await b.ev(`${stopBtn}.click()`);
    await until(() => h.sends.length, "the recording is sent after the stop button", 60000);
    await until(async () => !(await phase(b)), "the recording stopped", 20000);
    check(await b.ev("!document.querySelector('.vfd-island')?.checkVisibility?.()"), "the stop button closes the island");
    check(await b.ev("!document.getElementById('fsvid').controlsList.contains('nofullscreen') && !document.getElementById('fsvid').hasAttribute('data-vfd-fs') && !document.querySelector('.vfd-fs')"), "closing the island gives the native fullscreen button back");
  } finally { b.close(); h.close(); }
}

// a fake Document Picture-in-Picture: an off-screen iframe stands in for the window (headless Chrome has no such API).
// gesture: it refuses like a browser without a user action
const fakePip = (gesture, on = true) => `(() => {
  window.__pip = null; window.__pipTries = 0; window.__vfPip = ${on};
  Object.defineProperty(window, "documentPictureInPicture", { configurable: true, value: { requestWindow: async ({ width, height }) => {
    window.__pipTries++;
    if (${gesture} && !navigator.userActivation.isActive) throw new DOMException("needs a user action", "NotAllowedError");
    const f = document.createElement("iframe");
    f.id = "fakepip";
    f.style.cssText = "position:fixed;left:-5000px;top:0;border:0;width:" + width + "px;height:" + height + "px";
    document.body.append(f);
    const w = f.contentWindow;
    w.close = () => { f.remove(); };
    // the geometry of a real window: a frame around the page, a screen (the page's viewport) it cannot leave, a resize that
    // keeps the top left, and a browser that pushes a window back onto the screen when it grows past an edge
    const CH = { w: 0, h: 32 }, SW = innerWidth, SH = innerHeight;
    const fx = window.__pipFixed;
    const g = { x: 0, y: 0, w: (fx ? fx.w : width) + CH.w, h: (fx ? fx.h : height) + CH.h };
    f.style.width = (g.w - CH.w) + "px"; f.style.height = (g.h - CH.h) + "px";
    const clamp = () => { g.x = Math.max(0, Math.min(g.x, SW - g.w)); g.y = Math.max(0, Math.min(g.y, SH - g.h)); };
    const apply = () => {
      f.style.width = (g.w - CH.w) + "px"; f.style.height = (g.h - CH.h) + "px";
      queueMicrotask(() => w.dispatchEvent(new Event("resize")));
      if (window.__pipVisible) { f.style.left = g.x + "px"; f.style.top = g.y + "px"; f.style.zIndex = 2147483647; f.style.boxShadow = "0 8px 32px #0006"; }
    };
    g.x = SW - g.w - 20; g.y = SH - g.h - 20;
    const get = (k, v) => Object.defineProperty(w, k, { configurable: true, get: v });
    get("screenX", () => g.x); get("screenY", () => g.y); get("outerWidth", () => g.w); get("outerHeight", () => g.h);
    get("innerWidth", () => g.w - CH.w); get("innerHeight", () => g.h - CH.h);
    get("screen", () => ({ availLeft: 0, availTop: 0, availWidth: SW, availHeight: SH }));
    Object.defineProperty(w, "resizeTo", { configurable: true, value: (nw, nh) => { const fx = window.__pipFixed; g.w = (fx ? fx.w : nw) + CH.w; g.h = (fx ? fx.h : nh) + CH.h; clamp(); apply(); } });
    Object.defineProperty(w, "moveTo", { configurable: true, value: (x, y) => { g.x = x; g.y = y; clamp(); apply(); } });
    window.__pipGeo = () => ({ x: g.x, y: g.y, w: g.w, h: g.h, right: g.x + g.w, bottom: g.y + g.h });
    window.__pipPlace = (x, y) => { g.x = x; g.y = y; clamp(); apply(); };
    window.__pipUserSize = (nw, nh) => { g.w = nw + CH.w; g.h = nh + CH.h; clamp(); apply(); };   // the person pulls an edge
    window.__pip = w;
    return w;
  } } });
})()`;
const inPip = "!!window.__pip && !!window.__pip.document.querySelector('.vfd-root')";
const noStrip = "document.querySelectorAll('[class*=vfd-away]').length === 0";

// 12. the island opens in its own window at once, for any recording: the window is as big as the panel, the page keeps nothing
// of it (no note, no way back), closing the window closes the island and the recording goes on, the pen button on the page
// brings it back, the stop button works from the window
async function away() {
  const h = newHub();
  await h.listen();
  const b = await launch();
  try {
    await load(b, h, "?bg=light");
    await view(b);
    await b.ev(fakePip(false));
    await record(b, 0);
    await until(() => b.ev(inPip), "the island opened in its own window by itself", 10000);
    await sleep(300);
    check(await b.ev(noStrip), "no note on the page");
    check(await b.ev("!document.querySelector('.vfd-root')"), "the island is not on the page");
    check(await b.ev("window.__pip.document.documentElement.classList.contains('vfd-pip-doc') && !!window.__pip.document.querySelector('.vfd-root.vfd-pip')"), "the window has the island in its floating form");
    check(await b.ev("window.__pip.document.querySelector('.vfd-btn[data-act=pip]').hidden"), "no way back is offered in the window");
    check(await b.ev("(() => { const d = window.__pip.document; return d.querySelector('.vfd-trash').nextElementSibling === d.querySelector('.vfd-rec'); })()"), "no divider between the bin and the stop button");
    // the window is exactly the panel: no empty space around it
    const [fw, fh, pw, ph, pl, pt] = await b.ev(`(() => { const f = document.getElementById('fakepip'); const r = window.__pip.document.querySelector('.vfd-island').getBoundingClientRect(); return [f.clientWidth, f.clientHeight, r.width, r.height, r.left, r.top]; })()`);
    check(Math.abs(fw - pw) <= 1.5 && Math.abs(fh - ph) <= 1.5 && pl <= 1 && pt <= 1, `the window is the size of the panel (window ${fw}x${fh}, panel ${pw.toFixed(1)}x${ph.toFixed(1)} at ${pl.toFixed(1)},${pt.toFixed(1)})`);
    check(await phase(b) === "rec", "the recording goes on while the island is in the window");
    check(await b.ev("!!document.querySelector('.vf-draw')"), "the canvas stays on the page");
    if (process.env.VF_SHOT_DIR) {   // the fake window sits off the screen: bring it on for the snapshot
      await b.ev("document.getElementById('fakepip').style.cssText += ';left:40px;top:160px;z-index:2147483647;box-shadow:0 8px 32px #0006'");
      await shotOf(b, "island-in-its-own-window");
      await b.ev("document.getElementById('fakepip').style.left = '-5000px'");
    }
    // closing the window closes the island, the recording goes on
    await b.ev("(() => { const w = window.__pip; w.close(); w.dispatchEvent(new Event('pagehide')); })()");
    await until(() => b.ev("globalThis.__videoFeedback().island.isOpen() === false"), "closing the window closed the island", 10000);
    check(await b.ev("!document.getElementById('fakepip') && !document.querySelector('.vfd-root')"), "no window, no island on the page");
    check(await b.ev(noStrip), "still no note on the page");
    check(await phase(b) === "rec", "the recording goes on after the window is closed");
    // the pen button on the page brings it back, into a window again
    const pen = "window.__root.querySelector('.vf-pen')";
    await until(() => b.ev(`!${pen}.hidden`), "the pen button appears");
    await b.ev(`${pen}.click()`);
    await until(() => b.ev(inPip), "the pen brought the island back into a window", 10000);
    // and the stop button works from the window
    await b.ev("window.__pip.document.querySelector('.vfd-rec').click()");
    await until(() => h.sends.length, "the recording is sent from the window's stop button", 60000);
    await until(async () => !(await phase(b)), "the recording stopped", 20000);
    check(await b.ev("!document.getElementById('fakepip') && !document.querySelector('.vfd-root')?.checkVisibility?.()"), "after the stop: no window, no island");
  } finally { b.close(); h.close(); }
}

// 16b. A window the browser keeps smaller than the panel (a Mac refuses the size it is asked for): the island shrinks to fit, nothing is
// cut off, the window is painted all over in the page's colours, and the minimize button puts the island back on the page
async function narrowPip() {
  const h = newHub();
  await h.listen();
  const b = await launch();
  try {
    await load(b, h, `?bg=light${process.env.VF_PIP_THEME ? "&theme=" + process.env.VF_PIP_THEME : ""}`);
    await view(b);
    await b.ev(fakePip(false));
    await b.ev("window.__pipFixed = { w: 270, h: 230 }");
    await record(b, 0);
    await until(() => b.ev(inPip), "the island opened in its own window", 10000);
    await sleep(500);
    const doc = "window.__pip.document";
    const [iw, ihh, right, bottom, left] = await b.ev(`(() => { const r = ${doc}.querySelector('.vfd-island').getBoundingClientRect(); return [window.__pip.innerWidth, window.__pip.innerHeight, r.right, r.bottom, r.left]; })()`);
    check(await b.ev(`(() => { const e = ${doc}.querySelector('.vfd-island'); return e.getBoundingClientRect().width >= e.offsetWidth * 0.99; })()`), "the island keeps its size in a window smaller than the panel");
    check(left >= -1 && left <= 1 && right > iw, `the island is pressed to the left edge and cut off on the right (window ${iw}, island ${left.toFixed(0)}..${right.toFixed(0)})`);
    check(bottom <= ihh + 1, `the island is not cut off at the bottom (window ${ihh}, island ends ${bottom.toFixed(0)})`);
    check(await b.ev(`(() => { const r = ${doc}.querySelector('.vfd-rec').getBoundingClientRect(); return r.width >= 20; })()`), "the stop button keeps its size");
    check(await b.ev(`(() => { const d = ${doc}; const c = getComputedStyle(d.documentElement).backgroundColor, k = getComputedStyle(d.body).backgroundColor; const i = getComputedStyle(d.querySelector('.vfd-island')).backgroundColor; return c !== 'rgba(0, 0, 0, 0)' && c === k && c === i; })()`), "the window is painted all over in the island colour");
    check(await b.ev(`(() => { const d = ${doc}; return d.body.getBoundingClientRect().height >= window.__pip.innerHeight - 1; })()`), "the body fills the window");
    check(await b.ev(`(() => { const r = ${doc}.querySelector('.vfd-island').getBoundingClientRect(); return Math.abs(r.top - (window.__pip.innerHeight - r.bottom)) <= 2; })()`), "the island sits in the middle of the window height");
    check(await b.ev(`getComputedStyle(${doc}.querySelector('.vfd-min')).display !== 'none'`), "the minimize button is shown in the window");
    check(await b.ev("!document.querySelector('.vfd-min') || getComputedStyle(document.querySelector('.vfd-min')).display === 'none'"), "no minimize button on the page");
    if (process.env.VF_SHOTS) {
      fs.mkdirSync(process.env.VF_SHOTS, { recursive: true });
      await b.ev("window.__pipVisible = true; window.__pipPlace(40, 40); 0");
      await sleep(300);
      fs.writeFileSync(`${process.env.VF_SHOTS}/pip-${process.env.VF_PIP_NAME || "light"}.png`, Buffer.from((await b.page("Page.captureScreenshot", { format: "png" })).data, "base64"));
    }
    // the browser let the window be resized only from a click inside it: the first press fits the window to the island
    const before = await b.ev("window.__pip.innerHeight");
    await b.ev(`window.__pipFixed = null; ${doc}.querySelector('.vfd-island').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); 0`);
    await sleep(400);
    const after = await b.ev("window.__pip.innerHeight");
    check(after < before - 40, `the first press inside the window fits it to the island (height ${before} -> ${after})`);
    await b.ev(`${doc}.querySelector('.vfd-min').click()`);
    await until(() => b.ev("!document.getElementById('fakepip') && !!document.querySelector('.vfd-root') && !document.querySelector('.vfd-root.vfd-pip')"), "the island is back on the page and the window is closed", 10000);
    check(await phase(b) === "rec", "the recording goes on after the island is minimized");
    await b.ev("document.querySelector('.vfd-rec').click()");
    await until(() => h.sends.length, "the recording is sent from the page", 60000);
  } finally { b.close(); h.close(); }
}

// 16b. A browser that shows the island's window without the plugin's window rules (Dia on macOS: a small window, the copied
// stylesheet has no effect there) and resizes it without a resize event: the island still fits, sits in the middle and the
// window is painted in the island's colour, not left white
// on a Mac there is no floating window whatever the browser offers: the pen button is hidden, a recording keeps the island on the page,
// the screen is asked for as a whole monitor
async function macNoPip() {
  const h = newHub();
  await h.listen();
  const b = await launch();
  try {
    await load(b, h, "?bg=light&plat=mac");
    await view(b);
    await b.ev(fakePip(false));
    await record(b, 0);
    await until(() => b.ev("!!document.querySelector('.vfd-root')"), "the island opened on the page", 10000);
    await sleep(1500);
    check(await b.ev("window.__pipTries") === 0, "the floating window was not requested on a Mac");
    check(await b.ev("!window.__pip"), "no floating window");
    check(await b.ev("document.querySelector('.vfd-root .vfd-btn[data-act=pip], .vfd-root [data-act=pip]')?.hidden === true"), "no float-out button");
    check(await b.ev("window.__displayOpts?.video?.displaySurface") === "monitor", "the whole screen is asked for");
  } finally { b.close(); }
  // the same page as Windows still floats out
  const w = await launch();
  try {
    await load(w, h, "?bg=light&plat=win");
    await view(w);
    await w.ev(fakePip(false));
    await record(w, 0);
    await until(() => w.ev(inPip), "the island opened in its own window off a Mac", 10000);
  } finally { w.close(); h.close(); }
}

async function diaPip() {
  const h = newHub();
  await h.listen();
  const b = await launch();
  try {
    await load(b, h, `?bg=light${process.env.VF_PIP_THEME ? "&theme=" + process.env.VF_PIP_THEME : ""}`);
    await view(b);
    await b.ev(fakePip(false));
    await b.ev("window.__pipFixed = { w: 175, h: 130 }");
    const surf = await b.ev("(() => { const t = document.createElement('i'); t.className = 'vfd-root'; t.style.color = 'var(--vfd-surface)'; document.body.append(t); const c = getComputedStyle(t).color; t.remove(); return c; })()");
    await record(b, 0);
    await until(() => b.ev(inPip), "the island opened in its own window", 10000);
    const doc = "window.__pip.document";
    await until(() => b.ev(`[...${doc}.styleSheets].some((s) => { try { return s.cssRules.length > 0; } catch { return false; } })`), "the window has its styles", 10000);
    await b.ev(`(() => { for (const s of ${doc}.styleSheets) { try { for (let i = s.cssRules.length - 1; i >= 0; i--) if ((s.cssRules[i].selectorText || "").includes("vfd-pip")) s.deleteRule(i); } catch {} } return 0; })()`);
    // the window grows by a few pixels without telling anyone
    await b.ev("document.getElementById('fakepip').style.height = '134px'; 0");
    await sleep(1000);
    if (process.env.VF_SHOTS) {
      fs.mkdirSync(process.env.VF_SHOTS, { recursive: true });
      await b.ev("window.__pipVisible = true; window.__pipPlace(40, 40); 0");
      await sleep(300);
      fs.writeFileSync(`${process.env.VF_SHOTS}/dia-${process.env.VF_PIP_NAME || "light"}.png`, Buffer.from((await b.page("Page.captureScreenshot", { format: "png" })).data, "base64"));
    }
    const [iw, ihh, l, t, r, bt] = await b.ev(`(() => { const e = ${doc}.querySelector('.vfd-island').getBoundingClientRect(); const d = ${doc}.documentElement; return [d.clientWidth, d.clientHeight, e.left, e.top, e.right, e.bottom]; })()`);
    check(await b.ev(`(() => { const e = ${doc}.querySelector('.vfd-island'); return e.getBoundingClientRect().width >= e.offsetWidth * 0.99; })()`), "the island keeps its size, it is not shrunk to the window");
    check(l >= -1 && l <= 1 && t >= -1 && bt <= ihh + 1, `the island is pressed to the top left corner and is not cut off at the bottom (window ${iw}x${ihh}, island ${l.toFixed(0)},${t.toFixed(0)}..${r.toFixed(0)},${bt.toFixed(0)})`);
    const btns = await b.ev(`['.vfd-rec', '.vfd-trash', '.vfd-min'].map((q) => { const e = ${doc}.querySelector(q); const r = e && e.getBoundingClientRect(); return q + ':' + (r ? r.width.toFixed(0) : 'none') + (r && r.width >= 20 ? '' : '!'); }).join(' ')`);
    check(!btns.includes("!"), `stop, trash and minimize keep their size (${btns})`);
    const [hb, bb, ib] = await b.ev(`(() => { const d = ${doc}; return [getComputedStyle(d.documentElement).backgroundColor, getComputedStyle(d.body).backgroundColor, getComputedStyle(d.querySelector('.vfd-island')).backgroundColor]; })()`);
    const solid = (c) => c !== "rgba(0, 0, 0, 0)" && c !== "transparent";
    check(solid(hb) && solid(bb) && hb === bb, `the window is painted one colour (html ${hb}, body ${bb})`);
    check(bb === surf, `the window has the island's theme surface (${bb}, theme ${surf})`);
    await b.ev(`${doc}.querySelector('.vfd-min').click()`);
    await until(() => b.ev("!document.getElementById('fakepip') && !!document.querySelector('.vfd-root') && !document.querySelector('.vfd-root.vfd-pip')"), "the island is back on the page", 10000);
    check(await b.ev("document.querySelector('.vfd-root').style.transform === '' || !document.querySelector('.vfd-root').style.position"), "the page island lost the window's inline placement");
    check(await phase(b) === "rec", "the recording goes on after the island is minimized");
    await b.ev("document.querySelector('.vfd-rec').click()");
    await until(() => h.sends.length, "the recording is sent from the page", 60000);
  } finally { b.close(); h.close(); }
}

// 16c. The island keeps one size: in a window that is smaller than the panel (Dia opens it small and may refuse to grow it) it is
// not shrunk to fit, its buttons stay as big as on the page; a press in the window asks for the room, and when the window
// grows the island is whole at the same size
async function pipFixed() {
  const h = newHub();
  await h.listen();
  const b = await launch();
  try {
    await load(b, h, "?bg=light");
    await view(b);
    await b.ev(fakePip(false));
    await b.ev("window.__pipFixed = { w: 175, h: 130 }");
    await record(b, 0);
    await until(() => b.ev(inPip), "the island opened in its own window", 10000);
    const doc = "window.__pip.document";
    await until(() => b.ev(`[...${doc}.styleSheets].some((s) => { try { return s.cssRules.length > 0; } catch { return false; } })`), "the window has its styles", 10000);
    await sleep(600);
    const size = () => b.ev(`(() => { const e = ${doc}.querySelector('.vfd-island'); const r = e.getBoundingClientRect(); const d = ${doc}.documentElement; return [r.width / e.offsetWidth, r.left, r.top, r.right, r.bottom, d.clientWidth, d.clientHeight, e.offsetWidth]; })()`);
    let [k, l, t, r, bt, iw, ih, ow] = await size();
    check(k >= 0.99, `the island in a small window is not shrunk (scale ${k.toFixed(2)}, window ${iw}x${ih}, island ${ow} px wide)`);
    check(l >= -1 && t >= -1, `the island starts inside the window, the cut-off goes to the right and bottom (${l.toFixed(0)},${t.toFixed(0)})`);
    // the browser lets the window grow
    await b.ev("window.__pipFixed = null; 0");
    await b.ev(`${doc}.querySelector('.vfd-island').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'mouse', button: 0 })); 0`);
    await sleep(1200);
    [k, l, t, r, bt, iw, ih, ow] = await size();
    check(k >= 0.99, `the island has the same size after the window grew (scale ${k.toFixed(2)})`);
    check(l >= -1 && r <= iw + 1 && t >= -1 && bt <= ih + 1, `the whole island is in the grown window (window ${iw}x${ih}, island ${l.toFixed(0)},${t.toFixed(0)}..${r.toFixed(0)},${bt.toFixed(0)})`);
    await b.ev(`${doc}.querySelector('.vfd-min').click()`);
    await until(() => b.ev("!document.getElementById('fakepip') && !document.querySelector('.vfd-root.vfd-pip')"), "the island is back on the page", 10000);
    await b.ev("document.querySelector('.vfd-rec').click()");
    await until(() => h.sends.length, "the recording is sent from the page", 60000);
  } finally { b.close(); h.close(); }
}

// 17. Motion Gallery in the island's window: the gallery has its own cross (the island's cross, repeated), closing it brings the
// window back to its size, and the screen corner the window is pressed to stays where it was while it grows and shrinks
async function galleryClose() {
  const h = newHub({ gallery: true });
  await h.listen();
  const b = await launch();
  try {
    await load(b, h, "?bg=light");
    await view(b);
    await b.ev(fakePip(false));
    await record(b, 0);
    await until(() => b.ev(inPip), "the island opened in its own window", 10000);
    const mg = "window.__pip.document.querySelector('.vfd-btn[data-act=mg]')";
    await until(() => b.ev(`!${mg}.hidden`), "the Motion Gallery icon appears in the window", 20000);
    await b.ev("window.__pipVisible = true; 0");
    const geo = () => b.ev("window.__pipGeo()");
    const near = (a, c) => Math.abs(a - c) <= 1;
    // the window can take its old size later than 200 ms after the gallery is gone (up to 330 ms seen): wait for it, the checks
    // judge. Never sooner than 200 ms: a jump in that time has to be seen
    const shrunk = async (before) => {
      await sleep(200);
      let g;
      await until(async () => { g = await geo(); return near(g.w, before.w) && near(g.h, before.h); }, "", 10000).catch(() => {});
      return g;
    };
    const corners = [["bottom right", "br", 10000, 10000], ["top left", "tl", 0, 0], ["bottom left", "bl", 0, 10000], ["top right", "tr", 10000, 0]];
    // the stand-in window starts at the size measured on the page, and the real one is fitted to its content on the first change: open and
    // close the gallery once, so that every corner starts from the settled size
    await b.ev(`${mg}.click()`);
    await until(() => b.ev("window.__pip.document.querySelectorAll('.vfd-card').length === 4"), "the gallery opens once to settle the window");
    await b.ev("window.__pip.document.querySelector('.vfd-pop .vfd-pop-x').click()");
    await until(() => b.ev("!window.__pip.document.querySelector('.vfd-pop')"), "the gallery closes after the settling");
    await sleep(200);
    for (const [name, corner, x, y] of corners) {
      await b.ev(`window.__pipPlace(${x}, ${y}); 0`);
      const before = await geo();
      await shotOf(b, `gallery-${corner}-before`);
      await b.ev(`${mg}.click()`);
      await until(() => b.ev("window.__pip.document.querySelectorAll('.vfd-card').length === 4"), `${name}: the gallery opens in the window`);
      await sleep(200);
      const open = await geo();
      check(open.h > before.h, `${name}: the window grew for the gallery (${before.h} -> ${open.h})`);
      const edgeX = corner.endsWith("r") ? "right" : "x", edgeY = corner.startsWith("b") ? "bottom" : "y";
      check(near(open[edgeX], before[edgeX]) && near(open[edgeY], before[edgeY]), `${name}: the corner stays where it was while the window grows (${JSON.stringify(before)} -> ${JSON.stringify(open)})`);
      check(await b.ev("(() => { const w = window.__pip; const r = w.document.querySelector('.vfd-pop').getBoundingClientRect(); return r.bottom <= w.innerHeight + 1 && r.right <= w.innerWidth + 1 && r.left >= -1 && r.top >= -1; })()"), `${name}: the gallery is inside the window`);
      await shotOf(b, `gallery-${corner}-open`);
      // the cross: the island's own button, with the island's own icon
      const cross = await b.ev(`(() => { const d = window.__pip.document; const x = d.querySelector('.vfd-pop .vfd-pop-x'); const own = d.querySelector('.vfd-btn[data-act=close]'); if (!x || !own) return null; const a = x.getBoundingClientRect(), p = d.querySelector('.vfd-pop').getBoundingClientRect(); return { cls: x.classList.contains('vfd-btn'), same: x.innerHTML === own.innerHTML, label: x.getAttribute('aria-label') || '', w: a.width, h: a.height, inside: a.left >= p.left && a.right <= p.right && a.top >= p.top && a.bottom <= p.bottom }; })()`);
      check(!!cross && cross.cls && cross.same && cross.inside, `${name}: the gallery has the island's own cross (${JSON.stringify(cross)})`);
      check(!!cross && /Motion Gallery/.test(cross.label), `${name}: the cross says what it closes (${cross && cross.label})`);
      await b.ev("window.__pip.document.querySelector('.vfd-pop .vfd-pop-x').click()");
      await until(() => b.ev("!window.__pip.document.querySelector('.vfd-pop')"), `${name}: the cross closes the gallery`);
      const after = await shrunk(before);
      check(near(after.w, before.w) && near(after.h, before.h), `${name}: the window shrinks back (${JSON.stringify(before)} -> ${JSON.stringify(after)})`);
      check(near(after.x, before.x) && near(after.y, before.y), `${name}: the window is where it was, no jump (${JSON.stringify(before)} -> ${JSON.stringify(after)})`);
      check(await b.ev(`window.__pip.document.activeElement === ${mg} && ${mg}.getAttribute('aria-expanded') === 'false'`), `${name}: the focus is back on the gallery icon`);
      await shotOf(b, `gallery-${corner}-after`);
    }
    // Esc is the second way out: the window comes back the same way
    await b.ev("window.__pipPlace(10000, 10000); 0");
    const before = await geo();
    await b.ev(`${mg}.click()`);
    await until(() => b.ev("!!window.__pip.document.querySelector('.vfd-pop')"), "the gallery opens again");
    await b.ev("window.__pip.document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); 0");
    await until(() => b.ev("!window.__pip.document.querySelector('.vfd-pop')"), "Esc closes the gallery");
    const after = await shrunk(before);
    check(near(after.x, before.x) && near(after.y, before.y) && near(after.h, before.h), `Esc: the window is back in place (${JSON.stringify(before)} -> ${JSON.stringify(after)})`);
  } finally { b.close(); h.close(); }
}

// 16. the window for every kind of recording (a whole screen, a window, a tab). A browser that wants a user action first refuses
// it (the click on "Record" went into the screen pick): then the first press on the island opens it. A window the person closed
// is not opened again by itself. The window is a fake (see fakePip)
async function pipOnScreen() {
  const run = async (query, gesture, body) => {
    const h = newHub();
    await h.listen();
    const b = await launch();
    try {
      await load(b, h, query);
      await view(b);
      await b.ev(fakePip(gesture));
      await body(b, h);
    } finally { b.close(); h.close(); }
  };
  const stopped = async (b, h, label) => {
    await sleep(2000);   // some footage first: a recording stopped at once has nothing to send
    await b.ev("(window.__pip?.document.querySelector('.vfd-rec') || document.querySelector('.vfd-rec') || window.__root.querySelector('.vf-btn')).click()");   // the island may be closed: then the plugin's own button stops
    await until(() => h.sends.length, `${label}: the recording is sent`, 60000);
    await until(async () => !(await phase(b)), `${label}: the recording stopped`, 20000);
    check(await b.ev("!document.getElementById('fakepip')"), `${label}: the window is closed with the recording`);
    check(await b.ev(`${noStrip} && !document.querySelector('.vfd-root')?.checkVisibility?.()`), `${label}: no note, no island on the page`);
  };
  // a whole screen and a tab, the browser allows the window: it opens without a click
  for (const surface of ["surface=monitor", "tab"]) {
    await run(`?bg=light&${surface}`, false, async (b, h) => {
      await record(b, 0);
      await until(() => b.ev(inPip), `${surface}: the island is in its own window by itself`, 10000);
      check(await b.ev(`${noStrip} && !document.querySelector('.vfd-root')`), `${surface}: no note, the island is not on the page`);
      check(await phase(b) === "rec", `${surface}: the recording goes on`);
      check(await b.ev("!!document.querySelector('.vf-draw')"), `${surface}: the canvas stays on the page`);
      await stopped(b, h, surface);
    });
  }
  // a window, the browser asks for a user action first: the first press on the island opens it
  await run("?bg=light&surface=window", true, async (b, h) => {
    await record(b, 0);
    await until(() => b.ev("!!document.querySelector('.vfd-island')"), "window: the island waits on the page", 10000);
    await sleep(1200);
    check(await b.ev("window.__pipTries") >= 1 && !(await b.ev(inPip)), "window: the browser refused the window, the island waits on the page");
    check(await b.ev(noStrip), "window: no note");
    const [x, y] = await b.ev("(() => { const r = document.querySelector('.vfd-grip').getBoundingClientRect(); return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)]; })()");
    await mouse(b, "mousePressed", x, y);
    await mouse(b, "mouseReleased", x, y);
    await until(() => b.ev(inPip), "window: the first press on the island opened the window", 10000);
    check(await b.ev(noStrip), "window: still no note");
    check(await phase(b) === "rec", "window: the recording goes on");
    // closed by the person: the island is closed, not back on the page, and it does not float out again by itself
    await b.ev("(() => { const w = window.__pip; w.close(); w.dispatchEvent(new Event('pagehide')); })()");
    await until(() => b.ev("globalThis.__videoFeedback().island.isOpen() === false"), "window: closed by the person, the island is closed", 10000);
    check(await b.ev("!document.querySelector('.vfd-root')"), "window: the island is not on the page");
    const tries = await b.ev("window.__pipTries");
    await sleep(800);
    check(await b.ev("window.__pipTries") === tries && !(await b.ev(inPip)), "window: it does not open again by itself");
    check(await phase(b) === "rec", "window: the recording goes on after closing");
    await stopped(b, h, "window");
  });
  // a press elsewhere on the page does not open the window
  await run("?bg=light&surface=monitor", true, async (b, h) => {
    await record(b, 0);
    await until(() => b.ev("!!document.querySelector('.vfd-island')"), "elsewhere: the island is on the page", 10000);
    await sleep(800);
    await mouse(b, "mousePressed", 5, 5);
    await mouse(b, "mouseReleased", 5, 5);
    await sleep(500);
    check(!(await b.ev(inPip)), "elsewhere: a press outside the island and the plugin's buttons does nothing");
    await stopped(b, h, "elsewhere");
  });
}

const only = process.argv[2];
// 13. the fullscreen button copies the one of the native video bar: the same video, paused on the same frame, shot once with the
// native bar (no island yet) and once with ours (the island open, the native button off), on three widths in both themes; the
// button and its hover disc are compared pixel by pixel. VF_SHOT_DIR keeps both snapshots of every pair
async function nativeButton() {
  const dir = process.env.VF_SHOT_DIR;
  if (dir) fs.mkdirSync(dir, { recursive: true });
  const gesture = (b, expr) => b.page("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true, userGesture: true });
  for (const theme of ["light", "dark"]) {
    const h = newHub();
    await h.listen();
    const b = await launch();
    try {
      await load(b, h, `?bg=light&fs&theme=${theme}`);
      await view(b, 1500, 1500);
      const sizes = [[320, 180], [640, 360], [1280, 720]];
      const take = async (W, H, state, label) => {
        const r = await b.ev("(() => { const r = document.getElementById('fsvid').getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; })()");
        const [bx, by] = state === "hover" ? [r[0] + r[2] - 72, r[1] + r[3] - 48] : [r[0] + 10, r[1] + 10];
        await b.page("Input.dispatchMouseEvent", { type: "mouseMoved", x: r[0] + 3, y: r[1] + 3 });
        await b.page("Input.dispatchMouseEvent", { type: "mouseMoved", x: bx, y: by });
        await sleep(700);
        const img = await shot(b, { x: r[0], y: r[1], width: r[2], height: r[3], scale: 2 });
        if (dir) fs.writeFileSync(`${dir}/pair-${theme}-${W}-${state}-${label}.png`, img.png);
        return img;
      };
      const results = {};
      for (const phase of ["native", "ours"]) {
        if (phase === "ours") await island(b, 0.3);
        for (const [W, H] of sizes) {
          await b.ev(`(async () => { const v = document.getElementById('fsvid'); v.style.width = '${W}px'; v.style.height = '${H}px'; window.scrollTo(0, 0);
            v.pause(); if (v.readyState < 2) await new Promise((ok) => v.addEventListener('loadeddata', ok, { once: true }));
            v.currentTime = 0.5; await new Promise((ok) => v.addEventListener('seeked', ok, { once: true })); })()`);
          for (const state of ["idle", "hover"]) results[`${W}-${state}-${phase}`] = await take(W, H, state, phase);
        }
      }
      for (const [W, H] of sizes) for (const state of ["idle", "hover"]) {
        const a = results[`${W}-${state}-native`], c = results[`${W}-${state}-ours`];
        const cx = (W - 72) * 2, cy = (H - 48) * 2;
        let bad = 0, worst = 0, n = 0;
        for (let y = cy - 40; y < cy + 40; y++) for (let x = cx - 40; x < cx + 40; x++) {
          const d = Math.max(...a.px(x, y).map((v, i) => Math.abs(v - c.px(x, y)[i])));
          worst = Math.max(worst, d); n++;
          if (d > 24) bad++;
        }
        console.log(`    ${theme} ${W} ${state}: ${bad} of ${n} pixels differ (worst ${worst})`);
        check(bad <= n * 0.02, `${theme} ${W}px ${state}: our button looks like the native one (${bad} of ${n} pixels differ)`);
      }
      // where the native bar drops its fullscreen button ours is gone too, and it comes back as soon as the bar has it
      const hoverVideo = async (W, H) => {
        await b.ev(`(() => { const v = document.getElementById('fsvid'); v.style.width = '${W}px'; v.style.height = '${H}px'; })()`);
        const r = await b.ev("(() => { const r = document.getElementById('fsvid').getBoundingClientRect(); return [r.x, r.y]; })()");
        await b.page("Input.dispatchMouseEvent", { type: "mouseMoved", x: r[0] + 5, y: r[1] + 5 });
        await b.page("Input.dispatchMouseEvent", { type: "mouseMoved", x: r[0] + 20, y: r[1] + 20 });
      };
      await hoverVideo(180, 101);
      await sleep(500);
      check(await b.ev("!document.querySelector('.vfd-fs') || document.querySelector('.vfd-fs').hidden"), `${theme}: a 180px video has no button`);
      await hoverVideo(300, 50);
      await sleep(500);
      check(await b.ev("!document.querySelector('.vfd-fs') || document.querySelector('.vfd-fs').hidden"), `${theme}: a 50px high video has no button`);
      await hoverVideo(200, 113);
      await until(() => b.ev("!!document.querySelector('.vfd-fs') && !document.querySelector('.vfd-fs').hidden"), `${theme}: a 200px video has the button`, 5000);
    } finally { b.close(); h.close(); }
  }
}


// TEMP: a real Document PiP, measured
async function realPip() {
  const h = newHub();
  await h.listen();
  const b = await launch();
  try {
    await view(b, 1000, 700);
    await b.page("Page.navigate", { url: `http://127.0.0.1:${h.port}/${process.env.VF_PIP_QUERY || ""}` });
    await until(() => b.ev("window.__ready === true").catch(() => false), "the harness page");
    await b.ev("window.__vfPip = true");
    const has = await b.ev("typeof window.documentPictureInPicture + ':' + typeof window.documentPictureInPicture?.requestWindow");
    console.log("documentPictureInPicture:", has);
    await b.ev(`(() => { const d = window.documentPictureInPicture; if (!d) return 0; const r = d.requestWindow.bind(d);
      window.__asked = []; d.requestWindow = async (o) => { window.__asked.push(o); const w = await r(o); window.__pip = w; return w; }; return 0; })()`);
    await b.page("Runtime.evaluate", { expression: "window.__root.querySelector('.vf-btn').click()", userGesture: true });
    await until(async () => (await phase(b)) === "rec", "recording is running", 20000);
    await sleep(2500);
    const MEASURE = `(() => { const w = window.__pip; if (!w) return { pip: false, asked: window.__asked };
      const d = w.document, r = d.querySelector('.vfd-root'), cs = (e) => e ? w.getComputedStyle(e) : null;
      const rect = (s) => { const e = d.querySelector(s); if (!e) return null; const q = e.getBoundingClientRect(); return { x: Math.round(q.x), y: Math.round(q.y), w: Math.round(q.width), h: Math.round(q.height), vis: cs(e).visibility, disp: cs(e).display, hidden: e.hidden }; };
      return { pip: true, asked: window.__asked, inner: [w.innerWidth, w.innerHeight], outer: [w.outerWidth, w.outerHeight],
        htmlClass: d.documentElement.className, bodyClass: d.body.className, pageHtmlClass: document.documentElement.className,
        htmlBg: cs(d.documentElement).backgroundColor, bodyBg: cs(d.body).backgroundColor, scheme: cs(d.documentElement).colorScheme,
        sheets: d.styleSheets.length, pageSheets: document.styleSheets.length, pageAdopted: document.adoptedStyleSheets.length,
        rootIn: !!r, scale: r && r.style.getPropertyValue('--vfd-pip-scale'), rootTf: r && r.style.transform,
        island: rect('.vfd-island'), rec: rect('.vfd-rec'), trash: rect('.vfd-trash'), min: rect('.vfd-min'), time: rect('.vfd-time'),
        islandBg: cs(d.querySelector('.vfd-island'))?.backgroundColor }; })()`;
    const m = await b.ev(MEASURE);
    console.log(JSON.stringify(m, null, 1));
    // resizeTo from a gesture
    const t = await b.page("Target.getTargets");
    console.log("targets:", JSON.stringify(t.targetInfos.map((x) => [x.type, x.url, x.title])));
    const pt = t.targetInfos.find((x) => x.url === "about:blank" && x.type !== "browser" && x.attached === false) || t.targetInfos.find((x) => /picture/i.test(x.type));
    if (pt) {
      const { sessionId } = await b.send("Target.attachToTarget", { targetId: pt.targetId, flatten: true });
      const s = await b.send("Page.captureScreenshot", { format: "png" }, sessionId);
      const out = (process.env.VF_SHOTS || "/tmp") + "/" + (process.env.VF_PIP_NAME || "realpip") + ".png";
      fs.writeFileSync(out, Buffer.from(s.data, "base64"));
      console.log("shot:", out);
      const [rw, rh] = (process.env.VF_PIP_RESIZE || "315,260").split(",").map(Number);
      await b.send("Runtime.evaluate", { expression: `window.resizeTo(${rw}, ${rh}); 0`, userGesture: true }, sessionId).catch((e) => console.log("resizeTo err", e.message));
      await sleep(800);
      console.log("after resizeTo:", JSON.stringify(await b.ev(MEASURE), null, 1));
      const s2 = await b.send("Page.captureScreenshot", { format: "png" }, sessionId);
      fs.writeFileSync(out.replace(/\.png$/, "-small.png"), Buffer.from(s2.data, "base64"));
    }
  } finally { b.close(); h.close?.(); }
}

// 16b. the pen with the island in the floating window: the window holds only the panel (no picture of the screen), the tool picked
// there arms the page and the strokes are drawn on the page
async function penInPip() {
  const h = newHub();
  await h.listen();
  const b = await launch();
  try {
    if (!process.env.VF_HEADED) await view(b, 1000, 700);
    await b.page("Page.navigate", { url: `http://127.0.0.1:${h.port}/?bg=light` });
    await until(() => b.ev("window.__ready === true").catch(() => false), "the harness page");
    await b.page("Page.bringToFront");
    await b.ev("window.__vfPip = true");
    check(await b.ev("typeof window.documentPictureInPicture?.requestWindow") === "function", "this Chrome has the Document PiP window");
    await b.ev(`(() => { const d = window.documentPictureInPicture, r = d.requestWindow.bind(d); d.requestWindow = async (o) => { const w = await r(o); window.__pip = w; return w; }; return 0; })()`);
    await b.page("Runtime.evaluate", { expression: "window.__root.querySelector('.vf-btn').click()", userGesture: true });
    await until(async () => (await phase(b)) === "rec", "recording is running", 20000);
    await until(() => b.ev("!!window.__pip?.document.querySelector('.vfd-island')"), "the island is in the window", 10000);
    const pipEv = (js) => b.ev(`(() => { const w = window.__pip; return (${js}); })()`);
    check(await pipEv("w.document.querySelectorAll('canvas, video').length") === 0, "the window has no preview of the screen, only the panel");
    if (!process.env.VF_HEADED) await until(async () => (await pipEv("w.innerHeight")) < 200, "the window is panel-sized, not a picture-sized one", 6000).catch(async (e) => { throw new Error(`${e.message} (${await pipEv("w.innerWidth + 'x' + w.innerHeight")})`); });
    if (process.env.VF_HEADED) {   // a real window: the first press in it sets it to the panel's size (a window opened by a script gets a size of its own)
      const pt = (await b.page("Target.getTargets")).targetInfos.find((x) => x.url === "about:blank" && x.type !== "browser" && x.attached === false);
      const { sessionId } = await b.send("Target.attachToTarget", { targetId: pt.targetId, flatten: true });
      for (const type of ["mousePressed", "mouseReleased"]) await b.send("Input.dispatchMouseEvent", { type, x: 3, y: 3, button: "left", buttons: type === "mousePressed" ? 1 : 0, clickCount: 1 }, sessionId);
      await sleep(1000);
    }
    await pipEv("w.document.querySelector('.vfd-btn[data-tool=pencil]').click()");
    check(await pipEv("w.document.querySelector('.vfd-btn[data-tool=pencil]').getAttribute('aria-pressed')") === "true", "the pencil is taken in the window");
    check(await b.ev("document.querySelector('.vf-draw').classList.contains('vf-on')"), "the page takes the pen");
    // the stroke on the page, by input events of the page
    const mouse = (type, x, y) => b.page("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1 });
    await mouse("mouseMoved", 200, 200); await mouse("mousePressed", 200, 200);
    for (let i = 1; i <= 8; i++) await mouse("mouseMoved", 200 + 40 * i, 200 + 15 * i);
    await mouse("mouseReleased", 520, 320);
    check(await b.ev("globalThis.__videoFeedback().island.strokes()") === 1, "a stroke is drawn on the page");
    check((await rec(b)).drew === true, "the recording knows it was drawn on");
    if (process.env.VF_SHOTS) {
      const png = await b.page("Page.captureScreenshot", { format: "png" });
      fs.mkdirSync(process.env.VF_SHOTS, { recursive: true });
      fs.writeFileSync(path.join(process.env.VF_SHOTS, "pen-in-pip-page.png"), Buffer.from(png.data, "base64"));
      if (process.platform === "win32" && process.env.VF_HEADED) {   // the whole desktop: the page with the stroke and the window over it
        const f = path.join(process.env.VF_SHOTS, "pen-in-pip-desktop.png").split(path.sep).join("/");
        execFileSync("powershell", ["-NoProfile", "-Command", `Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $s=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $b=New-Object System.Drawing.Bitmap $s.Width,$s.Height; $g=[System.Drawing.Graphics]::FromImage($b); $g.CopyFromScreen($s.Location,[System.Drawing.Point]::Empty,$s.Size); $b.Save('${f}')`]);
      }
    }
    await sleep(5000);
    await pipEv("w.document.querySelector('.vfd-rec').click()");
    await until(() => h.sends.length, "stop in the window: the message in the chat", 20000);
  } finally { b.close(); h.close(); }
}

// 17. fold / unfold: a strip with the grip, the stop button, unfold and close (and the tool in hand); the pen keeps working while
// folded; the state is kept by a new island (a redraw, the next recording); in the window the window follows the strip and comes
// back to its size
async function collapse() {
  const h = newHub();
  await h.listen();
  const b = await launch();
  try {
    await load(b, h, "?bg=light");
    await view(b);
    await island(b);
    const shown = (q) => b.ev(`(() => { const e = document.querySelector('${q}'); return !!e && getComputedStyle(e).display !== 'none' && !e.hidden; })()`);
    const width = () => b.ev("document.querySelector('.vfd-island').getBoundingClientRect().width");
    check(await shown(".vfd-collapse") && await shown(".vfd-btn[data-act=close]"), "the island has fold and close buttons");
    const full = await width();
    const strip = () => b.ev("(() => { const r = document.querySelector('.vfd-island').getBoundingClientRect(); return { x: Math.max(0, r.x - 20), y: Math.max(0, r.y - 14), width: r.width + 40, height: r.height + 28 }; })()");
    await shotOf(b, "island-unfolded", await strip());
    await tool(b, "pencil");
    await b.ev("document.querySelector('.vfd-collapse').click()");
    check(await b.ev("document.querySelector('.vfd-root').classList.contains('is-collapsed')"), "folded");
    await shotOf(b, "island-folded", await strip());
    check(!(await shown('.vfd-btn[data-tool="rect"]')) && !(await shown(".vfd-color")) && !(await shown(".vfd-trash")), "folded: the other tools, the colour and the bin are gone");
    check(await shown(".vfd-rec") && await shown(".vfd-grip") && await shown(".vfd-collapse") && await shown(".vfd-btn[data-act=close]") && await shown('.vfd-btn[data-tool="pencil"]'), "folded: grip, stop, unfold, close and the tool in hand stay");
    check(await width() < full * 0.7, `folded: the island is narrower (${full} -> ${await width()})`);
    check(await b.ev("document.querySelector('.vfd-collapse').getAttribute('aria-label')") === "Unfold", "the fold button says Unfold");
    await drag(b, [200, 200], [400, 240]);
    check(await b.ev("globalThis.__videoFeedback().island.strokes()") === 1, "the pen draws while the island is folded");
    check(await b.ev("localStorage.getItem('hub-video-feedback:island-collapsed')") === "1", "the state is remembered");
    // a new island (the next recording, a redraw) comes up folded
    await b.ev("document.querySelector('.vfd-rec').click()");
    await until(() => h.sends.length, "the recording is sent", 60000);
    await load(b, h, "?bg=light");
    await view(b);
    await island(b);
    check(await b.ev("document.querySelector('.vfd-root').classList.contains('is-collapsed')"), "a new island comes up folded");
    await b.ev("document.querySelector('.vfd-collapse').click()");
    check(await shown('.vfd-btn[data-tool="rect"]') && await shown(".vfd-color"), "unfolded: all the tools are back");
    check(Math.abs((await width()) - full) < 2, `unfolded: the island has its size again (${full} -> ${await width()})`);
    check(await phase(b) === "rec", "the recording goes on");
    await b.ev("document.querySelector('.vfd-btn[data-act=close]').click()");
    check(await b.ev("!document.querySelector('.vfd-island')"), "close takes the island off the page");
  } finally { b.close(); h.close(); }
}

// 17b. in the window: folding shrinks the window to the strip, unfolding gives back its size; a window the browser opened with no size
// (Dia under some set-ups: nothing in it can be pressed) sends the island back to the page, where the pen works
async function collapsePip() {
  const h = newHub();
  await h.listen();
  const b = await launch();
  try {
    await load(b, h, "?bg=light");
    await view(b);
    await b.ev(fakePip(false));
    await record(b, 0);
    await until(() => b.ev(inPip), "the island opened in its own window", 10000);
    const doc = "window.__pip.document";
    await sleep(600);
    const full = await b.ev("window.__pipGeo().w");
    await b.ev(`${doc}.querySelector('.vfd-collapse').click()`);
    await sleep(500);
    const small = await b.ev("window.__pipGeo().w");
    check(small < full * 0.7, `the window follows the strip (${full} -> ${small})`);
    check(await b.ev(`getComputedStyle(${doc}.querySelector('.vfd-min')).display`) === "none", "folded: back-to-page is not shown");
    await b.ev(`${doc}.querySelector('.vfd-collapse').click()`);
    await sleep(500);
    check(await b.ev("window.__pipGeo().w") === full, "unfolded: the window has its size again");
    await b.ev(`${doc}.querySelector('.vfd-rec').click()`);
    await until(() => h.sends.length, "the recording is sent", 60000);
  } finally { b.close(); h.close(); }
  const h2 = newHub();
  await h2.listen();
  const b2 = await launch();
  try {
    await load(b2, h2, "?bg=light");
    await view(b2);
    await b2.ev(fakePip(false));
    await b2.ev("window.__pipFixed = { w: 0, h: 0 }");
    await record(b2, 0);
    await until(() => b2.ev("!!document.querySelector('.vfd-root') && !window.__pip?.document?.querySelector?.('.vfd-root')"), "the island came back to the page from the empty window", 10000);
    check(await b2.ev("globalThis.__videoFeedback().island.isFloating()") === false, "the empty window is let go");
    await tool(b2, "pencil");
    await drag(b2, [200, 200], [400, 240]);
    check(await b2.ev("globalThis.__videoFeedback().island.strokes()") === 1, "the pen draws on the page");
    await sleep(500);
    check(await b2.ev("window.__pipTries") === 1, "it does not float again by itself");
  } finally { b2.close(); h2.close(); }
}

// 17c. a window the person sized stays as it is (a press in it does not set it back to the panel's size); the pen on a hub tab that is not
// on screen is dimmed with a tip, and comes back with the tab
async function pipUser() {
  const h = newHub();
  await h.listen();
  const b = await launch();
  try {
    await load(b, h, "?bg=light");
    await view(b);
    await b.ev(fakePip(false));
    await record(b, 0);
    await until(() => b.ev(inPip), "the island opened in its own window", 10000);
    await sleep(3200);   // the browser has settled the new window
    const doc = "window.__pip.document";
    const g0 = await b.ev("window.__pipGeo()");
    const snap = async (name) => {   // the fake window sits off the screen: bring it on, cut it out of the page
      if (!process.env.VF_SHOT_DIR) return;
      await b.ev("window.__pipVisible = true; window.__pipPlace(40, 160); 0");
      const g = await b.ev("window.__pipGeo()");
      await shotOf(b, name, { x: g.x, y: g.y, width: g.w, height: g.h - 32, scale: 1 });
      await b.ev("window.__pipVisible = false; document.getElementById('fakepip').style.left = '-5000px'; 0");
    };
    await snap("pip-window");
    await b.ev(`window.__pipUserSize(${g0.w + 120}, ${g0.h - 32 + 60})`);
    await sleep(300);
    await b.ev(`${doc}.querySelector('.vfd-island').dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))`);
    await sleep(500);
    const g1 = await b.ev("window.__pipGeo()");
    check(g1.w === g0.w + 120 && g1.h === g0.h + 60, `a press does not set the window the person sized back (${g0.w}x${g0.h} -> ${g1.w}x${g1.h})`);
    await b.ev(`${doc}.querySelector('.vfd-btn[data-tool=pencil]').click()`);
    check(await b.ev(`!${doc}.querySelector('.vfd-root').classList.contains('vfd-paused')`), "the hub tab is on screen: the pen is not dimmed");
    await b.ev(`Object.defineProperty(document, "hidden", { configurable: true, get: () => true }); document.dispatchEvent(new Event("visibilitychange"))`);
    check(await b.ev(`${doc}.querySelector('.vfd-root').classList.contains('vfd-paused') && !!${doc}.querySelector('.vfd-btn[data-tool=pencil]').title`), "the tab is off screen: the pen is dimmed with a tip");
    await snap("pip-window-paused");
    await b.ev(`Object.defineProperty(document, "hidden", { configurable: true, get: () => false }); document.dispatchEvent(new Event("visibilitychange"))`);
    check(await b.ev(`!${doc}.querySelector('.vfd-root').classList.contains('vfd-paused') && !${doc}.querySelector('.vfd-btn[data-tool=pencil]').title`), "back on the tab: the pen is as before");
    await b.ev(`${doc}.querySelector('.vfd-rec').click()`);
    await until(() => h.sends.length, "the recording is sent", 60000);
  } finally { b.close(); h.close(); }
}

async function noPip() {
  // 0.9.19: the floating window is off on every platform (the pen cannot draw over other windows); a browser that has it changes nothing
  const h = newHub();
  await h.listen();
  const b = await launch();
  try {
    await load(b, h, "?bg=light&plat=win");
    await view(b);
    await b.ev(fakePip(false, false));
    await record(b, 0);
    await until(() => b.ev("!!document.querySelector('.vfd-root')"), "the island opened on the page", 10000);
    await sleep(1500);
    check(await b.ev("window.__pipTries") === 0, "the floating window was not requested");
    check(await b.ev("!window.__pip"), "no floating window");
    check(await b.ev("document.querySelector('.vfd-root [data-act=pip]')?.hidden === true"), "no float-out button");
  } finally { b.close(); h.close(); }
}

const cases = { noPip, macNoPip, noLimit, pipUser, collapse, collapsePip, realPip, penInPip, nativeButton, trashBtn, normal, sharedCore, reloadAfterAccept, fieldRow, stopAnywhere, restartMidSend, reloadMidRecording, russian, slowVoice, voiceRetry, voiceSilence, voiceDead, voiceBack, voiceOffline, voiceReload, voiceAudioKept, voiceNow, voiceNowSlow, drawTools, ink, inkPick, shots, stopWhileCropping, closePen, place, theme, cleanTheme, tagMg, noGallery, confine, fullscreen, away, narrowPip, diaPip, pipFixed, pipOnScreen, galleryClose, smooth };
let failed = 0;
for (const [name, fn] of Object.entries(cases)) {
  if (only && only !== name) continue;
  if (!only && (name === "smooth" || name === "shots")) continue;   // a measurement, run on request
  console.log(`- ${name}`);
  try { await fn(); } catch (e) { failed++; console.log(`FAIL ${name}: ${e.message}`); }
}
process.exit(failed ? 1 : 0);
