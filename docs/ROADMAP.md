# Roadmap — what's next, in the order that actually pays off

Written as if you have one weekend a month and no budget.

## Already working

* Agent loop, safety gate, approval pause, kill switch, audit log
* Guide mode (point, don't touch), spotlight overlay, action speed, custom instructions
* 8 recipes (Instagram post, YouTube upload/search/play, selfie, games, browse, open app)
* Structure-first screen reading with a vision fallback hook
* Live phone view, voice in, spoken replies, camera + screen-share "watch me"
* Real web browsing, memory, publish dry-run
* Device bridge protocol + Android source (accessibility + media projection)
* 25 tests, no network required

## Next five, highest value first

1. **Compile the bridge and drive your own phone.** Everything else is decoration
   until this works. Start with `tap`, `back`, `open_app`, `type`. That is 80% of
   real usage.
2. **Trajectory caching.** When a model repairs a failed recipe, save the corrected
   steps to `nick_recipes` keyed by `app + screen signature`. Every repeated task
   then drops to zero tokens. This is the compounding feature.
3. **Scroll-until-found.** `find(label, {maxScrolls: 6})` as a single verb. Kills
   the most common failure class (target off-screen in a virtualised list).
4. **Quick Settings tile + foreground service.** A session that starts from the
   shade and survives screen-off, with the 10-minute auto-stop that Joyride uses.
5. **Notification listener.** "Reply to the last message" without opening the app.

## Then

6. **Real ffmpeg editing.** Trim by silence, concatenate, 9:16 crop, captions from
   Whisper. The plan generator exists; wire it to actual files.
7. **On-device model.** A 3–4B GUI model via MediaPipe LLM Inference or llama.cpp
   on the NPU, woken only when structure fails. Turns the ladder's step 3 into a
   local call: no network, no quota, no screen leaving the phone.
8. **Local voice.** Whisper-small or Vosk for STT, Piper for TTS, replacing the
   browser's Web Speech dependences.
9. **Multi-device.** One console, several phones (`nick_sessions` already supports
   it). "Post this from my phone, edit on the laptop."
10. **Guard rails you can see.** A live "what is being sent to the model" panel,
    plus a per-app permission matrix (read / tap / type / publish).

## Deliberately not doing

* **iOS control.** There is no supported path. Anything that claims it is driving
  a Mac in the middle — which is literally how OpenAI does it: Skydive on the Mac,
  iPhone Mirroring for the phone.
* **Working around the approval gate.** It is the feature. If a task needs six
  approvals, the task is six decisions.
* **Training a model from scratch.** A 4B GUI model fine-tuned on trajectories
  beats a general model on screen grounding; a from-scratch model beats nothing.
  Use free hosted models until you have data worth training on.
* **Storing screen video.** Text and hashes are enough to audit a run. Frames are
  the one thing that turns a helpful agent into a liability.

## What I'd need from you

| Need | Why | Free? |
| --- | --- | --- |
| `GEMINI_API_KEY` | Improvising on unfamiliar screens; camera + screen share | Yes |
| Android Studio + your phone | Compile and run the bridge | Yes |
| A YouTube OAuth client | Real uploads instead of dry runs | Yes |
| An Instagram Business account + Meta app | Real posting | Yes |
| A Supabase project | Persistence beyond a JSON file | Yes tier |

Nothing above requires a paid plan. Skydive itself costs $100/month because it is
one company's model behind one company's app; this is the same loop, assembled
from parts you can run for free.
