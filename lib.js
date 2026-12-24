// Video feedback: pure logic with no browser — phrases by voice pauses, frame choice, the message text.
// main.js feeds it measurements (loudness, screen fingerprint) and does what it decided.
import { tr } from "./strings.js";

export const VOICE = {
  floor: 0.012,       // quieter than this is silence whatever the noise
  over: 3,            // speech is this many times louder than the background
  pause: 900,         // this much silence after speech: the phrase is over
  maxPhrase: 45e3,    // never longer than this: cut
  idle: 20e3,         // silence with no speech: restart the piece so as not to pile up emptiness
  onset: 400,         // the frame comes this long after the phrase begins: the screen is already the one being talked about
};
// a frame every `every` ms unconditionally;
// the chat gets `max` best ones as pictures, all of them go in the archive
export const FRAMES = { max: 12, every: 500, part: 18 * 1024 * 1024 };
// no ceiling on the length of a recording (the owner's word); what keeps a long one deliverable: uploads go in parts up
// to 18 MB (an attachment is up to 20 MB) and the message is cut to MSG_MAX (the hub takes up to 20000 characters), the
// full text going next to it as a file
export const MSG_MAX = 19000;
// macOS (any browser): no floating pen window, the island stays on the page and the whole screen is recorded
export const isMac = (nav = globalThis.navigator) => /^mac/i.test(nav?.userAgentData?.platform || nav?.platform || "");

// Phrases. step(t, rms) -> what to do now: {cut: a phrase or null, restart, frame: "onset" | null}.
// A piece of the recording runs continuously and is cut only in silence, so the first syllable is not lost.
export function phrases(v = VOICE) {
  let floor = null, start = 0, speechAt = null, lastSpeech = 0, onsetTaken = false;
  return {
    begin(t) { start = t; speechAt = null; onsetTaken = false; },
    step(t, rms) {
      if (floor == null) floor = Math.min(rms, v.floor);
      const speaking = rms > Math.max(v.floor, floor * v.over);
      // background: down at once, up quickly in silence, barely at all under speech (otherwise a long phrase would become "background")
      floor = rms < floor ? rms : floor + (rms - floor) * (speaking ? 0.002 : 0.05);
      const out = { cut: null, restart: false, frame: null };
      if (speaking) {
        if (speechAt == null) speechAt = t;
        lastSpeech = t;
      }
      if (speechAt != null && !onsetTaken && t - speechAt >= v.onset) { onsetTaken = true; out.frame = "onset"; }
      const ended = speechAt != null && (t - lastSpeech >= v.pause || t - speechAt >= v.maxPhrase);
      if (ended) {
        out.cut = { from: start, speech: speechAt, to: t };
        out.restart = true;
        this.begin(t);
      } else if (speechAt == null && t - start >= v.idle) {
        out.restart = true;   // throw the empty piece away
        this.begin(t);
      }
      return out;
    },
    // the recording was stopped: a half-said phrase is a phrase too
    finish(t) { return speechAt != null ? { from: start, speech: speechAt, to: t } : null; },
    speaking: () => speechAt != null,
  };
}

// frames: [{t, kind: "tag" | "onset" | "tick", phrase}] -> at most max as pictures; the animation tags first (the owner pointed
// at them), then phrase starts (long phrases matter more), the remaining places go to frames spread evenly over the whole
// recording (the rest is in the archive)
export function pick(frames, lengths, max = FRAMES.max) {
  const byT = (a, b) => a.t - b.t;
  const tags = frames.filter((f) => f.kind === "tag").sort(byT).slice(0, max);
  const onsets = frames.filter((f) => f.kind === "onset")
    .sort((a, b) => (lengths[b.phrase] || 0) - (lengths[a.phrase] || 0) || byT(a, b)).slice(0, max - tags.length);
  const rest = frames.filter((f) => f.kind !== "onset" && f.kind !== "tag").sort(byT);
  const room = Math.min(max - onsets.length - tags.length, rest.length);
  const spread = room <= 0 ? [] : room === 1 ? [rest[0]]
    : Array.from({ length: room }, (_, i) => rest[Math.round((i * (rest.length - 1)) / (room - 1))]);
  return [...tags, ...onsets, ...spread].sort(byT);
}

// "1 phrase, 3 frames, 5 frames": forms is [one, many] (en) or [one, few, many] (ru)
export function count(n, forms) {
  if (forms.length < 3) return `${n} ${n === 1 ? forms[0] : forms[forms.length - 1]}`;
  const [one, few, many] = forms;
  const d = n % 10, h = n % 100;
  return `${n} ${d === 1 && h !== 11 ? one : d >= 2 && d <= 4 && (h < 12 || h > 14) ? few : many}`;
}

// "Sent: 5 phrases, 3 frames"; a zero is not written
export function sentSummary(phrasesN, framesN, lang) {
  const parts = [phrasesN && count(phrasesN, tr(lang, "phrase_forms")), framesN && count(framesN, tr(lang, "frame_forms"))];
  return tr(lang, "sent", { parts: parts.filter(Boolean).join(", ") });
}

// ───── the recognizer's answers ─────
// words, no words (`empty`: it answered, but made nothing out), silence (`silent`: 422, no speech) and a refusal (`fail`) are
// four different things: only a refusal is asked again, and the message must not call it unintelligible
export function voiceAnswer(res) {
  const got = { text: "", silent: false, empty: false, fail: null };
  if (res && !res.error && res.data) {
    got.text = String(res.data.text || "").trim();
    got.empty = !got.text;
  } else if (res?.status === 422) got.silent = true;
  else {
    const why = String(res?.data?.reason || res?.error || "").replace(/\s+/g, " ").trim().replace(/\.$/, "");
    got.fail = { status: res?.status || 0, error: why.slice(0, 200) };
  }
  return got;
}

// refusals in a row: this many put the warning on the screen; an answer starts the count over, silence says nothing either way
export const VOICE_ALARM = 2;
export const voiceStreak = (n, p) => (p.fail ? n + 1 : p.silent ? n : 0);

// the phrases lost to refusals, before sending: a pause before each round, about two minutes in all
export const VOICE_WAITS = [0, 2e3, 5e3, 10e3, 20e3, 30e3, 40e3], VOICE_LIMIT = 120e3;
const REFUSED = 3;   // refusals of one phrase while the others get their words: the recording is at fault, not the recognizer
const tooBad = (p) => p.fail?.status === 413 || p.fail?.status === 415;   // the same sound gets the same answer
const heard = (p) => !!(p.text || p.silent || p.empty);
const lost = (p) => !heard(p) && p.blob && !tooBad(p);
// how many phrases are done, for the counter: a refused one still waits for its words
export const answered = (list) => list.filter(heard).length;

// A round first asks one phrase (another one each time): refused - the next pause; answered - the recognizer is alive, and the
// rest go, `jobs` at once, until it refuses twice in a row. ask(p) puts the answer into p and never throws. halt() is true:
// the person does not want to wait, nothing more is asked
export async function retryVoice(list, { ask, sleep, halt = () => false, now = Date.now, jobs = 2, waits = VOICE_WAITS, limit = VOICE_LIMIT }) {
  const start = now(), refused = new Map();
  let round = 0, why = null;
  const put = async (p) => { await ask(p); why = p.fail || why; };
  for (const wait of waits) {
    const left = list.filter((p) => lost(p) && (refused.get(p) || 0) < REFUSED);
    if (!left.length || now() - start + wait > limit) break;
    if (wait) await sleep(wait);
    if (halt()) break;
    const [probe] = left.splice(round++ % left.length, 1);
    await put(probe);
    if (halt()) break;
    if (probe.fail) { if (refused.has(probe)) refused.set(probe, refused.get(probe) + 1); continue; }
    const bad = [];
    let row = 0;
    const worker = async () => {
      while (left.length && row < 2 && !halt()) {
        const p = left.shift();
        await put(p);
        if (p.fail) { row++; bad.push(p); } else row = 0;
      }
    };
    await Promise.all(Array.from({ length: jobs }, worker));
    if (row < 2) for (const p of bad) refused.set(p, (refused.get(p) || 0) + 1);
  }
  // not asked in time: refused all the same, for the same reason (and asked again if the message does not go now)
  if (!why && halt()) why = list.find((p) => p.fail)?.fail || { status: 0, error: "" };
  if (why) for (const p of list) if (lost(p) && !p.fail) p.fail = why;
}

// the banner after sending: the usual summary, and when the recognizer refused, plain words about it and about the audio
export function sentBanner(list, framesN, audio, lang) {
  const sum = sentSummary(list.length, framesN, lang);
  if (!list.some((p) => p.fail)) return sum;
  const some = list.some((p) => p.text);
  return `${some ? sum : tr(lang, "sent_plain")}. ${tr(lang, some ? "words_some" : "words_none")}, ${tr(lang, audio ? "audio_went" : "audio_lost")}`;
}

// frame name in the archive: timecode h-mm-ss.t (tenths of a second; sorts by time), within the same tenth - with a number
export function frameName(t, seen) {
  const d = Math.max(0, Math.floor(t / 100));
  const s = Math.floor(d / 10);
  const base = [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((x, i) => (i ? String(x).padStart(2, "0") : x)).join("-") + `.${d % 10}`;
  let name = `${base}.jpg`;
  for (let k = 2; seen.has(name); k++) name = `${base}-${k}.jpg`;
  seen.add(name);
  return name;
}

// [{size}] -> groups in order, each at most limit (a hub attachment is up to 20 MB); a bigger single one goes on its own
export function bundles(items, limit) {
  const out = [];
  let cur = [], sum = 0;
  for (const x of items) {
    if (cur.length && sum + x.size > limit) { out.push(cur); cur = []; sum = 0; }
    cur.push(x);
    sum += x.size;
  }
  if (cur.length) out.push(cur);
  return out;
}

// zip without compression (JPEG does not compress anyway): [{name, data: Uint8Array}] -> Uint8Array; any unzip opens it
const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(d) {
  let c = 0xffffffff;
  for (let i = 0; i < d.length; i++) c = CRC[(c ^ d[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
export function zip(files) {
  const enc = new TextEncoder(), parts = [], dir = [];
  let off = 0;
  const head = (sig, n) => { const b = new DataView(new ArrayBuffer(n)); b.setUint32(0, sig, true); return b; };
  for (const f of files) {
    const name = enc.encode(f.name), crc = crc32(f.data), size = f.data.length;
    const h = head(0x04034b50, 30);
    h.setUint16(4, 20, true); h.setUint16(6, 0x800, true);   // version 2.0, names in UTF-8
    h.setUint32(14, crc, true); h.setUint32(18, size, true); h.setUint32(22, size, true); h.setUint16(26, name.length, true);
    const c = head(0x02014b50, 46);
    c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x800, true);
    c.setUint32(16, crc, true); c.setUint32(20, size, true); c.setUint32(24, size, true); c.setUint16(28, name.length, true);
    c.setUint32(42, off, true);
    parts.push(new Uint8Array(h.buffer), name, f.data);
    dir.push(new Uint8Array(c.buffer), name);
    off += 30 + name.length + size;
  }
  const dirSize = dir.reduce((s, x) => s + x.length, 0);
  const e = head(0x06054b50, 22);
  e.setUint16(8, files.length, true); e.setUint16(10, files.length, true); e.setUint32(12, dirSize, true); e.setUint32(16, off, true);
  const all = [...parts, ...dir, new Uint8Array(e.buffer)];
  const out = new Uint8Array(all.reduce((s, x) => s + x.length, 0));
  let at = 0;
  for (const x of all) { out.set(x, at); at += x.length; }
  return out;
}

export const clock = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

// Message text (the session reads it), in the hub language: phrases by time, each with the marks of its frames
// ([Image #N], like the pictures pasted into the input field). The format is the same in every language.
export function message({ length, phrases: list, frames, voice, audio, cut, video, archive, tags = [], drew = false, full = null, lang }) {
  const t = (key, vars) => tr(lang, key, vars);
  const head = t("head", { len: clock(length), video: t(video?.length ? "head_video" : "head_novideo") });
  const lines = [];
  let n = 0;
  const label = new Map(frames.map((f) => [f, `[Image #${++n}]`]));
  list.forEach((p, i) => {
    const mine = frames.filter((f) => f.kind !== "tag" && f.phrase === i).map((f) => label.get(f));
    const said = p.text ? t("said", { text: p.text }) : t(p.fail ? "unheard" : voice ? "unclear" : "no_text");
    lines.push(`${clock(p.speech)} ${said}${mine.length ? " " + mine.join(" ") : ""}`);
  });
  const loose = frames.filter((f) => f.kind !== "tag" && (f.phrase == null || f.phrase >= list.length)).map((f) => `${clock(f.t)} ${label.get(f)}`);
  // animation tags: a Motion Gallery item the owner pointed at, at its own moment of the video
  // (a tag undone with the toast button stays in the list as gone: frame links are by index, so it is skipped here)
  const tagLines = tags.flatMap((g, i) => {
    if (g.gone) return [];
    const shot = frames.find((f) => f.kind === "tag" && f.tag === i);
    return [`${clock(g.t)} · ${t("tag_line", { title: g.title || g.slug, id: g.slug })}${shot ? " " + label.get(shot) : ""}`];
  });
  const tail = [];
  if (tagLines.length) tail.push(t("tags_note"));
  if (drew) tail.push(t("draw_note"));
  if (!list.length) tail.push(t(voice ? "no_voice" : "voice_off_frames"));
  else if (!voice) tail.push(t("voice_off_phrases"));
  if (archive?.paths?.length) tail.push(t("archive", { frames: count(archive.count, tr(lang, "frame_forms")),
    kind: t(archive.paths.length > 1 ? "archive_many" : "archive_one"), paths: archive.paths.map((x) => `\`${x}\``).join(", ") }));
  if (cut) tail.push(t("cut"));
  // the audio is one path or, when it is over an upload, parts in order (an old pending record has a plain string)
  const voiceParts = Array.isArray(audio) ? audio : audio ? [audio] : [];
  const fail = list.findLast((p) => p.fail)?.fail;
  if (fail) {
    const reason = fail.error || (fail.status ? `HTTP ${fail.status}` : t("no_answer"));
    tail.push(t(!voiceParts.length ? "failed_noaudio" : voiceParts.length > 1 ? "failed_parts" : "failed_audio",
      { reason, path: voiceParts[0], paths: voiceParts.map((x) => `\`${x}\``).join(", ") }));
  } else if (voiceParts.length === 1) tail.push(t(cut ? "audio_cut" : "audio_nophrases", { path: voiceParts[0] }));
  else if (voiceParts.length) tail.push(t("audio_parts", { paths: voiceParts.map((x) => `\`${x}\``).join(", ") }));
  if (video?.length) tail.push(video.length > 1
    ? t("video_parts", { paths: video.map((v) => `\`${v}\``).join(", ") })
    : t("video_one", { path: video[0] }));
  const body = [...lines, ...loose, ...tagLines];
  const whole = [head, "", ...body, ...(tail.length ? ["", ...tail] : [])].join("\n");
  if (!full || whole.length <= MSG_MAX) return whole;
  // over the hub's limit: the full text is in the file `full`; the message keeps the beginning and the whole tail
  tail.unshift(t("full_text", { path: full }));
  let room = MSG_MAX - [head, "", "", ...tail].join("\n").length;
  const kept = [];
  for (const line of body) {
    if (line.length + 1 > room) break;
    kept.push(line);
    room -= line.length + 1;
  }
  return [head, "", ...kept, "", ...tail].join("\n");
}

// ───── drawing over the screen: the pen island ─────
// a stroke that is done stays HOLD ms fully visible, then fades out in FADE ms; hold 0 - it stays until it is erased
// one ink colour for every tool, picked once and remembered; the stroke is drawn as it is, with no blending. The default is a
// saturated red: it reads on white, on light grey and on black alike.
export const DRAW = { hold: 5000, fade: 1200, width: 4, ink: "#ff3b30" };
export const INK_KEY = "hub-video-feedback:ink";
// "#RGB" or "#RRGGBB" -> "#rrggbb"; anything else (a stale or broken value from storage) -> null
export function inkColor(v) {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(typeof v === "string" ? v.trim() : "");
  if (!m) return null;
  const h = m[1].toLowerCase();
  return "#" + (h.length === 3 ? [...h].map((c) => c + c).join("") : h);
}
// the colour picker: 8 ready colours, and hex <-> hsv for the square and the hue strip
export const COLORS = [["red", "#FF3B30"], ["orange", "#FF9500"], ["yellow", "#FFD60A"], ["green", "#34C759"],
  ["blue", "#0A84FF"], ["violet", "#BF5AF2"], ["black", "#1C1C1E"], ["white", "#FFFFFF"]];
export const hex2rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
export const rgb2hex = (r, g, b) => "#" + [r, g, b].map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("").toUpperCase();
export function rgb2hsv([r, g, b]) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = 0;
  if (d) h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [(h * 60 + 360) % 360, mx ? d / mx : 0, mx];
}
export function hsv2rgb(h, s, v) {
  const f = (n) => { const k = (n + h / 60) % 6; return v - v * s * Math.max(0, Math.min(k, 4 - k, 1)); };
  return [f(5), f(3), f(1)];
}
export const fadeAlpha = (age, hold = DRAW.hold, fade = DRAW.fade) =>
  !hold || age <= hold ? 1 : age >= hold + fade ? 0 : 1 - (age - hold) / fade;

// ───── Motion Gallery tags: the picker over the island ─────
// A poster or media address from the gallery: absolute http(s) as is, a relative one from the gallery base, anything else
// (javascript:, data:, //host) is dropped
export const mediaUrl = (base, src) => !src ? "" : /^https?:\/\//i.test(src) ? src
  : /^\s*([a-z][a-z0-9+.-]*:|\/\/)/i.test(src) ? "" : base + src;

// "1:05" for the duration badge on a card; nothing when the duration is unknown
export function fmtDuration(sec) {
  const n = Math.round(Number(sec));
  return !Number.isFinite(n) || n <= 0 ? "" : `${Math.floor(n / 60)}:${String(n % 60).padStart(2, "0")}`;
}

// the search box: every word of the query must be in the title, the slug or a tag (any case); an empty query takes all
export const matchItem = (item, q) => {
  const words = String(q || "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = `${item.title || ""} ${item.slug || ""} ${(item.tags || []).join(" ")}`.toLowerCase();
  return words.every((w) => hay.includes(w));
};

// the timecode on the island ("01:24"): where in the recording the tag will go
export const stamp = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
};

// the bin keeps a recording this long (a click on the bin next to the stop button must not lose 9 minutes: 05.11), an
// undelivered one is kept a week
export const TRASH_MS = 864e5, KEEP_MS = 7 * 864e5;
// recordings found in IndexedDB on page load -> {expired: erase, trash: kept in the bin, pending: send}
export function triage(recs, now) {
  const out = { expired: [], trash: [], pending: [] };
  for (const x of recs) {
    if (x.trashed) out[now - x.trashed >= TRASH_MS ? "expired" : "trash"].push(x);
    else out[now - x.wall > KEEP_MS ? "expired" : "pending"].push(x);
  }
  out.pending.sort((a, b) => a.wall - b.wall);
  return out;
}
