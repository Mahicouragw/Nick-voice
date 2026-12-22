# Setup

Everything below is optional except step 1. Nick runs with **no keys at all**.

---

## 1. Run it (2 minutes, no accounts)

```bash
npm install
npm run dev          # → http://localhost:5173
npm test             # 25 tests, no network needed
```

Open the URL. You get a live phone, a console, voice, and a working agent. Try:

* `post the latest photo to Instagram with the caption "goa 2026"`
* `upload VID_1180 to YouTube titled Weekend in Goa, unlisted`
* `play lo-fi beats on YouTube`
* `take a selfie`
* `play tic tac toe`
* `browse example.com`

Watch for the approval card — it appears exactly before a post, upload, send or
pay, and never for a normal tap.

### Install it on the phone as an app

The UI is a PWA that works in any modern mobile browser:

1. Host it somewhere with **https** (a phone needs https for camera + mic):
   `npm run build`, then `NODE_ENV=production npm start` behind any TLS proxy.
2. Open it on the phone → Chrome menu → **Add to Home screen**.
3. Tap the mic once and allow the microphone. Voice recognition on Android
   Chrome is continuous; Safari's is patchy, and Firefox has none.

This gives you the *console* on the phone. To let Nick drive the phone itself,
you need the bridge (step 4).

---

## 2. Add a free model key (optional but recommended)

> Where each value comes from, with links and a status check: **Settings → Setup**
> in the app, or [`VALUES.md`](VALUES.md).

**Fastest way: inside the app.** ⚙ Settings → Model → *Connect a model* → paste →
**Save**. Nick calls the provider once to check the key, then stores it on the
server (`.data/keys.json`, mode 600). Step-by-step for each provider, with links:
[`API-KEYS.md`](API-KEYS.md).

**For a deploy: environment variables.** Keys live in `.env` on the **server**,
never in the browser — a key in a bundle is a key you have given away. Copy
`.env.example` to `.env` and add one line.

| Key | Where | Free tier | Vision |
| --- | --- | --- | --- |
| `GEMINI_API_KEY` | <https://aistudio.google.com/apikey> | Yes, generous daily quota | **Yes** — required for camera + screen share |
| `GROQ_API_KEY` | <https://console.groq.com/keys> | Yes, very fast | No |
| `OPENROUTER_API_KEY` | <https://openrouter.ai/keys> | Models ending in `:free` | Some |
| `OLLAMA_BASE_URL` | <https://ollama.com/download> | Local, offline, unlimited | Some |

Restart `npm run dev`. The badge in the top bar changes from *recipes only* to
the provider name. Nothing else in your workflow changes: recipes still run
first, and the model is only asked when a screen is unfamiliar.

> The user asked for free keys only. All four rows above are genuinely free to
> start. No card is required for Gemini AI Studio, Groq, or Ollama.

---

## 3. Persistence with Supabase (optional)

Without it, runs, the action audit log and memories go to `.data/store.json`.

**Already applied in your project** — the `nick_*` tables and the `nick_today`
view exist, namespaced so they cannot collide with any other table there. You
only need to paste two values:

1. ⚙ Settings → Device → **Database** → paste the project URL and the
   `nick_server` secret key (Supabase dashboard → Settings → API keys) → **Connect**.
2. Or, for a deploy, put them in `.env`:

```bash
SUPABASE_URL=https://<ref>.supabase.co
SUPABASE_SERVICE_KEY=<service role key>   # server only — never ship this
```

3. Restart (or just press Connect). `GET /api/storage` now reports `"kind":"supabase"`.

The migration is `supabase/migrations/0002_isolated.sql` — re-runnable, and it
never touches an object it did not create. RLS is on with **no anon policies**,
so the public key can read nothing; only the server's secret key can.

Tables: `nick_sessions`, `nick_runs`, `nick_actions`, `nick_memories`,
`nick_publishes` — all row-level-secured, with a device-scoped policy sketch in
the migration.

---

## 4. Drive your real phone (the bridge)

This is the part that makes it Skydive-for-phones rather than a demo.

```bash
cd android
echo "sdk.dir=$HOME/Android/Sdk" > local.properties
./gradlew :app:assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

In Nick's **Settings → Device** panel you'll find your exact bridge URL, of the
form `wss://your-host/bridge?session=abc123`. In the app:

1. **Enable app access** → Settings → Accessibility → *Nick Bridge* → on.
   (On Android 13+, first allow *restricted settings* for the sideloaded app.)
2. **Start screen capture** → accept the projection prompt.
3. Paste the URL → **Connect**.
4. Back in the browser, press **Use this phone** (or `POST /api/device
   {"mode":"bridge"}`). The phone view becomes the real screen.

See `android/README.md` for the protocol and the honest caveats. Two things to
know before you start:

* The Kotlin compiles against Android SDK 34+ and needs Android Studio to build.
  It was written without an SDK in the authoring sandbox.
* Android only. iOS does not permit a third-party app to tap inside other apps.

Optional: set `NICK_BRIDGE_TOKEN` on the server to require a shared secret
(`…&token=…`).

---

## 5. Publishing for real (optional)

Without credentials, publishing is recorded and labelled a dry run — Nick will
never claim a post went live when it didn't. To go live:

**YouTube** — Google Cloud project → enable *YouTube Data API v3* → OAuth client
(Desktop) → consent with scope `https://www.googleapis.com/auth/youtube.upload`
→ exchange for a refresh token once, then set `YOUTUBE_CLIENT_ID`,
`YOUTUBE_CLIENT_SECRET`, `YOUTUBE_REFRESH_TOKEN`. Note: videos uploaded by
unverified API projects are locked **private** until you complete Google's audit.

**Instagram** — needs a Business/Creator account linked to a Facebook Page, and
the *Instagram Graph API* with the `instagram_content_publish` permission. Set
`INSTAGRAM_USER_ID` and `INSTAGRAM_ACCESS_TOKEN`. Stories via API require
`media_type=STORIES`, and the container must be a public URL — which is why the
media bus stages files on the server.

Until then, the phone-side flow (opening Instagram/YouTube and tapping through
the real UI) works with no credentials at all, because that is just a phone being
driven.

---

## 6. Configuration reference

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `5173` | HTTP port (API + UI on one origin) |
| `GEMINI_API_KEY` / `GROQ_API_KEY` / `OPENROUTER_API_KEY` / `OLLAMA_BASE_URL` | — | model provider, first match wins |
| `GEMINI_MODEL` | `gemini-2.5-flash` | model override |
| `NICK_DISABLE_MODEL` | — | `1` forces recipes-only |
| `SUPABASE_URL`, `SUPABASE_SERVICE_KEY` | — | persistence |
| `NICK_BRIDGE_TOKEN` | — | shared secret for the phone bridge |
| `YOUTUBE_*`, `INSTAGRAM_*` | — | real publishing |

Safety limits live in `shared/agent/safety.ts` (`maxSteps`, `maxConfirms`,
`deniedPackages`, `commitWords`). Edit them there — they are code, not settings,
so a model cannot change its own leash.

---

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| No mic, no camera | The page must be **https** (or `localhost`), and permission granted per-origin |
| "recipes only" after adding a key | `.env` must sit next to `package.json`; restart the dev server |
| Voice stops after a few seconds | Browser behaviour — the hook auto-restarts; on iOS it won't stay continuous |
| Bridge says "no phone connected" | The session id in the URL must match the browser's `nick_sid` cookie |
| Accessibility toggle greyed out | Android 13+ restricted settings: App info → ⋮ → *Allow restricted settings* |
| `browse` fails | That host has no outbound network (sandboxes block most hosts) |
| Port already in use | `PORT=5174 npm run dev` |
