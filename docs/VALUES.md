# Every value Nick needs — where to get it

One page, all of it. Values are grouped by "you need this" → "you don't".

| # | Value | Where it comes from | Where it goes | Needed? |
|---|---|---|---|---|
| 1 | **Server URL** (`https://nick-xxxx.onrender.com`) | Render, after deploying | Nothing to paste — it *is* the app. The APK pairs to `wss://<same host>/bridge?session=…` | **Yes**, for the phone |
| 2 | **`GEMINI_API_KEY`** | <https://aistudio.google.com/apikey> | Settings → Connect a model, or `.env` / host env var | Recommended |
| 3 | **`SUPABASE_URL`** + **`SUPABASE_SERVICE_KEY`** | Supabase → Project → Settings → API Keys | Settings → Device → Database, or env vars | Only if you want persistence |
| 4 | `GROQ_API_KEY` / `OPENROUTER_API_KEY` | groq.com / openrouter.ai | Settings → Connect a model | Alternative to #2 |
| 5 | `YOUTUBE_CLIENT_ID` / `_SECRET` / `_REFRESH_TOKEN` | Google Cloud console | env vars only | Only to publish to YouTube |
| 6 | `INSTAGRAM_USER_ID` / `INSTAGRAM_ACCESS_TOKEN` | Meta for Developers | env vars only | Only to publish to Instagram |
| 7 | `ANDROID_KEYSTORE_BASE64` + 3 passwords | the keystore you already sign with | GitHub → Settings → Secrets → Actions | Only for an in-place APK update |

Nick runs with **none of them** — recipes work offline. Each one you add turns on one more thing.


---

## Two things that were genuinely too hard, now fixed

### "Do I really have to paste a URL into the app?"

No. Two ways to avoid it:

**Way 1 — bake it into the APK (nothing to paste, ever).** Run the workflow with
two extra boxes filled in:

- `server_url` = `https://nick-xxxx.onrender.com`
- `bridge_token` = your `NICK_BRIDGE_TOKEN` (any long random string; set it on the
  server first)

That build installs **already paired** — open it, grant app access, done. The
pairing field still exists behind "Change server" for anyone who wants it.

**Way 2 — a stable URL.** With `NICK_BRIDGE_TOKEN` set, the device URL no longer
contains a session id: `wss://host/bridge?token=…`. It does not change when you
refresh or reopen the browser, so you copy it once.

Why it used to change every time: the URL carried `?session=<id>`, and a new
browser meant a new id. Now a token-authenticated phone **claims whichever session
is live**, so the URL is a constant.

### "I said open YouTube, Nick said it opened it, but nothing opened in front of me"

You were driving **the simulator** — the little phone drawn on the page. That is
the demo, and it is what makes the app work before a phone is connected.

The app now says so out loud, in a yellow banner, and — crucially — **the moment a
phone connects, the session switches to it automatically**. The banner turns green
and names the device. Verified:

```
before  device: sim    | bridge connected: 0
after   device: bridge | label: Pixel 8 (test) | connected: 1
phone received: open_app        ← the real action, on the real phone
```

### "If users have to add API keys, how will users use it?"

They don't. **You add one key; everyone uses it.** That is what a hosted app is.

| | |
|---|---|
| Set once, on the server | `GEMINI_API_KEY` (Render dashboard or Settings → Connect a model) |
| Every visitor after that | talks to Nick immediately — no key, no signup, no install |
| Protect your key | `NICK_OWNER_TOKEN` — only that token can change keys or point the database elsewhere |
| Protect your quota | `NICK_DAILY_MODEL_RUNS` (default 200/session/day). Past the cap Nick falls back to recipes, which cost nothing |

Users never see the key form unless they are you.

---

## 1. The server URL (and the bridge URL your phone pairs to)

This is the address the APK dials. There is no "get" — you create it by deploying.

1. Open <https://dashboard.render.com/blueprints>
2. **New Blueprint Instance** → pick your `Nick-voice` repo → Render reads `render.yaml`.
3. It offers the optional vars (`GEMINI_API_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`) — paste #2 now if you have it, or skip and add later in the dashboard.
4. **Apply**. ~3 minutes. You get `https://nick-a1b2.onrender.com`.
5. Verify: open `https://nick-a1b2.onrender.com/api/health` → `{"ok":true,...}`. If that works, everything else can work.

**The bridge URL** is generated for you: open the deployed URL → **⚙ Settings → Device** → tap **Copy** next to the box that starts `wss://`. That box is exactly what the APK's pairing field wants.

> Copy it from the **deployed** address, not a localhost tab. The app builds the string from the host you're on, so a localhost tab gives `ws://localhost:5173/bridge?session=…`, which no phone can reach.

Render's free tier sleeps after 15 minutes idle. First request wakes it in ~20 s — so if the APK says `offline`, open the console URL once, then tap the tile again.


---

## The APK build form — exactly which box takes what

Open <https://github.com/Mahicouragw/Nick-voice/actions/workflows/android-apk.yml>
→ **Run workflow** (right side). There are five boxes; you only touch two.

| Box | What goes in it | Where it comes from |
|---|---|---|
| `server_url` | `https://nick-xxxx.onrender.com` — no trailing slash, `https://`, not `wss://` | your Render URL |
| `bridge_token` | `nickc93462…` | **Settings → Setup → Box 2 → Copy** (the server generated it) |
| `app_id` | leave `com.nick.bridge` | default |
| `version_code` | any number higher than last time (`4`, `5`, …) | you pick |
| `version_name` | `0.4.0` | you pick |

Then the green **Run workflow** button. ~3 minutes later a Release appears with
the `.apk`. Install it: **it is already paired — nothing to paste on the phone.**

**You do not invent the token.** The server makes one on first boot, keeps it in
`.data/bridge-token` (mode 600), and shows it at Settings → Setup. It survives
restarts, so an APK built in March still connects in June.

If you *did* set `NICK_BRIDGE_TOKEN` yourself, that value wins — copy it from
wherever you set it (Render → Environment), not from the page.

### Symptom → cause

| After installing | Cause |
|---|---|
| `error: 401` / `offline` and never connects | the token in the build doesn't match the server's. Rebuild using Box 2's current value |
| connects, then the console still shows the simulator | the phone connected to a *different* server than the page you are looking at |
| `error: …` with a `localhost` string in it | `server_url` was a localhost/dev URL; it must be the public `https://` one |

---

## 2. Gemini key (the one to get first)

1. <https://aistudio.google.com/apikey>
2. Sign in with any Google account.
3. **Create API key** → *Create API key in new project*.
4. Copy the string starting `AIza…`.
5. Paste it in **Settings → Connect a model → Google Gemini → Save**. Nick calls Google once to test it, then stores it on the server and shows only `AIza••••1234`.

Free tier is a few hundred requests/day on Flash models, which is plenty: recipes cost zero, and the model only wakes for screens it doesn't recognise.

**Why this one:** it is the only free option here with **vision**, so it is also what makes camera and screen-share work.

### Alternatives (same screen, your choice)

| Key | Link | Notes |
|---|---|---|
| Groq | <https://console.groq.com/keys> | Fastest. No vision. `gsk_…` |
| OpenRouter | <https://openrouter.ai/keys> | Use a model ending in `:free`. `sk-or-…` |
| Ollama | <https://ollama.com/download> | No key at all: `ollama pull qwen2.5:7b`, then paste `http://localhost:11434` |

---

## 3. Supabase (URL + service key)

Your project already has Nick's tables (`nick_*`), isolated from everything else, so you only need two strings.

1. Open <https://supabase.com/dashboard/project/_/settings/api-keys> and pick the project.
2. **Project URL** at the top looks like `https://abcdefgh.supabase.co` → that is `SUPABASE_URL`.
3. In **API Keys**, the **secret** key named **`nick_server`** (starts `sb_secret_…`). Reveal → copy.
   - If it isn't there: **Create new secret key** → name it `nick_server` → copy it once (it is never shown again).
4. Paste both in **Settings → Device → Database → Connect**. Nick reads one row from `nick_sessions` to prove it works before saving.
5. Or, for a deploy, set `SUPABASE_URL` and `SUPABASE_SERVICE_KEY` in Render's environment instead.

**Never** use the `anon` / publishable key here — it is designed to be public, and Nick's tables have RLS on with no anon policies, so it would simply read nothing.

---

## 4. Publishing (optional — skip unless you want real uploads)

Without these, a publish is recorded as a **dry run** and labelled that way. Nick never claims something went live when it didn't.

**YouTube**
1. <https://console.cloud.google.com/projectcreate> → new project.
2. <https://console.cloud.google.com/apis/library/youtube.googleapis.com> → **Enable**.
3. <https://console.cloud.google.com/apis/credentials> → **Create credentials → OAuth client ID → Desktop app** → copy **Client ID** and **Client secret**.
4. Refresh token: <https://developers.google.com/oauthplayground> → gear icon → *Use your own OAuth credentials* → paste the two values → scope `https://www.googleapis.com/auth/youtube.upload` → **Authorize** → exchange → copy the **refresh token**.
5. Set `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET`, `YOUTUBE_REFRESH_TOKEN`.

**Instagram**
1. <https://developers.facebook.com/apps> → **Create app** → type *Business*.
2. Add the **Instagram Graph API** product; link an Instagram **Business/Creator** account.
3. <https://developers.facebook.com/tools/explorer> → request `instagram_basic` + `instagram_content_publish` + `pages_show_list` → generate a token.
4. Set `INSTAGRAM_USER_ID` (the IG business account id) and `INSTAGRAM_ACCESS_TOKEN`.

---

## 5. APK signing (GitHub secrets, not env vars)

Needed only if you want the APK to **update over** your installed app. Without them the workflow builds a debug-signed test APK that installs *alongside*.

```bash
base64 -w0 your-existing-keystore.jks     # mac: base64 -i your.jks | tr -d '\n'
```

Then <https://github.com/Mahicouragw/Nick-voice/settings/secrets/actions> → **New repository secret**:

| Name | Value |
|---|---|
| `ANDROID_KEYSTORE_BASE64` | the output above |
| `ANDROID_KEYSTORE_PASSWORD` | keystore password |
| `ANDROID_KEY_ALIAS` | key alias (`keytool -list -keystore your.jks`) |
| `ANDROID_KEY_PASSWORD` | key password |

Then **Actions → Android APK → Run workflow**. It publishes a Release with the `.apk` attached.

---

## Errors, and what they actually mean

| Message you see | What it is | Fix |
|---|---|---|
| Render build: `sh: 1: vite: not found` | `NODE_ENV=production` was set before `npm ci`, so devDependencies (vite, tsc) were skipped | Fixed in this repo's Dockerfile (`npm ci --include=dev`, and `NODE_ENV` set after the build) |
| Render build: `tsx: not found` at start | the server runs through `tsx`, which used to be a devDependency | Fixed: `tsx` is a runtime dependency now |
| Render: "no open ports detected" | the app didn't bind `$PORT` | Nick binds `0.0.0.0:$PORT` — check you're on the latest `main` |
| APK `○ offline` | Render asleep, or URL is not the deployed host | open the console URL, then re-tap the tile |
| APK `error: …` | pasted a `ws://localhost…` URL | copy the bridge URL from the deployed console |
| 'the accessibility service is not running' | hands not granted | Settings → Accessibility → Nick Bridge → On |
| Commands answer but nothing moves | console still on *the simulator* | Settings → Device → select your phone |
| `could not reach generativelanguage.googleapis.com` | that host has no outbound network | a local machine or a deploy does |
| `API key not valid` | truncated paste | copy again with no spaces |
| `429` | free quota for this minute | wait 60 s; recipes take over meanwhile |
| Supabase answers `404` on `nick_sessions` | pointed at a different project | use the project that has the `nick_*` tables |
| Supabase answers `401/403` | used the anon/publishable key | use the `nick_server` **secret** key |

---

## What is a secret and what isn't

| Keep private | Fine to share |
|---|---|
| every API key, the service key, the refresh token, the keystore and its passwords | the server URL |
| the bridge URL (it contains a session id — whoever has it can pair a device) | the repo, the docs |

`.env` and `.data/` are gitignored. A key pasted into **Settings** is stored server-side in `.data/keys.json` (mode 600) and only ever shown back masked — it never reaches the browser.
