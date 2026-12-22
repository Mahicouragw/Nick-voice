# Deploy

Three honest facts first.

1. **The sandbox I built this in cannot deploy for you.** Its outbound network
   allows GitHub, npm and PyPI only — no Render, Fly, Railway or Vercel API. So
   the deploy is written, tested (`npm run build` + the Dockerfile), and one
   command from being live *in your account*.
2. **GitHub Pages can't host this.** It serves static files; Nick needs a running
   process for `/api/run` streaming, the tools, and the `/bridge` WebSocket.
3. **The live preview you see in Arena is a real server** — it dies with the
   sandbox. For a URL that survives, use one of the three below. All have a free
   tier, and all give you https (which the camera and microphone require).

---

## Render — easiest, free tier

1. <https://dashboard.render.com/blueprints> → **New Blueprint Instance** → pick
   this repo. It reads `render.yaml` and builds the Dockerfile.
2. Add `GEMINI_API_KEY` when prompted (`sync: false` means "ask, don't store in git").
3. Wait ~3 minutes. You get `https://nick-xxxx.onrender.com`.

Free instances sleep after 15 minutes idle; the first request wakes them in ~20s.
That is fine for a personal agent.

## Fly.io — closest to you, free allowance

```bash
fly auth signup
fly launch --no-deploy          # reads fly.toml, region bom (Mumbai)
fly secrets set GEMINI_API_KEY=your-key
fly deploy
fly open
```

## Railway

```bash
npm i -g @railway/cli
railway login
railway init
railway up                       # reads railway.json + Dockerfile
railway variables --set GEMINI_API_KEY=your-key
```

## Any VPS (₹300/month, most control)

```bash
git clone <this repo> && cd Nick-voice
cp .env.example .env && $EDITOR .env      # add GEMINI_API_KEY
docker compose up -d --build              # or: npm ci && npm run build && npm start
```

Put Caddy or nginx in front for TLS:

```
nick.yourdomain.com {
  reverse_proxy 127.0.0.1:5173
}
```

---

## After it's live

1. Open the URL on your phone → Chrome → **Add to Home screen**. It behaves like
   an app and gets microphone + camera over https.
2. Tap the mic, allow it, and say *"post the latest photo to Instagram"*.
3. The phone bridge URL changes to your public host:
   `wss://nick-xxxx.onrender.com/bridge?session=…` — copy it from
   **Settings → Device** into the Android app.

## Things that will bite you, in order

| Symptom | Cause | Fix |
| --- | --- | --- |
| Mic/camera never prompts | page is http, not https | every host above gives https; `localhost` is the exception |
| `502` on first visit | free tier asleep | wait 20s, or upgrade |
| `EADDRINUSE` | two instances on one port | set `PORT` |
| Runs reset after restart | no database | set `SUPABASE_URL` + `SUPABASE_SERVICE_KEY` |
| Bridge won't connect | `ws://` vs `wss://` | on https hosts it must be `wss://` |
| Publishing says "dry run" | no OAuth | see SETUP.md §5 — it will never claim otherwise |

## Where the signing key lives (and why that is the whole story)

An APK can only update an installed app if **both the package name and the signing
key match**. Two attempts at getting that key stable failed for the same reason:

- a debug keystore is generated per machine, so two runners produce two keys
- an `actions/cache`d keystore is scoped **per branch**, so two branches produce
  two keys

Both looked fine in CI and both produced "package conflicts with an existing
package" on the phone.

So the sideload key is a file in this repository: `android/nick.keystore`
(PKCS#12, alias `nickrelease`, password `nickbridge`), wired into the `debug`
build type. Every build — any branch, any runner, any day — is signed with it, and
the workflow **fails** if the APK it produced was signed with anything else.

It is not a secret and is not meant to be: it is the identity of a sideloaded test
app, and it is public so that identity can never drift again. The release build
still uses the real key from `keystore.properties` when that file exists.
