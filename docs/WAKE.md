# The ears: how "Nick" is heard, and why this engine

## The request

> "install openWakeWord library … use openWakeWord library to wake up the voice assistant"

openWakeWord was the first thing examined, and it is the right *idea* — an offline,
Apache-2.0 wake-word engine with no key and no cloud. It cannot be the answer here, for one
concrete reason:

**openWakeWord is a classifier, one trained model per phrase.** It ships
`alexa`, `hey_jarvis`, `hey_mycroft`, `hey_rhasspy`, `weather` and `timer`. There is no
`nick` model, and openWakeWord's own documentation is explicit that a new phrase means
training a new model from thousands of recordings of that phrase in many voices and
accents. Shipping `hey_jarvis` and calling it Nick would be a lie that fails on the first
try.

So the engine has to be one that can hear **any** word, including a name that exists only
in the user's mouth. There are two open, offline families that can:

| family | can hear "Nick"? | notes |
|---|---|---|
| wake-word classifiers (openWakeWord, Precise, Porcupine) | no, unless trained / paid key | Porcupine's custom keywords need a paid plan and an access key |
| **keyword spotting** (acoustic model + restricted grammar) | **yes** — the keyword is text | what this app uses |

## What is in the app

**Vosk** (`com.alphacephei:vosk-android`, Apache-2.0) with the Indian-English small model
`vosk-model-small-en-in-0.4` (Apache-2.0, ~36 MB), bundled inside the APK.

The search is restricted to the sounds of the name:

```kotlin
["nick", "[unk]"]
```

* **One word.** `nike`, `nicky`, `nik`, `nikki`, `hey nick`, `ok nick` were removed in 0.3.40.
  The user's instruction is exact: only "Nick" activates, and "hey nick" / "ok nick" / "nik" /
  "nike" are *not* accepted. A grammar entry is a word the decoder is allowed to hear, so the
  only way to promise that is a grammar of one. The refusal is deliberate, not a regression.
* `[unk]` is not optional. Without it, any speech outside the grammar wedges Vosk's search
  and the recogniser stops answering — the classic "it worked, then went deaf".

With a one-word vocabulary the search space is a few dozen states instead of tens of thousands:
it costs a fraction of a core, it rejects a television instead of transcribing it, and it needs
no network at all.

## What changed in 0.3.40: the root cause of "it answers Yes, Okay, Hello"

Two defects, both in the *matcher*, not in the engine:

1. **The net was thirty words wide.** `VoiceService.hasWakeWord` was a regular expression
   containing `nick|nic|nik|nike|knick|nicky|nikki|nikon|sainik|hennak|nikhil…` with an
   **optional** `hey|hay|hi|hello|ok|okay` prefix, matched against the first three words of any
   sentence. Every one of those spellings existed to forgive a recogniser, and each one made it
   easier for ordinary speech to count as his name.
2. **The window executed everything.** For 45 seconds after a wake (or a reply) every transcript
   was treated as a command. A television, a conversation across the room, or the word "yes"
   inside that window went to the phone as an instruction. `wakeRequired` defaults to true, so
   this window — not a setting — was the leak.

The fix is one decision function, `WakeWord.judge` in Kotlin and `shared/wake.ts` on the server
(the tested copy; `tests/agent.test.ts` exercises it case by case):

| heard | verdict | why |
|---|---|---|
| `Nick` | **wake** | the name, alone → one acknowledgement, then command capture |
| `Nick, open YouTube` | **wake + command** | the name is not the command; the rest is executed once |
| `open YouTube` (window open) | **command** | a follow-up needs no second name |
| `Yes` / `Okay` / `Hello` / `Thanks` | **ignore** | a filler word is never a wake and never a request |
| `he said open the door` (window open) | **ignore** | television dialogue is not addressed to Nick |
| `Hey Nick`, `OK Nick`, `Nik`, `Nike` | **ignore** | refused by instruction; recorded with the reason |
| `Yes, listening.` | **ignore** | Nick's own acknowledgement |
| `yes` / `no` while a question is open | **answer** | answered, never executed |

Rules: the name must be the **first** token (or the same name in Telugu/Hindi/Tamil/Kannada/
Malayalam/Bengali script); a filler word is never a command; inside the window a sentence needs a
verb, a question, or at least three non-filler words; the conversation window is 30 s.

### Exact matching with an acoustic engine — the honest limitation

Vosk is not an exact string matcher; it is an acoustic model with a grammar. Four gates make
"Nick only" enforceable in practice:

1. **grammar of one** — the decoder may return `nick` or `[unk]`, nothing else;
2. **final results only** — a partial hypothesis is traced, never obeyed (partials were how a
   half-decoded syllable fired the wake word);
3. **confidence** — `setWords(true)` and `conf ≥ 0.80` on a single-word result;
4. **loudness** — the batch's RMS must exceed 0.02 of full scale, so a fan, a hum or a distant
   room cannot be the name.

Residual risk stated plainly: a clear, loud "nike"/"nik" *spoken* by a person in the room is
still acoustically close to "nick" and Vosk may return `nick` with high confidence. No offline
grammar engine can separate two near-homophones; a purpose-trained trigger model (openWakeWord
with a `nick` model, or Porcupine with a `.ppn`) is the only real answer, and both need either a
training run or a paid AccessKey — neither is available here, and no key may be invented. The
native-script spellings of the name are only reachable through the cloud recogniser path, because
the on-device grammar is the English word.

## Why this fixes "Nick Nick Nick does nothing"

The previous wake word ran on `SpeechRecognizer`, which is a **bound service**:

* the binder goes stale — Google's engine drops the connection after a session, and the
  reused instance then answers every `startListening()` with `ERROR_CLIENT` in ~6 ms,
  silently, until the app restarts;
* it needs the network for most languages;
* it is a request per second to Google to hear nothing.

The on-device spotter is an object this app creates, destroys and restarts on its own
schedule. It cannot go stale because nothing outlives a single listening session, and
`WakeEars.pause()` / `start()` are called on every state change.

## Who owns the microphone

Exactly one owner, always. The invariant, in order:

1. **Idle** — `WakeEars` owns the microphone (`AudioRecord`, `VOICE_RECOGNITION` source, so
   the platform's echo cancellation and noise suppression apply).
2. **The name is heard** — `WakeEars` stops itself, *then* the conversation window opens,
   *then* the recogniser starts. Two owners is how a microphone goes silent.
3. **Speaking** — `WakeEars.pause()` before the first syllable; the recogniser never runs
   while Nick is talking, so he cannot hear himself as the next command.
4. **Window closes** (Settings → Voice → Conversation window) — the recogniser is destroyed
   and the spotter takes the microphone back. This is the battery hand-back.

## Failure is spoken, not hidden

* No model in the build → the app uses the recogniser path and Settings says so.
* Model fails to load → `WakeEars.diag` carries the reason, Diagnostics prints it, and the
  old path keeps working.
* Microphone will not open → `the microphone would not open`, in the notification.
* Grammar mode refused by a model → falls back to an unrestricted recogniser and says so.

## Licence and cost

| item | licence | cost |
|---|---|---|
| vosk-android | Apache-2.0 | none |
| vosk-model-small-en-in-0.4 | Apache-2.0 | none |
| the model file | not in git — fetched once per build in CI, packed into the APK | none |

No key, no account, no quota, no network. The model is copied out of the APK into the app's
private storage on first use, with a version marker written **last**, so an interrupted
copy is redone instead of being mistaken for a bad model.

## The engine after this build (0.3.23) — and the honest answer about sherpa-onnx

Asked again for the best free engine, so the comparison was redone properly:

| engine | licence | hears "Nick" | size | verdict |
|---|---|---|---|---|
| **sherpa-onnx KWS** | Apache-2.0 | yes, open vocabulary | ~4 MB int8 | the best engine for continuous listening |
| openWakeWord | Apache-2.0 code, **pretrained models CC-BY-NC-SA** | fixed phrases only | ~1 MB | needs a training run per phrase |
| Porcupine | no longer free for custom words | yes | small | licensing fails the requirement |
| Vosk grammar mode | Apache-2.0 | yes | ~36 MB | what ships today |

**Why sherpa-onnx is not in this build.** Its Android KWS sample does not consume a Maven
artifact — the demo project carries the JNI wrapper sources and the `.so` files inside the
project, and the model's keywords must be BPE-tokenised with the model's own
`tokens.txt` (`▁N IC K`) at build time. Doing that blind, without a device to hear the
result, risks turning a working wake word into a silent one — which is the exact failure
being fixed. It is the next change, and it will be one change, on its own, with the Vosk
path kept underneath it as the fallback until the new engine has been heard on this phone.

## Lifecycle after this build

```
STARTING (service up, microphone opening)
   → IDLE_LISTENING (on-device spotter owns the mic)
   → WAKE_WORD_DETECTED (spotter stops, window opens)
   → ACTIVATION_RESPONSE ("Yes, listening." / "చెప్పండి, వింటున్నాను." — once per wake)
   → COMMAND_LISTENING → COMMAND_PROCESSING → ACTION_EXECUTING
   → SPEAKING_RESPONSE → WAITING_FOR_NEXT_COMMAND → … → IDLE_WAKE_LISTENING
                                              ↘ ERROR_RECOVERY → re-arm
```

Three guards make "silent and dead" unreachable:

1. six seconds without a ready on-device model hands the microphone to the phone's own
   speech service, and the notification says so;
2. the watchdog re-arms anything that is neither hearing nor speaking after ten seconds;
3. a late model load can never open a second microphone behind the recogniser.

---

## The failure that mattered: Live mode owned the microphone (v0.3.39)

**Symptom.** Open Nick, press Live, switch to Instagram, say "Nick" — nothing. The screen had
said Listening.

**Root cause, in one line.** `TalkActivity.setLive(true)` did this:

```kotlin
NickPrefs.setListening(this, false)
stopService(Intent(this, VoiceService::class.java))   // the service that owns the wake word
startListening()                                       // the ACTIVITY's own recogniser
```

An `Activity` holds the microphone only while it is in front. The moment another app came
forward, the platform tore that recogniser down, and the service that could have kept the wake
word alive had already been stopped. So in Instagram, Chrome, YouTube, the lock screen — there
was **no microphone owner at all**, while the UI still said Listening. The notification was not
lying about a state; it was describing a service that had been deliberately stopped.

**Fix.** One microphone, one owner, and the owner is the service:

- `setLive(true)` now starts `VoiceService` and sets `NickPrefs.listening` — it never opens a
  recogniser of its own, and never stops the service.
- The buttons on the Live bar are remote controls for the service (`VoiceService.listenOnce`,
  `setMicMuted`, `setVoiceMuted`, `silence`).
- The status line is a *report*: it prints `VoiceService.state` and `Wake.summary()` once a
  second, so "listening" can only appear when the state says so.

### The rest of the pipeline, traced

```
WakeEars (Vosk, on-device, grammar "nick|nike|nik|nicky|knick")
  → AudioRecord(VOICE_RECOGNITION, 16 kHz mono, 200 ms frames)   ← reopened on failure, counted
  → Wake.frame()  (frames/second is the proof the microphone is live)
  → hasWakeWord()                                                 ← first three words only
  → VoiceService.onWakeWord()                                     ← the only door to a conversation
  → acknowledgeNow()  ("చెప్పండి, వింటున్నాను." — local TTS, no network)
  → 200 ms → command recogniser takes the microphone (SpeechRecognizer)
  → transcript ("Chrome ఓపెన్ చేయి")  → /api/run → accessibility action → verified result → speech
  → conversation window stays open for follow-ups (45 s) → then back to the wake word
```

### Verification, on the tablet

1. Settings → **Run diagnostics**. The panel prints: `live mode`, the microphone state, and
   `wake: detections … · frames … · first frame … · ack …ms`, followed by the last 14
   transitions.
2. Leave the app in **Instagram** and pull the notification shade down: the sub-text carries the
   same numbers. If `frames` is not growing, the microphone is not open; if it is growing and
   `detections` stays 0, the engine is hearing but not matching — say the name closer to the
   tablet and check `engine heard: "…"` in the trace.
3. With a cable: `adb logcat -s NickWake` prints the same story with timestamps.

### What needs an account, and what does not

Porcupine was evaluated as requested and is **not** integrated, because its custom keyword
("Nick", a one-word `.ppn`) requires a Picovoice **AccessKey** and a model generated in their
console from the owner's account. No key exists in this repository and none may be fabricated.
Vosk keyword spotting is the engine that works with no key, no account, no network and no
quota, and it hears any word rather than one pre-trained phrase. If an AccessKey is supplied
later, `WakeEars` is the single seam to swap: one `start()`, one callback.

---

## 0.3.40: the sequence, the state machine, and the microphone

### The conversation, in order

```
person: "Nick"
  → WakeEars final result, one word, conf ≥ 0.80, room loud enough
  → VoiceService.onWakeWord()  →  WAKE_WORD_DETECTED  →  Wake.accepted("the name, alone")
  → 1.5 s duplicate guard (one detection, not two)
  → acknowledgeNow()  →  ACTIVATION_RESPONSE  →  "Yes, listening."   (local TTS, no network)
  → 3 s lastAckAt guard, so the transcript of that word cannot acknowledge twice
  → 200 ms after speech *starts*, VoiceService.listenOnce() takes the microphone
  → COMMAND_LISTENING  →  "open YouTube"  →  WakeWord.judge → Command
  → COMMAND_PROCESSING → app resolved and launched by package + launcher intent
  → SPEAKING_RESPONSE → WAITING_FOR_NEXT_COMMAND (30 s window) → IDLE_LISTENING
```

Nothing is captured before the acknowledgement starts: the spotter has released the microphone
(`WakeEars.pause()`), and the recogniser is armed only after the acknowledgement is handed to the
speech engine. The arming delay is 200 ms rather than a full second so the first syllable of the
command is not lost; the ack itself is a single clause.

### The state machine

| state | who owns the microphone | what it must not do |
|---|---|---|
| `STOPPED` | nobody | show "Listening" |
| `STARTING` | service, opening | claim to hear |
| `IDLE_LISTENING` | `WakeEars` (`AudioRecord`) | execute a transcript |
| `WAKE_WORD_DETECTED` | release in progress | accept a second detection |
| `ACKNOWLEDGING` / `ACTIVATION_RESPONSE` | TTS | capture its own voice |
| `COMMAND_LISTENING` | the recogniser | run the wake word as a command |
| `COMMAND_PROCESSING` | none | start a second run |
| `ACTION_EXECUTING` | none | restart the spotter mid-action |
| `SPEAKING_RESPONSE` | TTS | listen to itself |
| `WAITING_FOR_NEXT_COMMAND` | the recogniser | outlive the 30 s window |
| `RECOVERING` / `ERROR_RECOVERY` | spotter | lie about the reason |
| `MICROPHONE_OFF` | nobody | anything with the mic |

Guards that make duplicates unreachable: `lastDetection` (2 s, `WakeEars`), `lastAckAt` (3 s),
`delivered` (one transcript per listening session), `busy` (one command at a time), stale-callback
checks (`if (!keepListening || recognizer == null) return`) on `onResults`/`onError`/
`onPartialResults`.

### Battery, and the diagnostics that are allowed to cost something

* The local loop does **one thing per 200 ms batch**: `acceptWaveForm`. No transcription of the
  room, no network, no per-batch logging.
* Rejections are **counted** every time but **logged** at most once a second or when the reason
  changes (`Wake.rejected`). Partials are logged at most every 2 s.
* The spotter is paused while Nick speaks and while a command executes — the two moments when
  listening is pure waste.
* Recovery only when it is provable: `Wake.silentFor() > 6 s` while the loop claims to be
  running. A microphone that was opened and never delivered is caught by the same rule.
* "Listening" in the shade and the bubble requires `Wake.alive()` — a batch within the last 3 s.
  Otherwise the text is `Starting the microphone…`.

Diagnostics (Settings → Run diagnostics, the notification sub-text, `adb logcat -s NickWake`):

```
wake: detections N · rejected N · frames N (Ns audio) · last frame Ns ago · ack Nms · restarts N · last <reason>
```

`frames` is audio batches, so `frames × 0.2` is how much audio the engine processed — the honest
cost figure for the loop.

---

# 0.3.41: the phrase is "Nivaro", and the command that was never captured

## 1. The command capture failure — the actual pipeline trace

The report: *"it repeatedly announces Listening, I say the wake phrase, it answers, I say the
command, it ignores me."* The phrase was fine. The microphone was fine. **Nothing was ever asked
to capture the command.** Here is the old path, step by step, from the code as it shipped in
0.3.40:

| # | what happened | where |
|---|---|---|
| 1 | the spotter hears the phrase → `onWakeWord()` | `VoiceService.kt` |
| 2 | window opens, `acknowledgeNow()` → `speak("Yes, listening.")` → `speaking = true` | `acknowledgeNow()` |
| 3 | `main.postDelayed({ listen() }, 200)` — the command recogniser is asked for | `onWakeWord()` |
| 4 | `listen()` → `useLocalEars()` is **false** (`speaking` is true) → `listenCloud()` | `listen()` |
| 5 | `listenCloud()` schedules the start in 80 ms, guarded by `if (!keepListening \|\| busy \|\| speaking) return` | `listenCloud()` |
| 6 | the acknowledgement is still speaking → **the guarded block returns, and nothing is ever started** | ← **the command is lost here** |
| 7 | the acknowledgement finishes → `onDone` → `if (!ackPending) resume()`; `ackPending` had already been cleared in step 4, so `resume()` runs | `UtteranceProgressListener` |
| 8 | `resume()` → `listen()` → now `speaking` is false → `useLocalEars()` true → `armLocal()` → **the phrase engine is armed again** | `resume()` |
| 9 | the person says "open YouTube" → the phrase spotter hears it, it is not the phrase, `Wake.rejected(...)`, back to waiting | `WakeEars` |

So the sentence was never given to a recogniser: step 6 dropped the request and step 8 put the
*wake* engine back. Nothing in the app recorded either event, which is why it looked like the
command was "ignored".

### The fix: one pipeline, with a handover that cannot be dropped

```
IDLE_WAKE_LISTENING
  → EXACT_WAKE_DETECTED     exact phrase, one spelling, from either engine
  → ACKNOWLEDGMENT          "అవును, వింటున్నాను." — once per wake
  → COMMAND_CAPTURE_START   started by the acknowledgement's own onDone (or its 4 s deadline)
  → COMMAND_AUDIO_RECEIVED   onReadyForSpeech / onBeginningOfSpeech
  → SPEECH_RECOGNITION      partial or final transcript
  → COMMAND_INTERPRETATION  WakeWord.judge: command, answer, or a retry
  → ACTION_EXECUTION        the server's action events
  → RESULT_CONFIRMATION     the spoken outcome
  → IDLE_WAKE_LISTENING
```

* `onDone` of the acknowledgement now calls `onAckDone("spoken")` → `startCommandCapture()`. The
  handover is an event, not a timer that can be refused.
* If the speech engine never reports completion (no voice data, muted, wedged), a 4-second
  deadline starts the capture anyway.
* `listenCloud()` is deleted. There is one router (`listen()`), one mode (`Mode.WAKE` /
  `Mode.COMMAND`), and every callback is routed by it.
* A capture has a **12-second timeout**, **three attempts**, "మళ్ళీ చెప్పండి." between them, and
  then a sentence that ends the conversation.
* One transcript per conversation: the `delivered` flag, plus `if (!keepListening || recognizer
  == null) return` on every callback, so a stale or duplicate result cannot execute twice.
* Duplicate wake: 2.5 s `lastAckAt` guard. One phrase, one acknowledgement, one command.
* After the result is spoken the phrase engine comes back — a follow-up needs the phrase, which
  is also why a television in the same room cannot chain commands.

## 2. The phrase: "Nivaro", and whether the offline engine can hear it

The phrase is **"Nivaro"** (pronounced *nee-vaa-ro*), one spelling, no aliases, no native-script
variants, and "Hey Nivaro"/"OK Nivaro" are refusals on purpose.

**Can the bundled offline engine hear it? No.** This is a property of the engine, not a setting:

* The spotter is Vosk with a **grammar-constrained** decoder. A grammar in Kaldi/Vosk is a
  restriction *over the model's own lexicon*: every word in the grammar is looked up in
  `words.txt`, and a word that is not there is dropped with a warning. If every word is dropped,
  the recogniser accepts nothing at all.
* The bundled model (`vosk-model-small-en-in-0.4`) is a 36 MB dictation model trained on ordinary
  English/Indian-English text. "Nivaro" is a coined word; it is not in that vocabulary, and it
  cannot be added without rebuilding the model's lexicon and HCLG with Kaldi — which needs the
  training pipeline, not a grammar string.
* Therefore the previous grammar trick (`"nick"`, `"nike"`, `"nik"`, `"hey nick"` …) worked only
  because those *were* in the lexicon. It was also the source of the false wakes: every entry in
  a grammar is a word the decoder is allowed to hear in the room.

### What the build does about it — measured, not assumed

The workflow now asks the model, per build:

```
awk '{print tolower($1)}' graph/words.txt | grep -qx nivaro   →  yes / no
printf 'nivaro=%s\n' "$FOUND" > android/app/src/main/assets/wake-lexicon.txt
```

`WakeEngine` reads that file. `nivaro=yes` → the on-device spotter is used. `nivaro=no` (or a
missing file, which is treated as **no**) → the phone's own speech service waits for the phrase,
and Diagnostics prints why:

```
phrase engine: phone speech service (the offline model's lexicon has no "nivaro")
```

The app never describes itself as listening for a word the engine cannot pronounce.

### The suitable offline solutions, honestly evaluated

| option | free / licence | hears "Nivaro"? | cost to adopt | verdict |
|---|---|---|---|---|
| **sherpa-onnx KWS** | Apache-2.0, no key | **yes** — keywords are BPE token sequences, so any word works (`▁N I V A R O`) | ~7 MB model + native lib + a BPE keyword file generated at build time | the right engine; needs one dedicated change, verified on a device |
| openWakeWord | code Apache-2.0; pretrained weights CC-BY-NC-SA | no — one trained model per phrase | a training run on thousands of recordings of the word | wrong tool for a coined phrase |
| Porcupine | **paid** for custom keywords | yes (`.ppn`) | an AccessKey + the Picovoice console | excluded: no paid services, no keys without asking |
| Vosk grammar mode | Apache-2.0 | **no** (out of vocabulary) | rebuilding the model's lexicon with Kaldi | cannot be done here |
| phone speech service | the platform's own engine | **yes** — open vocabulary, `EXTRA_PREFER_OFFLINE` | none | what this build uses for the phrase, with its cost (a session every few seconds) stated |

The wake loop over the phone's recogniser is deliberately cheap: short sessions, five candidate
readings, `EXTRA_PREFER_OFFLINE`, no partial results, and **no state churn** — restarts do not
re-announce "Listening" (the state is set once on entry, and `note()` ignores an unchanged
sentence).

## 3. Diagnostics: every stage, with timestamps

`Wake.Stage` stamps each step with the milliseconds since the phrase was heard, and every failure
is a stage of its own:

```
+0ms     exact wake detected — phone recogniser
+18ms    acknowledgment started — అవును, వింటున్నాను.
+1,340ms acknowledgment finished — spoken
+1,341ms command capture started — spoken
+1,690ms first command audio — ready
+2,910ms command capture finished — open youtube
+2,911ms command recognised — open youtube
+2,913ms command interpreted — a request inside the conversation window
+3,120ms action started — launching YouTube
+4,900ms action finished — the server finished
+5,050ms result confirmed — done
```

Printed by Settings → Diagnostics (`Wake.timeline()`, `Wake.summary()`,
`WakeEngine.describe()`), on the Live bar, in the notification sub-text, and by
`adb logcat -s NickWake`.

## 4. The versionCode downgrade

`0.3.39` was published as tag `b103` while the APK carried `versionCode 58`, because the code came
from a hand-typed workflow input while the tag used the run number. Android refuses to install a
build whose `versionCode` is lower than the installed one — "App not installed".

The code is now **derived**: `versionCode = 200 + run_number`, raised to the previous release's
build number + 1 if that is larger, and the build **fails** if the result would go backwards.
`version.json` publishes the same number, so the in-app updater compares like for like.
`0.3.41` shipped as **code 309** (previous: 103/106 tags, codes 58/59).
