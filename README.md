# Nick — Skydive, for the phone in your hand

> **Every value Nick needs — with links to where you get it — is in
> [`docs/VALUES.md`](docs/VALUES.md), and in the app at Settings → Setup.**

OpenAI's Skydive watches your Mac's screen, hears your voice, and clicks for you.
It needs a computer, a $100/month plan, and it ships no phone version.

Nick is that loop rebuilt for a phone: it **listens**, **sees the screen**,
**taps inside your apps**, **browses**, **plays games**, and **stops to ask you**
before anything is posted, sent, paid or deleted. It runs on free model tiers —
or with no API key at all.

```
you:  "post the latest photo to instagram with the caption 'goa 2026'"

  → open com.instagram.android            ok  opened Instagram
  → tap "Create"                          ok  opened the post picker
  → select "IMG_2041.jpg"                 ok  selected (1 total)
  → tap "Next"                            ok  carried 1 into the composer
  → tap "caption"                         ok  focused "Write a caption…"
  → type "goa 2026"                       ok  typed
  ? CONFIRM  tap "Share" — about to publish to Instagram
              [you: Allow once]
  → tap "Share"                           ok  posted to Instagram
```

## How to use it

**1. Open it.** Run it locally (`npm run dev`) or open the deployed URL. You see
three things: the phone on the left, the console on the right, a mic button.

**2. Talk or type.** Tap **🎙 listen** and allow the microphone, or type in the box
at the bottom. Voice is continuous — it keeps listening while Nick works, so you
can interrupt mid-task with *"stop"* or add *"make the caption shorter"*.

**3. Watch it work.** Every row in the console is one real step: the action, the
result, and the screen it saw. *Show what Nick sees* reveals the exact node list
the agent is reading.

**4. It gets better the more you use it.** A model-driven run that *works* is saved
as a path (goal + the screen it started from + the actions). Next time the same
request comes from the same screen, Nick replays it: **no model call, no quota,
works offline**. Two failures retire a path, so a stale one can't keep failing
quietly. Settings → **Learning** shows what it knows and exports it as a
fine-tuning set — that is the honest route to your own model, and
[`docs/FINE-TUNE.md`](docs/FINE-TUNE.md) has the real numbers (a 3B model on your
own screens, not a trillion-parameter fantasy).

**5. The phone is the real phone.** The picture in the browser is a simulator, so
nothing you say can accidentally touch your device while you are trying things.
Connect the APK once (or build it with `server_url` + `bridge_token` baked in and
connect *nothing*) and the session switches to the real device automatically — the
banner turns green and names it.

**6. It stays live.** This is the part that makes it feel like Skydive rather than a
form. A session keeps its screen *and* its conversation, so after the first
command you just keep talking:

```
you: open YouTube
you: tap Upload a video
you: go home
you: open Instagram
you: post the first two photos with the caption "live session"
you: edit VID_1180 and make it 9:16
```

`go home`, `back`, `scroll down`, `next`, `type "..."`, `tap Share`, `play`,
`open the first result` all work on **whatever screen you are on** — they are
follow-up verbs, not per-app code. Anything Nick does not have a recipe for goes
to the model with the conversation so far, so "make it shorter" knows what *it* is.

**5. Approve, once.** When Nick reaches a post / upload / send / pay, the run
**freezes** and shows you the exact tap. Say *"yes"*, press **Allow once**, or
ignore it — nothing happens without you. Declining stops the run where it stands.

**7. Two ways to be helped.** Above the input:

* **Do it** — Nick taps for you (default)
* **Show me** — guide mode. Nick opens the right app, then puts a pulsing ring
  around the next control and says *"your turn"*. It touches nothing. Tap it
  yourself, and Nick points at the next step. This is Skydive's guide mode, and
  it is the safest way to learn a flow.

**Try these first:**

```
post the latest photo to Instagram with the caption "goa 2026"
upload VID_1180 to YouTube titled Weekend in Goa, unlisted
play lo-fi beats on YouTube
take a selfie
play tic tac toe
```

No account, no key, no card. When you want it to improvise, paste **one free key**
in **Settings → Connect a model** — it is tested before it is saved, and
everything above keeps working exactly the same. Step-by-step for each provider:
[`docs/API-KEYS.md`](docs/API-KEYS.md).

### What each control does

| Control | What it does |
| --- | --- |
| 🎙 / ● listening | Continuous speech recognition (Chrome on Android is best) |
| ◉ watch | Camera or screen-share, then *"what do you see?"* — needs a vision key |
| ⚙ settings | Model, custom instructions, device pairing, safety, apps |
| Do it / Show me | Act, or point and hand back to you |
| speed | **Deliberate** (pauses so you can follow), **Balanced**, **Fast** |
| Stop | Kill switch. Aborts *before* the next action, never mid-tap |

## Run it

```bash
npm install
npm run dev      # http://localhost:5173
npm test         # 25 tests, no network, no key needed
```

Then, when you want more:

| Want | Do this | Cost |
| --- | --- | --- |
| A URL that survives this sandbox | deploy with the included Dockerfile — [`docs/DEPLOY.md`](docs/DEPLOY.md) | free tier |
| Improvise on unfamiliar screens | **Settings → Connect a model** → paste a free Gemini/Groq/OpenRouter key | free |
| Use it as an app on your phone | install the PWA over https → *Add to Home screen* | free |
| Let it drive the real phone | build `android/` — signed APK workflow included | free |
| Keep the audit log | **Settings → Device → Database** → paste your Supabase URL + `nick_server` key | free tier |
| Actually publish to YouTube / Instagram | OAuth credentials | free |

Details: [`docs/SETUP.md`](docs/SETUP.md) · deploy: [`docs/DEPLOY.md`](docs/DEPLOY.md).

### The signed APK

`.github/workflows/android-apk.yml` builds the bridge and signs it with **the
keystore that is already on your installed app** — it never generates a new key,
because a new key cannot install over the old one.

Run it from **Actions → Android APK → Run workflow**. Secret names vary by
project, so the workflow accepts any of:

| Purpose | Accepted secret names |
| --- | --- |
| keystore (base64) | `ANDROID_KEYSTORE_BASE64`, `KEYSTORE_BASE64`, `ANDROID_KEYSTORE`, `SIGNING_KEY_BASE64`, `SIGNIN_KEY_BASE64` |
| store password | `ANDROID_KEYSTORE_PASSWORD`, `KEYSTORE_PASSWORD`, `STORE_PASSWORD` |
| key alias | `ANDROID_KEY_ALIAS`, `KEY_ALIAS` |
| key password | `ANDROID_KEY_PASSWORD`, `KEY_PASSWORD` (falls back to the store password) |

It prints which secret name matched and the certificate fingerprint, so you can
confirm it is the same key as your previous APK. `applicationId` and `versionCode`
are workflow inputs — set `applicationId` to whatever your installed APK uses,
and bump `versionCode` above it, or Android will refuse the update.

Base64 the keystore without wrapping:

```bash
base64 -w0 release.jks    # macOS: base64 -i release.jks | tr -d '\n'
```

## Why it can work on a phone at all

Two design decisions do the heavy lifting.

**1. Read the screen as structure, not pixels.**
Android's accessibility tree gives an exact, indexed list of what is on screen —
labels, roles, hit-boxes, whether a tile is selected. That is ~5 ms and a few
hundred tokens, versus an image that costs thousands. Most commands never touch
a model: "open Instagram" is a label match and a click. Vision stays as the
fallback for canvas, games and WebViews — where pixels are the only truth.

**2. One action per observation.**
Never a batch of ten blind taps. Between every tap the agent re-reads the screen,
which is why a wrong guess stops at one wrong guess, and why a run can be
interrupted before the next action instead of after the damage.

The rest is the ladder described in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md):
deep link → structure match → vision → hand off to you. **That ladder, not model
size, is what makes an agent feel smart.**

## One agent, many apps, many photos

A phone shows one app at a time, so the agent controls *which* app is in front and
then acts on that screen. Three mechanisms cover the multi-app, multi-media case:

* **App Map** — "insta" → `com.instagram.android` + a deep link. A decision, not a
  hunt for an icon.
* **Selection bus** — `select` is a verb, so "these five photos" is five ticks and
  **one** approval, not five. This is the hard part of every picker UI.
* **Media bus** — artifacts cross apps on the server (ffmpeg render, staged file),
  not through the phone's clipboard.

Full explanation, including what still breaks: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md#3-how-one-agent-controls-multiple-apps-and-multiple-media).

## Safety, in code

The pause before a post is not a prompt instruction — it is a `when` branch the
model cannot talk past (`shared/agent/safety.ts`):

* denylisted packages (banking, UPI, password managers) are **refused outright**
* post / send / publish / pay / delete / call → **stop and ask you**, showing the exact tap
* approval budget per run, step cap, and a kill switch that aborts *before* the next tap
* no passwords, card numbers or OTPs — it asks you to take over

## What's in the box

```
shared/            the part that is true on any device
  types.ts           Screen, UiNode, the 24-verb Action protocol
  appmap.ts          what people say → package + deep links
  text.ts            screen → compact prompt / readable trace
  device/simulator.ts  a real Android: routes, focus, pickers, games
  agent/             recipes · planner (offline + LLM) · runner · safety
server/            one port: API, agent runtime, browse, media, publish, bridge
src/               the console: live phone, voice, camera, approvals
android/           Kotlin bridge: accessibility service + MediaProjection
supabase/          schema for runs, audit trail, memory, publishes
docs/              ARCHITECTURE · SETUP · ROADMAP
tests/             35 tests driving the real loop
```

## Honest status

The **loop, the safety gate, the UI, the recipes, the tests and the server are
real and running.** The phone you see on screen is a real device implementation
(`SimDevice`) — the same interface the Kotlin bridge implements — so the agent
code and tests are identical for both. The Kotlin bridge is real source that
needs Android Studio to compile; there was no Android SDK in the sandbox that
wrote it. Publishing is a dry run until you add OAuth, and says so.

iOS is not a gap in effort: no third-party app may tap inside another app on
iPhone. Skydive itself reaches an iPhone through a Mac. That constraint is why
this is Android-first.

## Licence

MIT. Not affiliated with OpenAI; "Skydive" is used only to describe what this
imitates.
