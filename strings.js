// UI strings and the text of the message sent to the session: en by default, ru when the hub language is Russian.
// The language is picked at use time (hub.lang), never at module load; any other language falls back to en.
// `{name}` placeholders are filled by tr(). A "forms" entry is the list of word forms for count().
export const STR = {
  en: {
    // button and banners
    trash: "Delete the recording, do not send",
    rec_trash: "Delete recording",
    draw_release: "right-click to release",
    say_idle: "Record the screen and voice. Recording starts 3 seconds after you pick the screen",
    say_busy: "A recording is already running in another chat",
    say_count: "Recording in {n}",
    say_rec: "Stop and send",
    say_work: "Transcribing and sending…",
    transcribing: "◌ Transcribing {done}/{all}",
    tab_work: "◌ {done}/{all} · transcribing",
    sending: "Sending the frames and the video to the chat…",
    screen_failed: "Could not start screen recording: {err}",
    no_mic: "No access to the microphone, recording the screen only",
    tab_title: "● {time} · recording",
    tab_title_warn: "⚠ {time} · words not recognized, the audio is recorded",
    voice_warn: "The words are not being recognized, but the audio is recorded. You can go on",
    voice_wait: "The words are not recognized yet, retrying in {n} s. The recording is saved",
    send_now: "Send now",
    still_sending: "The last recording is still being sent",
    discarded: "The recording is in the bin, nothing was sent to the agent. It is kept for a day",
    undo: "Undo",
    undo_gone: "The recording is no longer in the bin",
    empty_rec: "the recording has neither voice nor frames",
    audio_failed: "the audio failed to upload ({err})",
    video_failed: "the screen video failed to upload ({err})",
    not_sent: "Not sent: {err}. The recording stayed in the browser, I will send it again when you open this chat",
    hub_down: "The hub is not answering, retrying in {n} s. The recording is saved in the browser",
    hub_refused: "the hub did not accept it",
    resuming: "Sending the recording of {len} that a restart interrupted",
    undelivered: "There is undelivered video feedback ({list}). I will send it when you open this chat",
    // summary after sending: "Sent: 5 phrases, 3 frames"
    sent: "Sent: {parts}",
    // the recognizer refused: "Sent. The words were not recognized, the whole audio was sent"
    sent_plain: "Sent",
    words_none: "The words were not recognized",
    words_some: "Some of the words were not recognized",
    audio_went: "the whole audio was sent",
    audio_lost: "the audio could not be attached",
    phrase_forms: ["phrase", "phrases"],
    frame_forms: ["frame", "frames"],
    // pen island over the screen (drawing and animation tags)
    draw_bar: "Drawing on the screen",
    draw_move: "Move",
    draw_grip: "Move the island",
    draw_pencil: "Pencil",
    draw_rect: "Rectangle",
    draw_oval: "Oval",
    draw_line: "Line",
    draw_color: "Pen color",
    draw_color_now: "Pen color: {name}",
    draw_colors: "Colors",
    draw_sv: "Saturation and brightness",
    draw_hue: "Hue",
    draw_hex: "Hex",
    color_red: "Red",
    color_orange: "Orange",
    color_yellow: "Yellow",
    color_green: "Green",
    color_blue: "Blue",
    color_violet: "Violet",
    color_black: "Black",
    color_white: "White",
    color_custom: "Custom",
    draw_close: "Close drawing",
    draw_pip: "Float on top",
    draw_min: "Fold",
    draw_expand: "Unfold",
    draw_back: "Back to the page",
    draw_paused: "The hub tab is not on screen: drawing is on hold until you go back to it",
    draw_fs: "Full screen",
    draw_fs_exit: "Exit full screen",
    rec_stop: "Stop recording",
    rec_stop_now: "Stop recording, {time}",
    draw_open: "Open the drawing tools",
    tag_mg: "Motion Gallery animation",
    tag_close: "Close Motion Gallery",
    tag_search: "Find an animation",
    tag_none: "Nothing found",
    tag_count_forms: ["animation", "animations"],
    tag_foot: "The tag goes at {t} of the recording",
    tag_undo: "Undo",
    tag_line: "Motion Gallery: {title} ({id})",
    // message to the session (it reads this text)
    tags_note: "Animation tags: I pointed at an animation from Motion Gallery at that moment of the video, to be put in "
      + "this place. The id is the slug in the Motion Gallery catalog.",
    draw_note: "I drew on the screen while recording (pencil, lines, shapes); marks in the frames are my pointers.",
    head: "Video feedback, {len}. {video}, below are my words by phrase and the screen frames at those moments. "
      + "Turn this into my feedback as a list of points: what is wrong and what I want.",
    head_video: "The screen video path is at the bottom",
    head_novideo: "The video was not saved",
    said: "“{text}”",
    unclear: "(unintelligible)",
    unheard: "(not transcribed)",
    no_answer: "no answer from the hub",
    failed_audio: "\"(not transcribed)\" means the speech recognizer refused, not that I spoke unclearly. Reason: {reason}. "
      + "The whole audio of the recording is attached: `{path}`. Get the words with `hub voice transcribe \"{path}\"` and go "
      + "through them by the same timecodes. When done, delete the file.",
    failed_parts: "\"(not transcribed)\" means the speech recognizer refused, not that I spoke unclearly. Reason: {reason}. "
      + "The whole audio of the recording is attached in parts (in order, join them byte for byte into one .webm): {paths}. "
      + "Get the words with `hub voice transcribe <file>` and go through them by the same timecodes. When done, delete all the parts.",
    failed_noaudio: "\"(not transcribed)\" means the speech recognizer refused, not that I spoke unclearly. Reason: {reason}. "
      + "The audio could not be attached.",
    no_text: "(no transcript)",
    no_voice: "There is no voice in the recording, only frames.",
    voice_off_frames: "Voice transcription is not set up in the hub, there are only frames.",
    voice_off_phrases: "Voice transcription is not set up in the hub, the phrases have no text.",
    archive_one: "archive",
    archive_many: "archives",
    archive: "All {frames} of the recording (every half second; the name is the timecode h-mm-ss.t, tenths of a second) — "
      + "{kind} {paths}. Unpack it into a temporary folder (`python -m zipfile -e <archive> <folder>`), look at the frames "
      + "within each phrase and between them — they hold instructions that are not in the pictures above. "
      + "When done, delete the archive and the folder.",
    cut: "The recording was interrupted: the page was closed or reloaded in the middle of it, what was said after the last "
      + "phrase exists only in the audio.",
    audio_cut: "The audio of the recording is saved: `{path}`. Transcribe it — `hub voice transcribe --remove \"{path}\"` "
      + "(the file is deleted after transcription) — and go through it by the same timecodes.",
    audio_nophrases: "There is no phrase text, the audio of the recording is saved: `{path}`. Transcribe it — "
      + "`hub voice transcribe --remove \"{path}\"` (the file is deleted after transcription) — and go through it by "
      + "the same timecodes.",
    audio_parts: "The audio of the recording is saved in parts (in order, join them byte for byte into one .webm): {paths}. "
      + "Transcribe the joined file — `hub voice transcribe --remove <file>` (it is deleted after transcription) — and go "
      + "through it by the same timecodes. When done, delete all the parts.",
    full_text: "The recording is long, the message has only its beginning: every phrase with its frame marks is in `{path}`. "
      + "Read the file first, then delete it.",
    video_parts: "The screen video is saved in parts (in order, join them byte for byte into one .webm): {paths}. "
      + "When done, delete all the parts.",
    video_one: "The screen video is saved: `{path}`. When done, delete the file.",
  },
  ru: {
    trash: "Удалить запись, не отправлять",
    rec_trash: "Удалить запись",
    draw_release: "правый клик отпускает",
    say_idle: "Записать экран и голос. Запись начнётся через 3 секунды после выбора экрана",
    say_busy: "Запись уже идёт в другом чате",
    say_count: "Запись через {n}",
    say_rec: "Остановить и отправить",
    say_work: "Расшифровываю и отправляю…",
    transcribing: "◌ Расшифровка {done}/{all}",
    tab_work: "◌ {done}/{all} · расшифровка",
    sending: "Отправляю кадры и видео в чат…",
    screen_failed: "Не удалось включить запись экрана: {err}",
    no_mic: "Нет доступа к микрофону, пишу только экран",
    tab_title: "● {time} · запись",
    tab_title_warn: "⚠ {time} · слова не распознаются, звук пишется",
    voice_warn: "Слова не распознаются, но звук пишется. Можно продолжать",
    voice_wait: "Слова пока не распознаются, повторю через {n} с. Запись сохранена",
    send_now: "Отправить сейчас",
    still_sending: "Прошлая запись ещё отправляется",
    discarded: "Запись в корзине, агенту ничего не ушло. Хранится сутки",
    undo: "Отменить",
    undo_gone: "Записи в корзине уже нет",
    empty_rec: "в записи нет ни голоса, ни кадров",
    audio_failed: "звук не загрузился ({err})",
    video_failed: "видео экрана не загрузилось ({err})",
    not_sent: "Не отправилось: {err}. Запись осталась в браузере, отправлю снова, когда откроете этот чат",
    hub_down: "Хаб не отвечает, повторю через {n} с. Запись сохранена в браузере",
    hub_refused: "хаб не принял",
    resuming: "Досылаю запись {len}, прерванную перезапуском",
    undelivered: "Есть недоставленный видео-фидбэк ({list}). Отправлю, когда откроете этот чат",
    sent: "Отправлено: {parts}",
    sent_plain: "Отправлено",
    words_none: "Слова не распознались",
    words_some: "Часть слов не распозналась",
    audio_went: "звук ушёл целиком",
    audio_lost: "звук приложить не удалось",
    phrase_forms: ["фраза", "фразы", "фраз"],
    frame_forms: ["кадр", "кадра", "кадров"],
    draw_bar: "Рисование на экране",
    draw_move: "Переместить",
    draw_grip: "Переместить островок",
    draw_pencil: "Карандаш",
    draw_rect: "Прямоугольник",
    draw_oval: "Овал",
    draw_line: "Линия",
    draw_color: "Цвет пера",
    draw_color_now: "Цвет пера: {name}",
    draw_colors: "Цвета",
    draw_sv: "Насыщенность и яркость",
    draw_hue: "Оттенок",
    draw_hex: "Hex",
    color_red: "Красный",
    color_orange: "Оранжевый",
    color_yellow: "Жёлтый",
    color_green: "Зелёный",
    color_blue: "Синий",
    color_violet: "Фиолетовый",
    color_black: "Чёрный",
    color_white: "Белый",
    color_custom: "Свой",
    draw_close: "Закрыть рисование",
    draw_pip: "Поверх всех окон",
    draw_min: "Свернуть",
    draw_expand: "Развернуть",
    draw_back: "Вернуть на страницу",
    draw_paused: "Вкладка хаба не на экране: рисование на паузе, вернись на неё",
    draw_fs: "На весь экран",
    draw_fs_exit: "Выйти из полноэкранного режима",
    rec_stop: "Остановить запись",
    rec_stop_now: "Остановить запись, {time}",
    draw_open: "Открыть инструменты рисования",
    tag_mg: "Анимация из Motion Gallery",
    tag_close: "Закрыть Motion Gallery",
    tag_search: "Найти анимацию",
    tag_none: "Ничего не найдено",
    tag_count_forms: ["анимация", "анимации", "анимаций"],
    tag_foot: "Метка встанет на {t} записи",
    tag_undo: "Отменить",
    tag_line: "Motion Gallery: {title} ({id})",
    tags_note: "Теги анимаций: в эти моменты видео я указал анимацию из Motion Gallery, её нужно вставить в это место. "
      + "id это slug в каталоге Motion Gallery.",
    draw_note: "Во время записи я рисовал на экране (карандаш, линии, фигуры); пометки в кадрах это мои указания.",
    head: "Видео-фидбэк, {len}. {video}, ниже мои слова по фразам и кадры экрана в эти моменты. "
      + "Собери из этого мой фидбэк по пунктам: что не так и что я хочу.",
    head_video: "Видео экрана — путь внизу",
    head_novideo: "Видео не сохранилось",
    said: "«{text}»",
    unclear: "(неразборчиво)",
    unheard: "(не распознано)",
    no_answer: "хаб не ответил",
    failed_audio: "«(не распознано)» значит, что отказал сервис распознавания, а не что я говорил непонятно. Причина: {reason}. "
      + "Звук записи приложен целиком: `{path}`. Получи слова командой `hub voice transcribe \"{path}\"` и разбери по тем же "
      + "таймкодам. Разобрал, удали файл.",
    failed_parts: "«(не распознано)» значит, что отказал сервис распознавания, а не что я говорил непонятно. Причина: {reason}. "
      + "Звук записи приложен целиком, частями (по порядку, склей байт в байт в один .webm): {paths}. "
      + "Получи слова командой `hub voice transcribe <файл>` и разбери по тем же таймкодам. Разобрал, удали все части.",
    failed_noaudio: "«(не распознано)» значит, что отказал сервис распознавания, а не что я говорил непонятно. Причина: {reason}. "
      + "Звук приложить не удалось.",
    no_text: "(без расшифровки)",
    no_voice: "Голоса в записи нет, только кадры.",
    voice_off_frames: "Расшифровка голоса в хабе не настроена, есть только кадры.",
    voice_off_phrases: "Расшифровка голоса в хабе не настроена, фразы без текста.",
    archive_one: "архив",
    archive_many: "архивы",
    archive: "Все {frames} записи (каждые полсекунды; имя — таймкод ч-мм-сс.д, десятые секунды) — "
      + "{kind} {paths}. Распакуй во временную папку (`python -m zipfile -e <архив> <папка>`), смотри кадры на отрезке "
      + "каждой фразы и между ними — там указания, которых нет в картинках выше. Разобрал — удали архив и папку.",
    cut: "Запись оборвалась: страница закрылась или обновилась посреди неё, договорённое после последней фразы есть только в звуке.",
    audio_cut: "Звук записи сохранён: `{path}`. Расшифруй его — `hub voice transcribe --remove \"{path}\"` "
      + "(файл удалится после расшифровки) — и разбери по тем же таймкодам.",
    audio_nophrases: "Текста фраз нет, звук записи сохранён: `{path}`. Расшифруй его — "
      + "`hub voice transcribe --remove \"{path}\"` (файл удалится после расшифровки) — и разбери по тем же таймкодам.",
    audio_parts: "Звук записи сохранён частями (по порядку, склей байт в байт в один .webm): {paths}. Расшифруй склеенный файл — "
      + "`hub voice transcribe --remove <файл>` (удалится после расшифровки) — и разбери по тем же таймкодам. Разобрал — удали все части.",
    full_text: "Запись длинная, в сообщении только её начало: все фразы с метками кадров — в `{path}`. Сначала прочти файл, потом удали его.",
    video_parts: "Видео экрана сохранено частями (по порядку, склей байт в байт в один .webm): {paths}. Разобрал — удали все части.",
    video_one: "Видео экрана сохранено: `{path}`. Разобрал — удали файл.",
  },
};

export const langOf = (lang) => (Object.hasOwn(STR, lang) ? lang : "en");

// tr(lang, key, vars): the string for the language (en when there is none), `{name}` replaced from vars
export function tr(lang, key, vars) {
  const r = STR[langOf(lang)][key] ?? STR.en[key] ?? key;
  if (typeof r !== "string") return r;   // a list of word forms
  // one pass: a value that itself contains "{x}" (a phrase, a path) is never substituted again
  return r.replace(/\{(\w+)\}/g, (m, n) => (vars && Object.hasOwn(vars, n) ? String(vars[n]) : m));
}
