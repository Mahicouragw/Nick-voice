# Nick — Skydive, for the phone in your hand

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

## Run it

```bash
npm install
npm run dev      # http://localhost:5173
npm test         # 22 tests, no network, no key needed
```

No account, no key, no card. Open the URL and talk to it.

Then, when you want more:

| Want | Do this | Cost |
| --- | --- | --- |
| Improvise on unfamiliar screens | add a free `GEMINI_API_KEY` (has vision) or `GROQ_API_KEY` | free |
| Use it as an app on your phone | install the PWA over https → *Add to Home screen* | free |
| Let it drive the real phone | build `android/` | free |
| Keep the audit log | one SQL migration into Supabase | free tier |
| Actually publish to YouTube / Instagram | OAuth credentials | free |

Details: [`docs/SETUP.md`](docs/SETUP.md).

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
tests/             22 tests driving the real loop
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
