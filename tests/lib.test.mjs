// Video feedback logic without a browser: phrases by pauses, frames, the message text. Run: node --test tests/*.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { COLORS, DRAW, FRAMES, INK_KEY, VOICE, bundles, clock, count, fadeAlpha, fmtDuration, frameName, hex2rgb, hsv2rgb, inkColor, matchItem, rgb2hex, rgb2hsv,
  isMac, MSG_MAX, VOICE_LIMIT, VOICE_WAITS, mediaUrl, message, phrases, pick, retryVoice, sentBanner, sentSummary, stamp, voiceAnswer, voiceStreak, zip } from "../lib.js";
import * as lib from "../lib.js";
import { STR, tr } from "../strings.js";

// loudness over time: speech where [from, to)
const run = (speech, until, step = 250) => {
  const p = phrases(VOICE);
  p.begin(0);
  const out = [];
  for (let t = 0; t <= until; t += step) {
    const loud = speech.some(([a, b]) => t >= a && t < b);
    out.push({ t, ...p.step(t, loud ? 0.2 : 0.003) });
  }
  return { p, out };
};

test("a phrase ends with a pause, a piece of the recording is cut only in silence", () => {
  const { out } = run([[1000, 3000], [5000, 6000]], 8000);
  const cuts = out.filter((s) => s.cut).map((s) => s.cut);
  assert.deepEqual(cuts.map((c) => [c.speech, c.to]), [[1000, 3750], [5000, 6750]]);
  assert.equal(cuts[1].from, 3750);                     // the next piece starts where the last ended - no gap
  assert.deepEqual(out.filter((s) => s.frame).map((s) => s.t), [1500, 5500]);   // the frame comes `onset` after the phrase begins
});

test("a short pause inside a phrase does not cut it; a long phrase is cut", () => {
  assert.equal(run([[1000, 2000], [2500, 4000]], 6000).out.filter((s) => s.cut).length, 1);
  // speech with no pauses longer than maxPhrase: words with short dips in loudness
  const words = Array.from({ length: 60 }, (_, i) => [i * 1000, i * 1000 + 750]);
  const long = run(words, 61e3).out.filter((s) => s.cut);
  assert.equal(long[0].cut.to - long[0].cut.speech, VOICE.maxPhrase);
});

test("silence with no speech: the piece starts over, there is no phrase", () => {
  const { out } = run([], 45e3);
  assert.deepEqual(out.filter((s) => s.restart).map((s) => [s.t, !!s.cut]), [[20e3, false], [40e3, false]]);
});

test("a half-said phrase at stop is a phrase too", () => {
  const { p } = run([[1000, 9000]], 2000);
  assert.deepEqual(p.finish(2100), { from: 0, speech: 1000, to: 2100 });
  assert.equal(run([], 2000).p.finish(2100), null);
});

test("noisy background: speech is only what is clearly louder than it", () => {
  const p = phrases(VOICE);
  p.begin(0);
  for (let t = 0; t < 5000; t += 250) p.step(t, 0.03);   // a fan
  assert.equal(p.speaking(), false);
  p.step(5000, 0.2);
  assert.equal(p.speaking(), true);
});

test("a frame every half second unconditionally: identical screens are not skipped", () => {
  assert.equal(FRAMES.every, 500);
  assert.equal(1000 / FRAMES.every, 2);   // 250 ms clock: a frame on every second tick
  assert.equal(240e3 / FRAMES.every, 480);   // 4 minutes is 480 frames, not 62
});

test("at most max frames: phrase starts first, long ones matter more; ordered by time", () => {
  const frames = [
    { t: 100, kind: "tick", phrase: 0 }, { t: 200, kind: "onset", phrase: 0 },
    { t: 300, kind: "onset", phrase: 1 }, { t: 400, kind: "onset", phrase: 2 }, { t: 500, kind: "tick", phrase: 2 },
  ];
  assert.deepEqual(pick(frames, [1000, 9000, 500], 3).map((f) => f.t), [200, 300, 400]);
  assert.deepEqual(pick(frames, [1000, 9000, 500], 2).map((f) => f.t), [200, 300]);
  assert.equal(pick(frames, [], 12).length, 5);
  // without phrases (or after the phrase starts) the rest are spread over the recording, not the first ones in a row
  const ticks = Array.from({ length: 100 }, (_, i) => ({ t: i * 1000, kind: "tick", phrase: 0 }));
  assert.deepEqual(pick(ticks, [], 4).map((f) => f.t), [0, 33000, 66000, 99000]);
});

test("message: phrases by time, each with its frames as [Image #N] marks", () => {
  const frames = [{ t: 1400, phrase: 0 }, { t: 5500, phrase: 1 }, { t: 6000, phrase: 1 }];
  const text = message({ length: 102e3, voice: true, frames,
    phrases: [{ speech: 1000, text: "the button jumps" }, { speech: 5000, text: "" }] });
  const lines = text.split("\n");
  assert.match(lines[0], /^Video feedback, 1:42\./);
  assert.match(lines[0], /Turn this into my feedback/);
  assert.match(lines[0], /The video was not saved/);
  assert.deepEqual(lines.slice(2), ["0:01 \u201cthe button jumps\u201d [Image #1]", "0:05 (unintelligible) [Image #2] [Image #3]"]);
});

test("no voice in the hub and no speech: the message says so", () => {
  assert.match(message({ length: 5000, voice: false, frames: [{ t: 0 }], phrases: [] }), /Voice transcription is not set up in the hub, there are only frames/);
  assert.match(message({ length: 5000, voice: true, frames: [{ t: 0 }], phrases: [] }), /There is no voice in the recording, only frames/);
  assert.match(message({ length: 5000, voice: true, frames: [{ t: 0 }], phrases: [] }), /0:00 \[Image #1\]/);
  assert.match(message({ length: 5000, voice: false, frames: [], phrases: [{ speech: 0, text: "" }] }), /0:00 \(no transcript\)/);
  assert.match(message({ length: 5000, voice: false, frames: [], phrases: [{ speech: 0, text: "ok" }] }), /the phrases have no text/);
  assert.equal(clock(61400), "1:01");
});

test("audio without transcription: the path and how to transcribe it, the file goes before transcription", () => {
  const audio = "C:/state/attachments/ab/voice-14-50.webm";
  const text = message({ length: 5000, voice: false, frames: [], phrases: [{ speech: 0, text: "" }], audio });
  assert.match(text, /audio of the recording is saved: `C:\/state\/attachments\/ab\/voice-14-50\.webm`/);
  assert.match(text, /hub voice transcribe --remove "C:\/state\/attachments\/ab\/voice-14-50\.webm"/);
  assert.doesNotMatch(text, /days/);
  assert.doesNotMatch(message({ length: 5000, voice: true, frames: [], phrases: [{ speech: 0, text: "ok" }] }), /audio of the recording/);
});

test("a recording cut off (the page was reloaded in the middle): it says so, the audio is always there", () => {
  const audio = "C:/state/attachments/ab/voice-14-50.webm";
  const text = message({ length: 5000, voice: true, frames: [], phrases: [{ speech: 0, text: "ok" }], audio, cut: true });
  assert.match(text, /The recording was interrupted/);
  assert.match(text, /The audio of the recording is saved: `C:\/state/);
  assert.doesNotMatch(message({ length: 5000, voice: true, frames: [], phrases: [{ speech: 0, text: "ok" }] }), /interrupted/);
});

test("no recording ceiling: nothing stops a long recording by itself (the owner's word)", async () => {
  const lib = await import("../lib.js");
  assert.equal("MAX_MS" in lib, false);
  assert.equal("WARN_MS" in lib, false);
  for (const lang of Object.keys(STR)) assert.equal(Object.keys(STR[lang]).some((k) => k.startsWith("limit_")), false, lang);
});

test("a long recording: the message fits the hub's text limit, every phrase is in the file next to it", () => {
  const list = Array.from({ length: 900 }, (_, i) => ({ speech: i * 4000, text: `phrase number ${i} about the screen and what is wrong with it` }));
  const frames = list.slice(0, 12).map((p, i) => ({ t: p.speech + 400, kind: "onset", phrase: i }));
  const base = { length: 3600e3, voice: true, frames, phrases: list, video: ["C:/a/v1.webm", "C:/a/v2.webm"] };
  assert.ok(message(base).length > MSG_MAX);                         // whole, an hour of talk is over the hub's 20000
  const text = message({ ...base, full: "C:/a/feedback-full.md" });
  assert.ok(text.length <= MSG_MAX, String(text.length));
  assert.match(text, /^Video feedback, 60:00/);
  assert.match(text, /0:00 “phrase number 0 /);                      // the beginning stays in the message
  assert.doesNotMatch(text, /phrase number 899 /);                    // the end is only in the file
  assert.match(text, /`C:\/a\/feedback-full\.md`/);                   // ...and the file is named
  assert.match(text, /C:\/a\/v2\.webm/);                              // the tail (video, archives) is never cut
  assert.equal(message({ ...base, phrases: list.slice(0, 3), full: "C:/a/x.md" }).includes("x.md"), false);   // short: no file line
});

test("long audio goes in parts: the message names them in order and how to join them", () => {
  const audio = ["C:/a/voice-1of2.webm", "C:/a/voice-2of2.webm"];
  const text = message({ length: 5000, voice: false, frames: [], phrases: [{ speech: 0, text: "" }], audio });
  assert.match(text, /`C:\/a\/voice-1of2\.webm`, `C:\/a\/voice-2of2\.webm`/);
  assert.match(text, /byte for byte/);
  assert.match(text, /hub voice transcribe --remove/);
});

test("a cut-off recording with video: the video paths, parts in order", () => {
  const one = message({ length: 5000, voice: true, frames: [], phrases: [], cut: true, video: ["C:/a/screen-video.webm"] });
  assert.match(one, /The screen video is saved: `C:\/a\/screen-video\.webm`/);
  assert.match(one, /The screen video path is at the bottom/);
  assert.doesNotMatch(one, /The video was not saved/);
  const two = message({ length: 5000, voice: true, frames: [], phrases: [], cut: true, video: ["C:/a/v-1of2.webm", "C:/a/v-2of2.webm"] });
  assert.match(two, /in parts .*`C:\/a\/v-1of2\.webm`, `C:\/a\/v-2of2\.webm`/);
  assert.doesNotMatch(message({ length: 5000, voice: true, frames: [], phrases: [] }), /The screen video is saved/);
  assert.match(one, /When done, delete the file/);
  assert.match(two, /When done, delete all the parts/);
});

test("many frames: the chat gets the best max, all go in an archive; the path, timecodes and what to delete after the review", () => {
  const frames = [{ t: 1400, phrase: 0 }];
  const text = message({ length: 270e3, voice: true, frames, phrases: [{ speech: 1000, text: "here" }],
    archive: { paths: ["C:/a/frames-1of2.zip", "C:/a/frames-2of2.zip"], count: 230 } });
  assert.match(text, /All 230 frames of the recording/);
  assert.match(text, /archives `C:\/a\/frames-1of2\.zip`, `C:\/a\/frames-2of2\.zip`/);
  assert.match(text, /python -m zipfile -e/);
  assert.match(text, /delete the archive/);
  assert.doesNotMatch(message({ length: 5000, voice: true, frames, phrases: [] }), /archive/);
  const one = message({ length: 5000, voice: true, frames, phrases: [], archive: { paths: ["C:/a/frames.zip"], count: 1 } });
  assert.match(one, /All 1 frame of the recording .* archive `C:\/a\/frames\.zip`/);
});

test("a value with {placeholders} (a phrase, a path) is inserted as is, never substituted again", () => {
  const text = message({ length: 5000, voice: true, frames: [], phrases: [{ speech: 0, text: "use {path} and $& here" }], audio: "C:/a/{len}.webm", cut: true });
  assert.match(text, /\u201cuse \{path\} and \$& here\u201d/);
  assert.match(text, /saved: `C:\/a\/\{len\}\.webm`/);
});

test("frame name in the archive is a timecode, collisions get a number", () => {
  const seen = new Set();
  assert.deepEqual([65e3, 65400, 65450, 3725e3].map((t) => frameName(t, seen)), ["0-01-05.0.jpg", "0-01-05.4.jpg", "0-01-05.4-2.jpg", "1-02-05.0.jpg"]);
  // a frame every 500 ms: the names differ and go in time order
  const all = new Set(), sorted = Array.from({ length: 480 }, (_, i) => frameName(i * 500, all));
  assert.equal(all.size, 480);
  assert.deepEqual(sorted.slice().sort(), sorted);
  assert.equal(sorted[1], "0-00-00.5.jpg");
});

test("archives by size: each at most the limit, the order is kept", () => {
  const items = [5, 5, 5, 9, 1].map((size, i) => ({ i, size }));
  assert.deepEqual(bundles(items, 10).map((g) => g.map((x) => x.i)), [[0, 1], [2], [3, 4]]);
  assert.deepEqual(bundles([], 10), []);
  assert.deepEqual(bundles([{ i: 0, size: 50 }], 10).map((g) => g.length), [1]);   // over the limit: alone in its own
});

test("zip without compression: headers and CRC32", () => {
  const z = zip([{ name: "a.txt", data: new TextEncoder().encode("hello") }]);
  const v = new DataView(z.buffer);
  assert.equal(v.getUint32(0, true), 0x04034b50);
  assert.equal(v.getUint32(14, true), 0x3610a686);   // crc32("hello")
  assert.equal(v.getUint32(z.length - 22, true), 0x06054b50);
});

test("send summary: word forms, a zero is not written", () => {
  assert.equal(sentSummary(5, 3), "Sent: 5 phrases, 3 frames");
  assert.equal(sentSummary(1, 21), "Sent: 1 phrase, 21 frames");
  assert.equal(sentSummary(0, 1), "Sent: 1 frame");
  assert.equal(sentSummary(0, 4, "ru"), "Отправлено: 4 кадра");
  assert.deepEqual([11, 12, 14, 22, 25, 111].map((n) => count(n, ["кадр", "кадра", "кадров"])),
    ["11 кадров", "12 кадров", "14 кадров", "22 кадра", "25 кадров", "111 кадров"]);
  assert.deepEqual([0, 1, 2, 21].map((n) => count(n, ["frame", "frames"])), ["0 frames", "1 frame", "2 frames", "21 frames"]);
});

// ───── language: en by default, ru when the hub language is Russian ─────
test("both languages have the same keys, and the word forms lists have the right length", () => {
  assert.deepEqual(Object.keys(STR.en).sort(), Object.keys(STR.ru).sort());
  assert.equal(STR.en.frame_forms.length, 2);
  assert.equal(STR.ru.frame_forms.length, 3);
  for (const k of Object.keys(STR.en)) {   // the same {placeholders} in both
    const names = (s) => [...String(s).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    assert.deepEqual(names(STR.ru[k]), names(STR.en[k]), k);
  }
});

test("any language but ru falls back to en", () => {
  for (const lang of ["en", "de", "uk", "xx", "", undefined, null, "toString", "__proto__"]) {
    assert.equal(tr(lang, "say_rec"), "Stop and send", String(lang));
    assert.match(message({ length: 5000, voice: true, frames: [], phrases: [], lang }), /^Video feedback, 0:05\./, String(lang));
  }
  assert.equal(tr("ru", "say_rec"), "Остановить и отправить");
  assert.equal(tr("ru", "say_count", { n: 2 }), "Запись через 2");
});

test("the message to the session in Russian: the same format, the Russian text as before", () => {
  const frames = [{ t: 1400, phrase: 0 }, { t: 5500, phrase: 1 }];
  const text = message({ length: 102e3, voice: true, frames, lang: "ru",
    phrases: [{ speech: 1000, text: "кнопка прыгает" }, { speech: 5000, text: "" }] });
  const lines = text.split("\n");
  assert.match(lines[0], /^Видео-фидбэк, 1:42\. Видео не сохранилось, ниже мои слова по фразам и кадры экрана в эти моменты\./);
  assert.match(lines[0], /Собери из этого мой фидбэк по пунктам/);
  assert.deepEqual(lines.slice(2), ["0:01 «кнопка прыгает» [Image #1]", "0:05 (неразборчиво) [Image #2]"]);
  const full = message({ length: 5000, voice: false, frames: [], lang: "ru", cut: true, audio: "/a/v.webm", video: ["/a/s.webm"],
    phrases: [], archive: { paths: ["/a/f.zip"], count: 21 } });
  assert.match(full, /Видео экрана — путь внизу/);
  assert.match(full, /Расшифровка голоса в хабе не настроена, есть только кадры/);
  assert.match(full, /Все 21 кадр записи .* — архив `\/a\/f\.zip`\. Распакуй/);
  assert.match(full, /Запись оборвалась/);
  assert.match(full, /Звук записи сохранён: `\/a\/v\.webm`\. Расшифруй его — `hub voice transcribe --remove "\/a\/v\.webm"`/);
  assert.match(full, /Видео экрана сохранено: `\/a\/s\.webm`\. Разобрал — удали файл/);
  // protocol parts do not depend on the language
  for (const lang of ["en", "ru"]) {
    const m = message({ length: 5000, voice: true, frames: [{ t: 0, phrase: 0 }], lang, phrases: [{ speech: 0, text: "x" }], audio: "/a/v.webm" });
    assert.match(m, /\[Image #1\]/);
    assert.match(m, /hub voice transcribe --remove "\/a\/v\.webm"/);
  }
});

// ───── pen island: fading, Motion Gallery tags ─────
test("a finished stroke stays visible, then fades; hold 0 keeps it", () => {
  assert.equal(fadeAlpha(0), 1);
  assert.equal(fadeAlpha(DRAW.hold), 1);
  assert.equal(fadeAlpha(DRAW.hold + DRAW.fade / 2), 0.5);
  assert.equal(fadeAlpha(DRAW.hold + DRAW.fade), 0);
  assert.equal(fadeAlpha(1e9), 0);
  assert.equal(fadeAlpha(1e9, 0), 1);
});

test("the ink colour: a hex colour is taken, anything else is refused", () => {
  assert.equal(inkColor("#2A9D8F"), "#2a9d8f");
  assert.equal(inkColor(" #f0a "), "#ff00aa");
  for (const bad of [null, undefined, "", "red", "#12", "#12345", "#1234567", "#ggg", "#fff; x", 255, {}]) assert.equal(inkColor(bad), null, String(bad));
  assert.equal(inkColor(DRAW.ink), DRAW.ink);
  assert.match(INK_KEY, /^hub-video-feedback:/);
});

test("Motion Gallery: poster address, duration, search", () => {
  assert.equal(mediaUrl("http://localhost:8799", "/media/a.png"), "http://localhost:8799/media/a.png");
  assert.equal(mediaUrl("http://localhost:8799", "https://cdn.x/a.png"), "https://cdn.x/a.png");
  for (const bad of ["javascript:alert(1)", "data:image/png;base64,AA", "//evil.example/a.png", " javascript:1"]) assert.equal(mediaUrl("http://x", bad), "", bad);
  assert.equal(mediaUrl("http://x", ""), "");
  assert.equal(fmtDuration(65), "1:05");
  assert.equal(fmtDuration(4.4), "0:04");
  assert.equal(fmtDuration(0), "");
  assert.equal(fmtDuration(undefined), "");
  const item = { slug: "bounce-in", title: "Bouncy Arrow", tags: ["Ease", "ui"] };
  assert.ok(matchItem(item, ""));
  assert.ok(matchItem(item, "arrow"));
  assert.ok(matchItem(item, "BOUNCE ease"));
  assert.ok(!matchItem(item, "arrow rocket"));
  assert.ok(matchItem({ slug: "x" }, "x"));
  assert.equal(stamp(84000), "01:24");
  assert.equal(stamp(-5), "00:00");
});

test("pick: the animation tags always get a picture, even when the frames are over", () => {
  const frames = [
    ...Array.from({ length: 6 }, (_, i) => ({ t: i * 1000, kind: "onset", phrase: i })),
    { t: 2500, kind: "tag", tag: 0 }, { t: 9000, kind: "tag", tag: 1 },
    ...Array.from({ length: 5 }, (_, i) => ({ t: 500 + i * 3000, kind: "tick" })),
  ];
  const got = pick(frames, [1, 1, 1, 1, 1, 1], 4);
  assert.equal(got.length, 4);
  assert.equal(got.filter((f) => f.kind === "tag").length, 2);
  assert.deepEqual(got.map((f) => f.t), [...got.map((f) => f.t)].sort((a, b) => a - b));
  const many = Array.from({ length: 15 }, (_, i) => ({ t: i, kind: "tag", tag: i }));
  assert.equal(pick(many, [], 12).length, 12);               // not more than the limit
});

test("message: animation tags and drawing are told to the session, an undone tag is not", () => {
  const frames = [{ t: 2500, kind: "tag", tag: 1 }, { t: 1400, phrase: 0 }];
  const tags = [{ slug: "old", title: "Old", t: 1000, gone: true }, { slug: "pop-in", title: "Pop in", t: 2500 }, { slug: "bare", t: 70e3 }];
  const text = message({ length: 80e3, voice: true, frames, tags, drew: true, lang: "en", phrases: [{ speech: 1000, text: "put it here" }] });
  const lines = text.split("\n");
  assert.ok(lines.includes("0:03 \u00b7 Motion Gallery: Pop in (pop-in) [Image #1]"), text);
  assert.ok(lines.includes("1:10 \u00b7 Motion Gallery: bare (bare)"), text);
  assert.ok(!text.includes("old"), "the undone tag is gone");
  assert.ok(lines.includes("0:01 \u201cput it here\u201d [Image #2]"), "the tag picture is not in a phrase line");
  assert.match(text, /Animation tags: /);
  assert.match(text, /I drew on the screen while recording/);
  const ru = message({ length: 80e3, voice: true, frames: [], tags: [{ slug: "pop-in", title: "Pop in", t: 2500 }], drew: true, lang: "ru", phrases: [] });
  assert.match(ru, /Теги анимаций:/);
  assert.match(ru, /Во время записи я рисовал на экране/);
  const plain = message({ length: 5000, voice: true, frames: [], phrases: [], lang: "en" });
  assert.ok(!/Animation tags|I drew on the screen/.test(plain), "no tags and no drawing: nothing extra");
  const onlyGone = message({ length: 5000, voice: true, frames: [], tags: [{ slug: "a", t: 1, gone: true }], phrases: [], lang: "en" });
  assert.ok(!onlyGone.includes("Animation tags"), "only undone tags: no note");
});

test("the colour picker: ready colours, hex and hsv both ways, the edge of the opposite lightness", () => {
  assert.equal(COLORS.length, 8);
  assert.equal(COLORS[0][1].toUpperCase(), DRAW.ink.toUpperCase(), "the first ready colour is the default ink");
  for (const [, hex] of COLORS) {
    assert.equal(inkColor(hex), hex.toLowerCase());
    assert.equal(rgb2hex(...hsv2rgb(...rgb2hsv(hex2rgb(hex)))), hex.toUpperCase(), `${hex} survives hex -> hsv -> hex`);
  }
  assert.deepEqual(rgb2hsv([1, 0, 0]), [0, 1, 1]);
  assert.deepEqual(rgb2hsv([0, 0, 0]), [0, 0, 0]);
});

test("isMac: by platform, not by browser", () => {
  assert.equal(isMac({ platform: "MacIntel" }), true);
  assert.equal(isMac({ userAgentData: { platform: "macOS" }, platform: "x" }), true);
  assert.equal(isMac({ platform: "Win32" }), false);
  assert.equal(isMac({ userAgentData: { platform: "Windows" } }), false);
  assert.equal(isMac({}), false);
  assert.equal(isMac(null), false);
});

test("the bin keeps a recording a day: after a reload it is neither sent nor erased before that", async () => {
  const { TRASH_MS, KEEP_MS, triage } = await import("../lib.js");   // 05.11: the bin erased 9 minutes of recording at once
  const now = 10 * KEEP_MS;
  const recs = [
    { id: "a", wall: now - 60e3 },                                   // undelivered: sent
    { id: "b", wall: now - 60e3, trashed: now - 1000 },             // in the bin: kept, not sent
    { id: "c", wall: now - 2 * TRASH_MS, trashed: now - TRASH_MS }, // a day in the bin: erased
    { id: "d", wall: now - KEEP_MS - 1 },                            // a week undelivered: erased
    { id: "e", wall: now - 120e3 },
  ];
  const got = triage(recs, now);
  assert.deepEqual(got.pending.map((x) => x.id), ["e", "a"]);
  assert.deepEqual(got.trash.map((x) => x.id), ["b"]);
  assert.deepEqual(got.expired.map((x) => x.id).sort(), ["c", "d"]);
});

// ───── the recognizer refuses (Dec 24: 148 phrases in a row, and the message said "(unintelligible)" for each) ─────
test("an answer of /api/voice: words, no words, silence and a refusal are four different things", () => {
  assert.deepEqual(voiceAnswer({ data: { text: " hello " } }), { text: "hello", silent: false, empty: false, fail: null });
  assert.deepEqual(voiceAnswer({ data: { text: "" } }), { text: "", silent: false, empty: true, fail: null });
  assert.deepEqual(voiceAnswer({ error: "no speech", status: 422 }), { text: "", silent: true, empty: false, fail: null });
  assert.deepEqual(voiceAnswer({ error: "bad gateway", status: 502 }).fail, { status: 502, error: "bad gateway" });
  // the hub's short reason is better than its general words; one line, not a page
  assert.equal(voiceAnswer({ error: "kept", status: 502, data: { reason: "the engine\n is busy." } }).fail.error, "the engine is busy");
  assert.ok(voiceAnswer({ error: "x".repeat(900), status: 502 }).fail.error.length <= 200);
  assert.deepEqual(voiceAnswer({ error: "", status: 0 }).fail, { status: 0, error: "" });
  assert.ok(voiceAnswer(undefined).fail);
});

test("two failed phrases in a row are counted, a recognized one starts over, silence changes nothing", () => {
  const fail = { fail: { status: 502, error: "x" } };
  assert.equal([fail, fail].reduce(voiceStreak, 0), 2);
  assert.equal([fail, { text: "ok" }, fail].reduce(voiceStreak, 0), 1);
  assert.equal([fail, { silent: true }, fail].reduce(voiceStreak, 0), 2);
});

// a clock that only sleep() moves; up(now, phrase): does the recognizer answer
const retry = async (n, up, opt = {}) => {
  let now = 0;
  const asked = [], waits = [];
  const list = Array.from({ length: n }, (_, i) => ({ i, text: "", blob: 1, fail: { status: 502, error: "x" } }));
  await retryVoice(opt.list || list, { now: () => now, sleep: async (ms) => { now += ms; waits.push(ms); },
    ask: async (p) => { asked.push(p.i); now += opt.took || 0; Object.assign(p, up(now, p) ? voiceAnswer({ data: { text: `w${p.i}` } }) : voiceAnswer({ error: "x", status: opt.status || 502 })); } });
  return { list, asked, waits, now };
};

test("the recognizer stays down: one phrase a round, growing pauses, about two minutes in all", async () => {
  const { list, asked, waits, now } = await retry(148, () => false);
  assert.equal(asked.length, VOICE_WAITS.length);
  assert.ok(asked.length < 12);
  assert.ok(waits.every((w, i) => !i || w >= waits[i - 1]));
  assert.ok(now >= 90e3 && now <= VOICE_LIMIT, String(now));
  assert.ok(list.every((p) => p.fail && !p.text));
  assert.ok(new Set(asked).size > 1);                          // another phrase each round: one bad recording must not hide a live recognizer
  const slow = await retry(5, () => false, { took: 50e3 });    // a refusal after a long wait: the limit holds for the whole thing
  assert.ok(slow.now <= VOICE_LIMIT + 50e3, String(slow.now));
});

test("phrases the retry had no time to ask are refused too, not unintelligible", async () => {
  const never = Array.from({ length: 148 }, (_, i) => ({ i, from: i * 1000, speech: i * 1000, to: i * 1000 + 900, text: "", blob: 1 }));
  await retry(0, () => false, { list: never });
  const text = message({ length: 148e3, phrases: never, frames: [], voice: true, audio: "/a.webm", lang: "en" });
  assert.equal((text.match(/^\d+:\d\d \(not transcribed\)/gm) || []).length, 148);
  assert.ok(!/unintelligible/.test(text));
});

test("the counter: a refused phrase is not a transcribed one", () => {
  const fail = { status: 502, error: "x" };
  assert.equal(lib.answered([{ text: "", fail }, { text: "", fail, heard: true }, { text: "" }]), 0);
  assert.equal(lib.answered([{ text: "a" }, { text: "", silent: true }, { text: "", empty: true }, { text: "", fail }]), 3);
});

test("sent without waiting: the retry stops at once, during a pause and during a call, and every phrase has a reason", async () => {
  for (const stopAt of [1, 2, 3, 4]) {   // the check after that many steps (a pause or a call) says stop
    let steps = 0;
    const list = Array.from({ length: 5 }, (_, i) => ({ i, text: "", blob: 1 }));
    await lib.retryVoice(list, { now: () => 0, sleep: async () => { steps++; }, halt: () => steps >= stopAt,
      ask: async (p) => { steps++; if (steps < stopAt) p.fail = { status: 502, error: "x" }; } });
    assert.equal(steps, stopAt);
    assert.ok(list.every((p) => p.fail && !p.text), String(stopAt));   // not "(unintelligible)": nobody answered
  }
  let calls = 0;                                                        // the recognizer is alive, the rest are going: they stop too
  const list = Array.from({ length: 9 }, (_, i) => ({ i, text: "", blob: 1, fail: { status: 502, error: "x" } }));
  await lib.retryVoice(list, { now: () => 0, sleep: async () => {}, halt: () => calls >= 3, ask: async (p) => { calls++; Object.assign(p, voiceAnswer({ data: { text: "w" } })); } });
  assert.ok(calls <= 4, String(calls));
  assert.equal(list.filter((p) => p.fail).length, 9 - calls);
});

test("the recognizer comes back: every phrase left gets its words, once", async () => {
  const { list, asked } = await retry(30, (now) => now >= 10e3);
  assert.ok(list.every((p) => p.text === `w${p.i}` && !p.fail));
  assert.equal(asked.length, 30 + 3);                          // three refused probes (0, 2, 7 s), then each phrase once
});

test("the recognizer falls again in the middle: the round stops, the rest wait for the next one", async () => {
  let ok = 0;
  const { list, asked } = await retry(40, (now) => now > 0 || ok++ < 5);
  assert.ok(list.every((p) => p.text));
  assert.ok(asked.length < 50, String(asked.length));
});

test("one recording the recognizer cannot take does not hold the others; an answered phrase is not asked again", async () => {
  const { list } = await retry(4, (now, p) => p.i !== 0);
  assert.deepEqual(list.map((p) => p.text), ["", "w1", "w2", "w3"]);
  const done = [{ i: 0, text: "a", blob: 1 }, { i: 1, text: "", silent: true, blob: 1 }, { i: 2, text: "", empty: true, blob: 1 }, { i: 3, text: "", blob: null },
    { i: 4, text: "", blob: 1, fail: { status: 413, error: "too long" } }];
  assert.deepEqual((await retry(0, () => true, { list: done })).asked, []);
});

test("no words because the recognizer refused: the message says so, once, with the reason, the audio and the command", () => {
  const fail = { status: 502, error: "the engine is busy" };
  const base = { length: 9000, voice: true, frames: [], audio: "/a/voice.webm" };
  const text = message({ ...base, phrases: [{ speech: 0, text: "", fail }, { speech: 2000, text: "", fail }, { speech: 4000, text: "", silent: true }, { speech: 6000, text: "", empty: true }] });
  assert.deepEqual(text.split("\n").slice(2, 6), ["0:00 (not transcribed)", "0:02 (not transcribed)", "0:04 (unintelligible)", "0:06 (unintelligible)"]);
  const about = text.split("\n").filter((x) => x.includes("the engine is busy"));
  assert.equal(about.length, 1);
  assert.match(about[0], /`\/a\/voice\.webm`/);
  assert.match(about[0], /hub voice transcribe "\/a\/voice\.webm"/);
  assert.equal(text.split("voice.webm").length - 1, 2);         // no second line about the same file
  const ru = message({ ...base, lang: "ru", phrases: [{ speech: 0, text: "", fail }] });
  assert.match(ru, /0:00 \(не распознано\)/);
  assert.doesNotMatch(ru, /неразборчиво/);
  assert.match(message({ ...base, audio: ["/a/1.webm", "/a/2.webm"], phrases: [{ speech: 0, text: "", fail }] }), /the engine is busy.*`\/a\/1\.webm`, `\/a\/2\.webm`/);
  assert.match(message({ ...base, audio: null, phrases: [{ speech: 0, text: "", fail: { status: 0, error: "" } }] }), /no answer.*audio could not be attached/);
  assert.match(message({ ...base, phrases: [{ speech: 0, text: "", fail: { status: 502, error: "" } }] }), /HTTP 502/);
});

test("the banner after sending says in plain words that the words were not recognized", () => {
  const fail = { status: 502, error: "x" };
  assert.equal(sentBanner([{ text: "a" }, { text: "", silent: true }], 3, "/a", "ru"), sentSummary(2, 3, "ru"));
  assert.equal(sentBanner([{ text: "", fail }], 3, "/a", "ru"), "Отправлено. Слова не распознались, звук ушёл целиком");
  assert.equal(sentBanner([{ text: "a" }, { text: "", fail }], 3, "/a", "ru"), "Отправлено: 2 фразы, 3 кадра. Часть слов не распозналась, звук ушёл целиком");
  assert.doesNotMatch(sentBanner([{ text: "", fail }], 3, null, "en"), /whole/);
});
