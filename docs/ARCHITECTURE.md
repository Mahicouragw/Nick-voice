# Architecture

How Nick works, and specifically how one agent controls many apps and many
pieces of media on a phone that can only show one thing at a time.

---

## 1. The shape of the loop

Skydive is not a chatbot that sometimes acts. It is a loop that never stops
looking:

```
        ┌──────────────────────────────────────────────┐
        │                                              │
   observe ──► plan ──► gate ──► act ──► observe ──► verify
   (screen)   (recipe     (safety)  (device)  (screen)   │
              or model)                                 │
        └──────────────────────────────────────────────┘
```

One action per observation. Never a batch of ten blind taps. That single rule is
what makes a phone agent safe: between every tap there is a fresh, true picture
of the screen, so a mis-tap cannot cascade into three more.

`shared/agent/runner.ts` implements exactly this. Every step produces a typed
event (`action`, `observation`, `confirm`, `screen`), which is why the UI can
show you the run as it happens instead of after the damage.

---

## 1b. Replay before you reason

```
goal → cache lookup (route + normalised goal)
         hit  → is the *next* action still possible? → replay (no model call)
         miss → recipes → model → act
   success → save the applied path            two failures → retire it
```

Learned paths sit in `nick_recipes`, keyed by the route they started from and a
normalised goal, stored as real `Action` objects rather than prose so a replay
cannot drift into a different gesture. The check is deliberately shallow — only
the immediate next action is verified, because step two cannot be judged until
step one lands; if a replayed step fails, the path is retired instead of guessed
at. Every replayed action still passes the safety gate.

Cost shape: the first time a goal needs a model, every later time it costs zero
quota and works offline. That is the compounding that makes a small model viable.

The same rows are the training set. `GET /api/training/export` emits chat-format
JSONL (screen digest + goal → action JSON) for a planner LoRA — see
`docs/FINE-TUNE.md` for why a 3B model on your own screens beats a much larger
general one at this job, and why "teach it all the data" is the wrong frame.

## 2. Two channels per screen: structure and vision

A phone screen is described twice:

| Channel | Source on Android | Cost | Use |
| --- | --- | --- | --- |
| **Structure** | `AccessibilityNodeInfo` tree → flat indexed list | ~5 ms, ~200–800 tokens of text | Almost everything: find the button, know it is enabled, know a tile is selected |
| **Vision** | `MediaProjection` → JPEG | ~80 ms, ~1–2k tokens of image | Games, canvases, video, WebViews, and anything the tree lies about |

The model is shown structure first. That inversion is the single most important
design decision in this project, and it is the same one the "4B model on a phone"
demos use:

* A tree read lets **most commands never touch the model at all**. "Open
  Instagram" is a label match and an `ACTION_CLICK`. Zero tokens.
* When the model *is* needed, structure is 5–10× cheaper per screen than pixels,
  so the same free-tier quota lasts far longer.
* Pixels never disappear, because half the interesting screens on a phone are
  canvas. They are the fallback, not the input.

`shared/text.ts` is the whole structure→prompt bridge. It is deliberately dumb:

```
INSTAGRAM · NEW POST  (instagram.picker, com.instagram.android)
[0] header "New post"
[11] button "Next" (tap) @346,55
[12] text "Select photos or videos"
[13] image "IMG_2041.jpg" (tap,SELECTED) @71,142
[14] video "VID_1180.mp4" (tap,15s) @195,142
```

Index, role, label, flags, centre. If a control is not in that list, the agent is
told never to pretend it is.

---

## 3. **How one agent controls multiple apps and multiple media**

This is the question worth answering carefully.

### 3.1 The premise: there is no "multiple apps"

A phone has exactly one app in front at any instant. So an agent does not control
several apps in parallel — it controls *which app is in front*, then acts on the
front screen. Everything below follows from that one invariant.

### 3.2 Mechanism 1 — the App Map decides *which* app, deterministically

`shared/appmap.ts` maps what a human says ("insta", "the gallery", "yt") to a
package, an entry behaviour, and deep links. Resolution is a decision, not a
search: the agent never wanders the launcher looking for an icon.

```
"post this to instagram"  →  com.instagram.android  via  instagram://camera
"the gallery"             →  com.google.android.apps.photos
```

Turning that into a recipe is one object. No prompt surgery, no fine-tuning.

### 3.3 Mechanism 2 — a Selection Bus for N media items at once

The hard part of "post these five photos" is not the posting, it is the **picker**:
a surface that exists to make the *user* select things, and which almost never
exposes a stable API.

So selection is a first-class verb, not a side effect of tapping:

```
{verb:"select", target:{label:"IMG_2041.jpg"}}   ← tick one
{verb:"select", target:{label:"VID_1180.mp4"}}   ← tick another
{verb:"tap",    target:{label:"Next"}}           ← commit the SET, once
```

The agent holds a *set* out-of-band while it works inside the picker, and commits
once. This is why multi-select is one approval instead of five, and why the
recipe for "post the first two photos" is 2 selects + 1 Next — verified by a test
(`tests/agent.test.ts` → *multi-media*).

The same mechanism covers the two most common real flows:

* **Instagram** — Create → tick items → Next → caption → Share (one gate)
* **YouTube** — Upload → picker → tick one video → title → visibility → Upload (one gate)

### 3.4 Mechanism 3 — a Media Bus for artifacts crossing apps

Some jobs genuinely cross apps: *edit a clip, then upload it*. Tapping through
that is fragile, because the artifact has to survive a hop between two UIs.

So the artifact travels on the **server**, not through the phone's clipboard:

```
clip ──► media_export tool ──► render plan / ffmpeg output (server)
      ──► deep link or picker select in the target app
      ──► publish tool (dry-run unless OAuth creds exist)
```

Each cross-app step declares what it needs (`app`, `screen`) and the runner
re-establishes focus before it runs. Between steps, the only shared state is a
media id — small, serialisable, auditable.

### 3.5 The escalation ladder for any single target

When the agent needs *the thing* on screen, it tries cheapest first:

1. **Deep link** — jump straight to a screen inside the app. Can't miss a button.
2. **Structure match** — find the node by label/role. Exact, ~5 ms.
3. **Vision grounding** — send a frame to a vision model and let it name
   coordinates. Slow, costs tokens, used only when 1 and 2 fail.
4. **Human handoff** — say what is needed and stop. Never guess on a risky screen.

That ladder, not model size, is what makes an agent feel smart. It is also why
the app is usable *today with no API key at all*: steps 1 and 2 don't need a model.

### 3.6 What still breaks (honestly)

| Situation | Why | Mitigation |
| --- | --- | --- |
| Virtualised lists | Off-screen tiles have no nodes | `scroll` until the label exists, with a time budget |
| WebViews with poor a11y | Tree is a blank rectangle | Vision step of the ladder |
| Canvas games | No nodes at all | Vision, low frame rate, coordinate taps |
| DRM video surfaces | Capture returns black | Detect, tell the user, stop |
| 2 apps at once (split screen) | Two trees, one focus | Prefer the window with input focus; document the limit |
| Bank / UPI apps | Money | Denylisted by package. Not a policy, a code path |

---

## 4. The action protocol

24 verbs, deliberately small. The device implements them; the model only names
them. Same JSON in the simulator, over the WebSocket to a real phone, and in
every test.

```
tap  long_press  select  type  clear  swipe  scroll  key
open_app  deep_link  wait  screenshot  look  spotlight
confirm  cancel  hangup  say  tool
```

Two consequences worth naming:

* **`confirm` is a device-independent verb.** The pause before a post lives in
  `shared/agent/safety.ts`, above the device. A phone and the simulator gate
  identically.
* **`tool` is the escape hatch.** `browse`, `remember`, `media_export`, `publish`
  run on the server. The device never needs to know what a web page is.

### Safety is enforced below the model

The gate is code, not a prompt line:

```
denylisted package        → refuse, no approval offered
destructive label         → always pause
commit verb in a terminal screen (compose/upload/chat/checkout)
                          → pause, show the exact tap, ask a human
> 6 approvals in a run    → stop
> 40 actions in a run     → stop
"stop" / Stop / hang up   → abort before the next tap
```

A prompt-injected or confused model cannot talk its way past a `when` branch.
You can read the whole file in a minute: `shared/agent/safety.ts`.

---

## 5. Cost and latency, concretely

| Path | Tokens | Wall clock | When |
| --- | --- | --- | --- |
| Recipe + structure | 0 | ~0.6–1.5 s | Known task, the common case |
| Model + structure | ~600–1200 / step | ~1.5–4 s / step | Unfamiliar screen |
| Model + vision | ~2500–4000 / step | ~3–8 s / step | Canvas, games, WebView |

The first row is why this works on a free tier at all. It is also why adding a
recipe beats adding parameters: **an agent that knows the screen doesn't need to
be smart about it.**

---

## 5b. Guide mode is a transform, not a feature

Skydive can teach instead of do. Nick gets that for free, because actions are a
stream through one function:

```
mode === 'guide'  →  every mutating verb becomes {verb:"spotlight", target, text}
                  →  the plan runs until the first real action, then hands back
```

Consequences worth noting:

* It works for **every recipe and every model**, including ones written later.
  No prompt branch, no second code path to maintain.
* Navigation (`open_app`, `deep_link`) still executes — you cannot point at a
  control in an app that isn't open. The first *in-app* action is where it stops.
* The safety gate runs **before** the transform, so guide mode is strictly safer:
  it cannot post, by construction.
* `spotlight` is in the screen hash, so the ring is delivered to the UI as a
  screen change. (That was a real bug found by running it: the ring existed in
  state but never reached the browser.)

That is the payoff of keeping the verb list small and the loop serial: new
behaviours are compositions, not features.

## 6. What is real in this repository

| Piece | Status |
| --- | --- |
| Agent loop, safety gate, recipes, app map, protocol | Real, unit-tested (29 tests) |
| Phone simulator (`shared/device/simulator.ts`) | Real state machine, not a mock — it is a device *implementation* |
| Web UI, voice, camera, screen share, approvals | Real, runs in your browser |
| Server: streaming runs, browse, memory, media, publish | Real (browse needs outbound network) |
| Supabase schema + store adapter | Real code; migrations included |
| Android bridge (`android/`) | Real source; needs Android Studio to compile — no SDK in the authoring sandbox |
| ffmpeg export | Real command generation; needs ffmpeg installed to render |
| YouTube / Instagram publishing | Adapter + credentials plumbing; dry-run and clearly labelled without OAuth |

The simulator is not a stand-in for a missing feature — it is the second
implementation of the same interface, which is what makes the protocol testable
without a phone.
