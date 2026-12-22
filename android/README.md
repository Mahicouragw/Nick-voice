# Nick — Android bridge

This is the part that turns *the simulator* into *your actual phone*.

It is a small Android app with three jobs:

| Job | Android API | Why it's needed |
| --- | --- | --- |
| **Read the screen** | `AccessibilityService` → `AccessibilityNodeInfo` | Gives Nick the same indexed node list the simulator gives it: exact labels and hit-boxes, almost free to read |
| **Tap, swipe, type** | `AccessibilityService.dispatchGesture()` + `ACTION_SET_TEXT` | Actual touch injection inside any app, no root |
| **See pixels** | `MediaProjection` + `ImageReader` | The vision fallback for screens that expose nothing useful (games, canvas, video, WebViews) |

It talks to the server over one WebSocket, speaking the exact JSON protocol in
`shared/types.ts`. The server side is already written (`server/bridge.ts`), so
once this connects, every recipe, safety gate and test in this repo drives your
phone without a single other change.

## Reality check, before you build it

* **Android only.** iOS gives third-party apps no equivalent of an accessibility
  service. Apple will not let a downloaded app tap inside another app. Anything
  claiming otherwise is using a Mac in the middle — which is precisely what
  OpenAI's own Skydive does with iPhone Mirroring.
* Building needs **Android Studio** (or JDK 21 + Android SDK 34+). This source
  tree was written without an SDK available in the authoring sandbox, so treat it
  as a starting point you compile, not a signed APK. Expect to fix a few imports.
* Sideloaded apps on Android 13+ have accessibility **restricted by default**:
  App info → ⋮ → *Allow restricted settings*, then enable the service.
* An accessibility service can see banking apps and private chats. Nick's server
  refuses denylisted packages (`shared/agent/safety.ts`), but the honest control
  is you: turn the service off when you're not using it.

## Build

```bash
cd android
echo "sdk.dir=$HOME/Android/Sdk" > local.properties
./gradlew :app:assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

Then, in the app:

1. **Enable app access** → Android Settings → Accessibility → *Nick Bridge* → on.
2. **Start screen capture** → accept the MediaProjection prompt (once per boot).
3. Enter the server URL — e.g. `wss://your-host/bridge?session=abc123` — the
   exact string is shown in Nick's Settings panel under *Device*.
4. **Connect.** The status pill turns green and Nick's phone view becomes your
   phone's real screen.

## Protocol (v1)

Client → server

```json
{"type":"hello","protocol":1,"device":"Pixel 8","media":[{"id":"m1","name":"IMG_2041.jpg","kind":"photo"}]}
{"type":"screen","screen":{"app":"com.instagram.android","route":"instagram.feed","title":"Instagram","nodes":[...]}}
{"type":"result","id":7,"ok":true,"note":"opened Instagram","screen":{...}}
```

Server → client

```json
{"type":"welcome","protocol":1,"session":"abc123"}
{"type":"action","id":7,"action":{"verb":"tap","target":{"label":"Create"}}}
```

The `screen` object is byte-for-byte the shape in `shared/types.ts` (`Screen`,
`UiNode`). That is the whole trick: one data structure, two devices.

## What to implement next, in order

1. `type` via `ACTION_SET_TEXT` on the focused node, plus `ACTION_CLICK` fallback.
2. Multi-select in pickers: long-press to enter selection mode, then click each tile.
3. Scroll until a label appears (`findNodeByText` with a depth/time budget).
4. A foreground service + Quick Settings tile so a session survives screen-off,
   exactly like Joyride's 10-minute sessions.
5. Notification listener, so "reply to that message" works from the shade.

Each one is a `when (verb)` branch plus a couple of tree calls. No model change,
no retraining — that is the point of putting the protocol in front of the model.

## The thin-client rule

The APK contains **no settings**. That is deliberate, not incomplete.

| On the device | On the server |
|---|---|
| Where its server is (one URL, saved once) | The agent, recipes, planner |
| Accessibility service — the hands | Model keys, providers |
| MediaProjection — the eyes | Approval rules, safety limits |
| The socket | History, learning, the database |

Why: a setting you change should be a refresh, not a reinstall. A 20 MB APK you
re-sign and sideload is the wrong place for anything that changes weekly.

**Where the connection lives.** In `NickLink`, not in `MainActivity` — the old
build opened its WebSocket inside the activity, so closing the app ended the
session and "always listening" was untrue. Android keeps an *enabled
accessibility service* alive and restarts it after a reboot, so
`NickAccessibilityService.onServiceConnected()` is the host: pair once, and the
link comes back on its own. No boot receiver (Android 15 restricts those
anyway), no extra foreground service, no battery exemption to beg for.

**Controls that stay on the phone.** Two things cannot be delegated, and the app
is honest about it rather than hiding them:

1. **Accessibility** — the user grants it; no app can grant it to itself.
2. **Screen capture** — Android requires consent *per boot*. So after a restart
   the agent can still drive every app via the accessibility tree; only the
   pixel/vision fallback needs one tap.

Everything else is a **Quick Settings tile**: one tap in the shade connects or
disconnects. That tile is the entire control panel.

Building it: see `.github/workflows/android-apk.yml`. It needs `app_id`,
`versionCode` and the existing signing secrets — never generate a new keystore.
