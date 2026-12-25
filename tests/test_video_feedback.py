"""The "Video feedback" plugin: manifest, script checks, languages and the logic (node --test). Standard library, no hub.
Run: python3 -m unittest discover -s tests"""
import json
import os
import re
import shutil
import signal
import subprocess
import tempfile
import time
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CYR = re.compile("[" + chr(0x400) + "-" + chr(0x4ff) + "]")   # any Cyrillic letter


def read(name):
    with open(os.path.join(ROOT, name), encoding="utf-8") as f:
        return f.read()


def node_eval(lang, code):
    """Run `code` (a JS expression) in node against strings.js and lib.js; the result comes back as JSON.
    `L` is the language under test."""
    url = lambda name: json.dumps("file:///" + os.path.join(ROOT, name).replace(os.sep, "/"))
    prog = (f"import {{ STR, tr, langOf }} from {url('strings.js')};"
            f"import {{ message, sentSummary }} from {url('lib.js')};"
            f"const L = {json.dumps(lang)};"
            f"console.log(JSON.stringify({code}));")
    r = subprocess.run(["node", "--input-type=module", "-e", prog], capture_output=True, text=True, encoding="utf-8")
    if r.returncode:
        raise AssertionError(r.stderr)
    return json.loads(r.stdout)


class Manifest(unittest.TestCase):
    def test_manifest_is_complete(self):
        man = json.loads(read("hub-plugin.json"))
        self.assertEqual((man["name"], man["web"]), ("video-feedback", "main.js"))
        for key in ("icon", "description", "why", "version", "hub"):
            self.assertTrue(str(man.get(key) or "").strip(), key)
        for key in ("icon", "web"):
            self.assertTrue(os.path.isfile(os.path.join(ROOT, man[key])), man[key])

    def test_manifest_is_english_with_a_russian_translation(self):
        man = json.loads(read("hub-plugin.json"))
        for key in ("description", "why"):
            self.assertFalse(CYR.search(man[key]), key)                    # the base text is English
            self.assertTrue(CYR.search(man["i18n"]["ru"][key]), key)       # the Russian text is in i18n.ru


class Source(unittest.TestCase):
    def test_video_is_kept_only_until_delivery(self):
        # the video does not pile up on disk: the video and everything else sit in the tab's IndexedDB (strict, survives
        # a power cut) until delivery is confirmed, then they are erased
        js = read("main.js")
        self.assertEqual(js.count("new MediaRecorder("), 1)            # one recorder for voice and screen
        self.assertIn("new MediaRecorder(stream", js)
        self.assertIn("piece(r.screen,", js)
        self.assertIn('durability: "strict"', js)
        self.assertIn("await forget(job.id)", js)                      # erase after delivery
        self.assertIn("data-hub-hold", js)                             # the page does not reload in the middle of a recording
        self.assertIn("vf-trash", js)                                  # the bin: delete, do not send
        self.assertIn('"composer.tools"', js)                          # the icon is in the input field, next to the microphone
        self.assertIn("const COUNT = 3", js)                           # recording starts in 3 seconds
        self.assertIn('"/api/voice"', js)                              # the hub's Voice module recognizes the speech
        self.assertIn('new Worker(hubRef.url("tick.js"))', js)         # the clock is not a tab timer (those get throttled)
        self.assertNotIn("fresh(", js)                                 # a frame every 500 ms unconditionally, no screen comparison

    def test_video_is_always_sent(self):
        # Oct 19: 0.3-0.5 sent the video only for an interrupted recording; after a normal stop the text said the video was not saved
        js = read("main.js")
        self.assertNotIn("!job.stopped && job.video", js)
        self.assertIn("if (job.video?.size && !sent.videoDone)", js)    # the video goes for a stopped recording too
        self.assertIn("video: screen?.size ? screen : null", js)        # it reaches delivery whole, not as an empty piece
        self.assertNotIn("memory: false", js)                          # video chunks pile up in memory, not only in IndexedDB
        self.assertIn("VIDEO_TRIES", js)                               # a hub refusal does not lose the video at once: the recording waits for the next visit

    def test_no_recording_ceiling_and_long_recordings_get_through(self):
        # Dec 21: a 10:00 recording stopped itself at the MAX_MS ceiling mid-talk; the owner: "remove the 10 minute ceiling".
        # With no ceiling, a long recording must still pass the hub: an upload is up to 20 MB (audio goes in parts like the
        # video) and a message is up to 20000 characters (the full text goes as a file, the message is cut to MSG_MAX)
        js = read("main.js")
        self.assertNotIn("MAX_MS", js)
        self.assertNotIn("WARN_MS", js)
        self.assertNotIn("limit_", js)
        self.assertNotIn("r.limit", js)
        self.assertIn("upParts(", js)
        self.assertNotIn("data: await base64(b) }), (x) => x?.data?.path);\n        sent.audio = up.data.path", js)
        self.assertIn("MSG_MAX", js)
        self.assertIn("sent.full", js)
        self.assertIn("noLimit,", read(os.path.join("tests", "e2e", "run.mjs")))

    def test_a_refusing_recognizer_is_not_silent(self):
        # Dec 24: the recognizer refused 148 phrases in a row, nothing on the screen said so and the message had only "(unintelligible)"
        js, isl = read("main.js"), read("island.js")
        self.assertIn("retryVoice(", js)                                # the lost phrases are asked again before sending
        self.assertIn("island.warn(", js.replace("island?.warn", "island.warn"))   # a line under the island while recording
        self.assertIn('"tab_title_warn"', js)                           # seen from another tab: the title of the hub's tab
        self.assertIn("vfd-warn", isl)
        start = js.index("function meta(r)")
        for key in ("silent", "empty", "fail"):
            self.assertIn(key, js[start:start + 900])                    # survives a reload together with the phrase
        self.assertIn("voiceDead,", read(os.path.join("tests", "e2e", "run.mjs")))

    def test_stop_works_from_any_chat(self):
        # one recording per page: the button, the bin and the pen act on it from every chat; only delivery ("work") is locked
        js = read("main.js")
        self.assertNotIn("R.key === root.__ctx.key", js)               # no check that the click comes from the chat that started it
        self.assertNotIn('"busy"', js)                                 # another chat is not shown as "busy" (disabled)
        self.assertNotIn("b.disabled", js)                             # a disabled button is silent: it says the last recording is still going
        self.assertIn('b.setAttribute("aria-disabled", String(phase === "work"))', js)
        self.assertIn('t("still_sending")', js)

    def test_pen_island_is_outside_the_recorded_body_and_the_gallery_is_only_read(self):
        # the island sits outside <body> so a tab capture can crop it out of the video; Motion Gallery is only read, locally
        main, isl = read("main.js"), read("island.js")
        self.assertIn("RT.fromElement(document.body)", main)   # Element Capture: the island is not in the video
        self.assertIn("[document.documentElement, document.body]", isl)      # a child of <html>, not of <body> (inside the fullscreen element only while one is shown)
        self.assertIn('hostname !== "localhost"', main)                       # the gallery is asked only from a local page
        self.assertIn("/gallery.json", main)
        self.assertNotIn("method:", main[main.index("async function gallery()"):main.index("async function gallery()") + 700])  # a plain GET
        self.assertNotIn("innerHTML", isl)                                    # gallery titles go in as text, not markup
        for call in ('o.t("draw_" + id)', 'o.t("draw_close")', 'o.t("tag_mg")', 'o.t("tag_search")'):
            self.assertIn(call, isl)                                          # every island label goes through t()

    @unittest.skipUnless(shutil.which("node"), "needs node")
    def test_recording_in_headless_chrome(self):
        # a real recording: the video arrives as a file after a normal stop and when the hub restarted in the middle of an upload
        r = subprocess.run(["node", os.path.join(ROOT, "tests", "e2e", "run.mjs")], capture_output=True, text=True, timeout=600)
        if r.returncode == 77:
            self.skipTest("no Chrome")
        self.assertEqual(r.returncode, 0, r.stdout[-3000:] + r.stderr[-1000:])

    @unittest.skipUnless(shutil.which("node"), "needs node")
    def test_scripts_parse_and_logic_holds(self):
        for name in ("main.js", "lib.js", "island.js", "tick.js", "frame.js", "strings.js"):
            r = subprocess.run(["node", "--check", os.path.join(ROOT, name)], capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, r.stderr)
        r = subprocess.run(["node", "--test", os.path.join(ROOT, "tests", "lib.test.mjs")], capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stdout[-2000:])

    @unittest.skipUnless(shutil.which("node"), "needs node")
    def test_zip_opens_with_the_standard_tools(self):
        # the session unpacks the frame archive with `python -m zipfile -e`: it must open with the plain zipfile
        import tempfile, zipfile
        out = os.path.join(tempfile.mkdtemp(), "f.zip")
        # a non-ASCII payload (the Russian word for "frame", by code points) checks the UTF-8 handling
        js = ("import { zip } from %s; import { writeFileSync } from 'node:fs';"
              "const f = [{ name: '0-00-01.jpg', data: new Uint8Array(3000).map((_, i) => i * 7) }, "
              "{ name: '0-00-02.jpg', data: new TextEncoder().encode('\\u043a\\u0430\\u0434\\u0440') }];"
              "writeFileSync(%s, zip(f));") % (json.dumps("file:///" + os.path.join(ROOT, "lib.js").replace(os.sep, "/")), json.dumps(out))
        r = subprocess.run(["node", "--input-type=module", "-e", js], capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        with zipfile.ZipFile(out) as z:
            self.assertIsNone(z.testzip())
            self.assertEqual(z.namelist(), ["0-00-01.jpg", "0-00-02.jpg"])
            self.assertEqual(z.read("0-00-02.jpg").decode(), "кадр")


FAKE_CHROME = """#!/bin/sh
echo $$ > "$VF_FAKE_PID.part" && mv "$VF_FAKE_PID.part" "$VF_FAKE_PID"
case "$VF_FAKE $*" in
    "pipe "*--remote-debugging-pipe*) exec cat <&3 >/dev/null ;;   # as Chrome does: it quits when the pipe closes
esac
exec sleep 40                                                      # says nothing and stays
"""


def alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False


@unittest.skipUnless(shutil.which("node") and os.name != "nt", "needs node and a script as the fake Chrome")
class NoChromeLeftBehind(unittest.TestCase):
    """25.12: seven headless Chromes of e2e runs stayed and ate the Mac's memory. A fake stands for Chrome, none is started."""

    def start(self, fake, **env):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        chrome, pidfile = os.path.join(self.tmp, "chrome"), os.path.join(self.tmp, "pid")
        with open(chrome, "w") as f:
            f.write(FAKE_CHROME)
        os.chmod(chrome, 0o755)
        env = dict(os.environ, TMPDIR=self.tmp, VF_CHROME=chrome, VF_FAKE=fake, VF_FAKE_PID=pidfile, **env)
        node = subprocess.Popen(["node", os.path.join(ROOT, "tests", "e2e", "run.mjs"), "normal"], env=env,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.addCleanup(node.wait)
        self.addCleanup(node.kill)
        self.until(lambda: os.path.exists(pidfile), 20, "the fake Chrome started")
        with open(pidfile) as f:
            pid = int(f.read())
        self.addCleanup(lambda: alive(pid) and os.kill(pid, signal.SIGKILL))
        return node, pid

    def until(self, done, seconds, what):
        end = time.time() + seconds
        while not done():
            self.assertLess(time.time(), end, what)
            time.sleep(0.05)

    def test_chrome_quits_when_node_is_killed(self):
        node, pid = self.start("pipe")
        time.sleep(0.5)
        self.assertTrue(alive(pid), "the fake Chrome quit while node lives: it got no pipe")
        node.kill()   # SIGKILL, as subprocess.run(timeout=) does: node can do nothing about it
        self.until(lambda: not alive(pid), 5, "Chrome outlived the killed node")

    def test_a_silent_chrome_is_closed_with_its_profile(self):
        node, pid = self.start("silent", VF_START_MS="2000")
        node.wait(timeout=60)
        self.until(lambda: not alive(pid), 5, "a Chrome that did not start was left running")
        self.assertEqual([d for d in os.listdir(self.tmp) if d.startswith("vf-chrome-")], [])


class Look(unittest.TestCase):
    def test_the_camera_fills_its_box_like_the_glyphs_next_to_it(self):
        """02.11 (d455064): in Clean the 24-box camera was a 13x8 sliver at 16 px next to full-height icons."""
        js = read("main.js")
        start = js.index("function cam()")
        self.assertIn('"viewBox", "1.5 3 21 18"', js[start:start + 300])


class Languages(unittest.TestCase):
    """UI strings and the message to the session: en by default, ru for a Russian hub; picked at use time by hub.lang."""

    def test_russian_text_only_in_the_ru_table(self):
        for name in ("main.js", "lib.js", "island.js", "tick.js", "frame.js", "style.css", "README.md", "tests/e2e/harness.html"):
            self.assertFalse(CYR.search(read(name)), name)
        js = read("strings.js")
        head, ru = js.split("\n  ru: {", 1)                           # everything before the ru table is English
        self.assertFalse(CYR.search(head))
        self.assertTrue(CYR.search(ru))

    @unittest.skipUnless(shutil.which("node"), "needs node")
    def test_every_key_in_both_languages(self):
        self.assertEqual(node_eval("en", "Object.keys(STR.en).sort()"), node_eval("en", "Object.keys(STR.ru).sort()"))

    @unittest.skipUnless(shutil.which("node"), "needs node")
    def test_other_languages_fall_back_to_english(self):
        for lang in ("en", "de", "uk", "xx", ""):
            self.assertEqual(node_eval(lang, 'tr(L, "say_rec")'), "Stop and send", lang)
            self.assertEqual(node_eval(lang, "langOf(L)"), "en", lang)
            self.assertTrue(node_eval(lang, "message({ length: 5000, voice: true, frames: [], phrases: [], lang: L })")
                            .startswith("Video feedback, 0:05."), lang)
            self.assertEqual(node_eval(lang, "sentSummary(2, 1, L)"), "Sent: 2 phrases, 1 frame", lang)

    @unittest.skipUnless(shutil.which("node"), "needs node")
    def test_russian_hub_gets_the_russian_texts(self):
        self.assertEqual(node_eval("ru", 'tr(L, "say_rec")'), "Остановить и отправить")
        self.assertEqual(node_eval("ru", 'tr(L, "not_sent", { err: "x" })'),
                         "Не отправилось: x. Запись осталась в браузере, отправлю снова, когда откроете этот чат")
        self.assertEqual(node_eval("ru", 'tr(L, "voice_warn")'), "Слова не распознаются, но звук пишется. Можно продолжать")
        self.assertEqual(node_eval("ru", "sentSummary(5, 3, L)"), "Отправлено: 5 фраз, 3 кадра")
        self.assertTrue(node_eval("ru", "message({ length: 5000, voice: true, frames: [], phrases: [], lang: L })")
                        .startswith("Видео-фидбэк, 0:05. Видео не сохранилось, ниже мои слова"))

    def test_language_is_read_at_use_time(self):
        js = read("main.js")
        self.assertIn("hubRef?.lang", js)                              # read on every call, not once at module load
        self.assertNotRegex(js, r"const \w+ = hubRef\?\.lang")         # not frozen into a constant
        self.assertNotRegex(js, r"const \w+ = hub\.lang")
        self.assertEqual(len(re.findall(r"lang: lang\(\)", js)), 1)    # the message to the session gets the language at sending time

    def test_no_stray_literal_texts_left_in_main(self):
        # every banner, hint and error goes through t()/tr(): no user-visible English literal is left in main.js
        js = read("main.js")
        for text in ("Not sent", "Stop and send", "Recording deleted", "No access to the microphone"):
            self.assertNotIn(text, js)


if __name__ == "__main__":
    unittest.main()
