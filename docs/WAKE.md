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
["nick", "nike", "nicky", "[unk]"]
```

* `nike` is in the grammar because that is what an Indian-English recogniser returns for
  "Nick" — the same mishearing that produced `Sainik` from Google's engine.
* `[unk]` is not optional. Without it, any speech outside the grammar wedges Vosk's search
  and the recogniser stops answering — the classic "it worked, then went deaf".

With a three-word vocabulary the search space is a few dozen states instead of tens of
thousands: it costs a fraction of a core, it rejects a television instead of transcribing
it, and it needs no network at all.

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
IDLE_WAKE_LISTENING (on-device spotter owns the mic)
   → WAKE_WORD_DETECTED (spotter stops, window opens)
   → ACTIVATION_RESPONSE (bare name only: one word, "Yes?" / "చెప్పండి" / "हाँ, बोलिए")
   → COMMAND_LISTENING → COMMAND_PROCESSING → ACTION_EXECUTING
   → SPEAKING_RESPONSE → WAITING_FOR_NEXT_COMMAND → … → IDLE_WAKE_LISTENING
                                              ↘ ERROR_RECOVERY → re-arm
```

Three guards make "silent and dead" unreachable:

1. six seconds without a ready on-device model hands the microphone to the phone's own
   speech service, and the notification says so;
2. the watchdog re-arms anything that is neither hearing nor speaking after ten seconds;
3. a late model load can never open a second microphone behind the recogniser.
