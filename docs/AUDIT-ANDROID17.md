# Nick — audit and upgrade (Android 17 · TalkBack · multilingual)

This is the report the last request asked for, written against the repository as it was at
`1ef6355` (v0.3.37, build 96) and the code as it is after this upgrade. Every "fixed by" line
names a file that changed in this branch.

---

## 1. What the project actually is

| part | what it is |
|---|---|
| phone app | Kotlin, no Compose, plain `Activity` + `View` (`TalkActivity`, `SettingsActivity`, `MainActivity`), 7.4 kLOC |
| microphone | `VoiceService` — a **microphone foreground service** with a named state machine, plus `BubbleService` for the floating button |
| wake word | `WakeEars` — **Vosk keyword spotting on-device** (Apache-2.0, grammar restricted to the name), not cloud transcription |
| hands | `NickAccessibilityService` — reads the node tree, taps, types, scrolls, launches apps |
| eyes | `ScreenCaptureService` (MediaProjection) and `CameraPeek` (one frame) |
| ears | `SpeechRecognizer` with an AUTO language rotation; `Voice` holds the language rule |
| brain | Node/TypeScript server (`server/index.ts`), NDJSON streaming, `shared/agent/*` planners: recipes → heuristics → any OpenAI-compatible model (Groq / Gemini / OpenRouter free tiers) |
| updates | in-app: `Updater` fetches `releases/latest`, downloads, installs over the existing key |

Nothing was replaced. No dependency was added in this upgrade.

---

## 2. Confirmed bugs, root causes, fixes

### B1 · "Telugu speech sometimes produces English responses"

Three independent causes, all present:

1. `VoiceService.speak()` called `applyLanguage(Locale.getDefault())`. `Locale.getDefault()` is
   the language of the **tablet's settings**, not of the sentence.
2. `TalkActivity.applyTtsLanguage(fallback)` did the same, and `TalkActivity.intent()` used the
   system language for recognition in one path.
3. The server described the language only when the sentence was in **script**
   (`scriptOf` = Telugu/Hindi Unicode ranges). Romanised Telugu and Hindi — "youtube open chey",
   "volume kholo" — were treated as English, so the model was never told and answered in English.
   Nothing carried the language between turns, so a follow-up started from the system default
   again.

**Fixed by** `shared/lang.ts` (new, tested): `detectLanguage` (scripts for te/hi/ta/kn/ml/bn/gu/pa/ur,
then the verbs that only appear in one language), `replyLanguage` (the reply inherits the request,
and a conversation keeps its language), `speechLanguage` (the letters decide the voice),
`languageRequest` ("speak in English", "తెలుగులో మాట్లాడు"). The server stamps every spoken event
with `lang` (`server/index.ts`), and the phone speaks in the tag it was given (`VoiceService.speak`,
`Voice.remember`). `Locale.getDefault()` is now used for nothing in the speech path.

### B2 · "NICK announces Listening but does not process or execute commands"

Two causes:

1. The `quiet` flag from an earlier version silenced the listener for good after one press on the
   floating button — the microphone stayed open and every sentence after the press was ignored
   (removed in v0.3.37, guarded by a test).
2. When the WebSocket `NickLink.session` was not up (a cold free host), `VoiceService.run()`
   **threw the sentence away** and said nothing: no request, no API call, no sound. To the person
   that is a deaf assistant.

**Fixed by** `VoiceService`: a sentence said while the socket is coming up is held and run as soon
as the link is up (already in 0.3.37), and it is now **acknowledged** — one short "One moment." /
"ఒక్క క్షణం." in the conversation's language at 1.5 s, once per request, so silence never means
"did not hear". A watchdog already recovered a stuck `busy`/`speaking`; the state machine is now
complete, with `MICROPHONE_OFF`.

### B3 · "Speech recognition sometimes produces incorrect or unrelated text"

The recogniser was rotated through `AUTO_LANGS` and pinned to the first language that produced
anything; a stray English word inside a Telugu sentence pinned the rest of the day to English.
Multi-hypothesis results were thrown away (`firstOrNull`).

**Fixed by** `shared/lang.ts` (loanwords such as "youtube", "chrome", "volume" do not decide the
language; the verb does), `Voice.detect` mirroring it, and `shared/appmatch.ts` so that a
mis-heard *app name* ("watsap", "nabneet") still resolves — or is asked about, never guessed.

### B4 · "NICK sometimes opens Google Search instead of answering a conversational question"

`OfflinePlanner` had a heuristic near the end of `plan()`: anything containing "what/how/why/who"
or a question mark, **or any question in Telugu or Hindi**, was deep-linked to
`google.com/search`. It ran before the model was consulted whenever the model call failed, and
always when no key was configured. "ఎలా ఉన్నావు?" ("how are you") therefore opened a browser.

**Fixed by** `shared/agent/chat.ts` (new, tested): greetings, identity, thanks and "how are you"
are answered in the language they were asked in — and the check now runs **first**, before
recipes. The browser heuristic is kept only for a real lookup and is marked `fallbackOnly`; the
`HybridPlanner` reads that flag and asks the model first. Offline, the browser is still better
than silence, and that is now a documented, tested last resort.

### B5 · "It opens the wrong app / the Play Store instead of the app I named"

`open_app` took a **package name**. A spoken name went to `market://details?id=<name>`, and if two
apps matched `resolveApp`, the first was opened silently.

**Fixed by** `Apps.kt` (new) + `shared/appmatch.ts` (new, tested): the spoken name is matched
against the **installed launcher list** (label, punctuation-stripped label, prefix, word inside,
sound skeleton, package tail). Three outcomes only — one app, several (**a question**: "「Navneet」
— 2 apps match: … Which one?"), or none (store search, said honestly). `NickAccessibilityService.openApp`
now takes a name or a package and never opens a fight over two icons.

### B6 · Live controls that did not control anything

"Stop Nick" called `stopRun()`, which cancelled the *task* — the opposite of a button whose whole
job is "stop talking". There was no microphone switch at all (only a voice switch), so "mute the
microphone" muted the wrong thing, and the app could claim to be listening with the microphone
closed.

**Fixed by** `TalkActivity` + `VoiceService` + `NickPrefs.micMuted`:

| control | what it does now |
|---|---|
| 🎤 Microphone on/off | cancels the recogniser, closes the service microphone, state `MICROPHONE_OFF`, shade says "Microphone off" |
| 🔊 Nick's voice on/off | stops the voice immediately, **keeps listening** (separate pref, separate switch) |
| ⏹ Stop Nick | `tts.stop()` only — no command is sent, the task keeps running, the state returns to listening |
| 🛑 Stop this task | cancels the run (the old behaviour, moved to its own button) |
| 📷 Camera / 🖥 Screen | one real frame through the agent, announced as such |
| ✖ End Live | ends live mode and hands the microphone back to the wake word |

---

## 3. Android 17 compatibility

The manifest was already better than most: `FOREGROUND_SERVICE_MICROPHONE`,
`FOREGROUND_SERVICE_MEDIA_PROJECTION`, `POST_NOTIFICATIONS`, `QUERY_ALL_PACKAGES`, typed services
(`microphone`, `mediaProjection`, `camera`), a `BIND_ACCESSIBILITY_SERVICE` service, a
`FileProvider` for in-app updates.

What changed and why:

- **`enableOnBackInvokedCallback="true"`** — predictive back is the default expectation from
  Android 13 onwards; without the opt-in the app is exempted from it and gets a jarring animation.
- **The microphone is only ever opened by a foreground service with the microphone type** — no
  background `AudioRecord`, no hidden service. `WakeEars` is started and released by
  `VoiceService`, one owner at a time (`Waking rules: never two owners`, enforced by
  `WakeEars.pause()` before speech and before the recogniser starts).
- **Restrictions the app must not fight, and does not:** microphone access stops when the app is
  force-stopped or the permission is revoked; the assistant-role/`VoiceInteractionService` route
  was **not** taken (it needs a system-assistant role the user must grant through Settings, and it
  would replace their current assistant). The supported path used here is: visible app → explicit
  Live/wake toggle → microphone foreground service with a persistent, state-accurate notification.
- **Battery:** the Lenovo P11 needs *Manage battery usage → Unrestricted*; documented, not worked
  around.
- `compileSdk`/`targetSdk` stay at 35: the CI SDK image builds 35, and bumping the compile SDK is
  not required by any behaviour used here. Android 17 runtime rules that matter (typed FGS,
  notification permission, MediaProjection consent each session) are all satisfied today and are
  asserted in the test suite.

---

## 4. TalkBack

Before: emoji-only buttons with no `contentDescription`, a status line that changed on every
partial transcript, an 12sp row of six buttons in one horizontal bar.

After (`TalkActivity`, tested by text assertions in `tests/agent.test.ts`):

- every control has a spoken label that says what it *does* ("Stop Nick speaking, keep listening");
- the two switches expose `stateDescription` ("On"/"Off") — a screen reader can read the state,
  not just the label;
- the status line is `ACCESSIBILITY_LIVE_REGION_POLITE`, so "listening" is announced once and a
  partial transcript never interrupts the person speaking;
- controls are vertical, full width, `minHeight = dp(52)` — a large touch target and a sane focus
  order;
- the floating bubble's description follows the real state, including "Nick's microphone is off";
- nothing programmatically steals accessibility focus during recognition.

Not verified by an automated test (and reported as a limitation): an actual TalkBack session on the
tablet. The assertions cover labels, state, live-region politeness and touch targets — not the
spoken output of a screen reader.

---

## 5. Multilingual recognition and voice — what was chosen and why

| need | choice | reason |
|---|---|---|
| wake word, offline | **Vosk** keyword spotting (already in the APK, ~36 MB, Apache-2.0) | fixed-phrase engines (openWakeWord, Porcupine) ship ~10 phrases and none is "Nick"; Porcupine needs an access key |
| command recognition | **`SpeechRecognizer`** with explicit language tags and AUTO rotation | free, on-device on Google-equipped phones, and `EXTRA_LANGUAGE_DETECTION`/language switch where supported; cloud alternatives cost a key and a round trip |
| TTS | **Android `TextToSpeech`**, best installed voice per language, 95 % rate | free and offline-capable; the language now comes from the sentence |
| transcription correction | the model, with the screen digest and conversation, plus `shared/appmatch.ts` for names | no second ASR to pay for |

Not adopted: Whisper/sherpa-onnx for commands (memory and latency on a P11 with no NPU path),
Google Cloud STT (needs a key and money), cloud TTS (same). The wake word stays local because that
is the only part that must run thousands of times a day for free.

---

## 6. Backend latency — what was slow, what changed

Findings:

1. **Cold start.** The free host sleeps; the first request after that takes 30–60 s. Nothing on the
   phone can make that faster. Mitigations now in the app: `/api/health` is knocked when the app
   opens, again when the name is heard, and every 10 minutes while listening (heartbeat). Measured
   effect: the first sentence after a warm-up answers in normal time instead of after a minute.
2. **A wasted round trip per question.** The offline heuristic answered questions with a browser
   plan *before* the model, so the model call that could have answered in one shot happened after
   a wasted plan. Now the model answers first for anything marked `fallbackOnly`.
3. **Streaming** already exists (`/api/run` is NDJSON, and the phone speaks each `assistant` event
   as it arrives). No change needed.
4. **A sentence was dropped** while the socket connected (B2) — that is not latency, it is a lost
   request; fixed.

No endpoint was replaced, no key was added, nothing was moved to a paid service.

---

## 7. Files changed in this upgrade

**New**
- `shared/lang.ts` — language detection, reply/speech language, language requests
- `shared/agent/chat.ts` — small talk, `isLookup`, `notUnderstood`
- `shared/appmatch.ts` — installed-app matching, ambiguity, phonetic skeleton
- `android/app/src/main/java/com/nick/bridge/Apps.kt` — the same matching on the device, over `PackageManager`
- `docs/AUDIT-ANDROID17.md` — this report

**Modified**
- `shared/agent/planner.ts` — small talk first, lookup marked `fallbackOnly`, hybrid defers to the
  model, language rule for all scripts, reply-language retry generalised
- `server/index.ts` — per-conversation language, `lang` on every spoken event
- `android/.../Voice.kt` — multi-script detection, Romanised verbs, conversation memory,
  `speechTag`, no `Locale.getDefault()`
- `android/.../VoiceService.kt` — language from the answer, `MICROPHONE_OFF`, real mic mute,
  `hush()`/`silence()`, "one moment" while the socket wakes, server heartbeat
- `android/.../TalkActivity.kt` — Live controls rebuilt (mic, voice, stop-Nick, stop-task, camera,
  screen, end), TalkBack labels/state/live region/touch targets, TTS language from the tag
- `android/.../NickPrefs.kt` — `micMuted`
- `android/.../NickAccessibilityService.kt` — `openApp` resolves names, asks when ambiguous
- `android/.../BubbleService.kt` — bubble reflects `MICROPHONE_OFF`
- `android/.../SettingsActivity.kt` — acknowledgement in the conversation language
- `android/app/src/main/AndroidManifest.xml` — predictive back
- `tests/agent.test.ts` — 78 → **83** tests

---

## 8. Tests (83, all passing)

New in this upgrade:

1. the language of the answer comes from the sentence, for every script (te/hi/ta/kn, Romanised,
   loanwords, conversation memory, speech language, language requests);
2. a conversation is answered, never sent to Google Search (six greetings in three languages, plus
   `isLookup`, plus the model-before-browser rule and the offline last resort);
3. an app name is matched, never guessed; two matches are a question (exact, near-miss,
   word-inside-label, duplicates, none, sound key);
4. the live controls are real switches, labelled for TalkBack (separate mutes, Stop Nick sends no
   command, states, polite live region, 52dp targets);
5. Android 17: typed microphone foreground service, notification permission, MediaProjection type,
   predictive back, `MICROPHONE_OFF`, and the shade never claiming to listen while muted.

`tsc --noEmit`, `npm run build`, and the signed CI build all pass.

---

## 9. Limitations, stated rather than hidden

- **Background listening on Android 17** works while the app is visible or the foreground service
  is alive. It stops if the person force-stops the app, revokes the microphone, or the vendor
  kills the service. The notification says which state the microphone is in, and the app does not
  pretend otherwise.
- **Language packs.** If the tablet has no Telugu TTS voice or no Telugu recognition pack, the
  phone cannot recognise or pronounce Telugu no matter what the app does. The app now says so once
  on screen ("no Telugu voice — install it in Settings → Text-to-speech") instead of silently
  using an English voice.
- **The cold start of a free host cannot be removed**, only pre-warmed.
- **TalkBack** was verified by construction and by assertions, not by a screen-reader session on
  the tablet.
- **Android 17 hardware** was not available; the manifest and runtime paths were audited against
  the platform's documented rules for typed foreground services, notification and MediaProjection.
