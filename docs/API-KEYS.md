# API keys — where to get them, where to put them

> This page is the model keys only. For **every** value Nick takes (server URL,
> Supabase, YouTube, Instagram, APK signing) in one table, see
> [`VALUES.md`](VALUES.md) — and the app itself has **Settings → Setup** with the
> same list and live status.

**You need exactly one, and it's free.** Nick works with none, but the first key
is the difference between "does what it knows" and "figures out the rest".

## Which one

| | Key | Vision (camera + screen share) | Free amount | Best for |
|---|---|---|---|---|
| 1 | **Gemini** (Google AI Studio) | ✅ **yes** | generous daily quota | the default choice — one key does everything |
| 2 | **Groq** | ❌ no | fast, limited daily tokens | speed, if you already have one |
| 3 | **OpenRouter** | some models | models ending in `:free` | trying many models behind one key |
| 4 | **Ollama** | some models | unlimited — your machine | total privacy, no account |

Start with **Gemini**. Get the others later; only one is active at a time
(Nick uses the first one it finds, in the order above).

---

## 1. Gemini — the one to get

1. Open <https://aistudio.google.com/apikey>
2. Sign in with any Google account.
3. Click **Create API key** → *Create API key in new project* (or pick an existing project).
4. Copy the string that starts with `AIza…` (`AIzaSy…`).
5. In Nick: **⚙ Settings → Model → Connect a model → Google Gemini** → paste → **Save**.
   It answers *"connected"* and the key shows as `AIza••••1234`.

That's it. The banner at the top stops saying "no model key", and the camera
panel's vision buttons switch on.

> Free tier is ~15 requests/minute and a few hundred requests/day on the Flash
> models. Each agent step is one request, so a long task spends several. Recipes
> (the common tasks) spend none.

## 2. Groq

1. <https://console.groq.com/keys>
2. Sign up (Google/GitHub works) → **Create API Key** → copy `gsk_…`
3. Nick → Settings → Model → **Groq** → Save.

No vision: camera and screen-share stay off, everything else works, and it is
noticeably faster than Gemini.

## 3. OpenRouter

1. <https://openrouter.ai/keys> → sign up → **Create Key** → copy `sk-or-…`
2. Nick → Settings → Model → **OpenRouter** → Save.
3. It defaults to `meta-llama/llama-3.3-70b-instruct:free`. To change the model,
   set `OPENROUTER_MODEL` in the environment — anything whose name ends in `:free`
   costs nothing.

## 4. Ollama — no key at all

```bash
# on the machine that will run Nick
curl -fsSL https://ollama.com/install.sh | sh
ollama pull qwen2.5:7b
```

Then Nick → Settings → Model → **Ollama** → paste `http://localhost:11434` → Save.
Nothing leaves your machine. A 7B model is noticeably less clever than Gemini
Flash at screen reasoning, so expect more failed steps and more approvals.

---

## The other way: environment variables

For a server or a deploy, put the same value in the environment — it survives a
redeploy, which `.data/keys.json` in a container does not.

```bash
# .env next to package.json, then restart
GEMINI_API_KEY=AIza...
# GROQ_API_KEY=gsk_...
# OPENROUTER_API_KEY=sk-or-...
# OLLAMA_BASE_URL=http://localhost:11434
```

On Render/Fly/Railway, set it in their dashboard instead (see `docs/DEPLOY.md`);
never commit it. `.env` and `.data/` are both gitignored.

**Precedence:** a key saved in the app wins over `.env`, so you can test one and
then make the env var permanent.

---

## Where keys are stored (and where they are not)

| | |
|---|---|
| Stored | `.data/keys.json` on the server, file mode `600`, or the process environment |
| Sent to the browser | only a mask: `AIza••••1234` — never the value |
| In git | no — `.data/` and `.env` are gitignored |
| In a deploy | put it in the host's secret store instead, or it dies with the container |
| Tested before saving | yes — a wrong key is rejected with the provider's own error, so a typo cannot quietly disable the recipes that work |

---

## Publishing keys (YouTube / Instagram)

These are OAuth credentials, not simple API keys, so they are **three values**
and live in the environment only:

| Platform | What you need | From |
|---|---|---|
| YouTube | `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET`, `YOUTUBE_REFRESH_TOKEN` | <https://console.cloud.google.com/apis/credentials> → enable *YouTube Data API v3* → OAuth client (Desktop) |
| Instagram | `INSTAGRAM_USER_ID`, `INSTAGRAM_ACCESS_TOKEN` | <https://developers.facebook.com/apps> → Instagram Graph API, `instagram_content_publish`, Business/Creator account |

Without them, publishing is recorded as a **dry run** and labelled that way in
the audit log. Nick will never claim a post went live when it didn't. The phone
side — opening Instagram and tapping through the real UI — needs no credentials
at all, because that is just a phone being driven.

---

## Troubleshooting

| Message | Meaning | Fix |
|---|---|---|
| `could not reach generativelanguage.googleapis.com from this server` | no outbound network | the sandbox blocks it; a local machine or a deploy does not |
| `Gemini 400: API key not valid` | typo / revoked | copy it again from AI Studio |
| `Gemini 429` | free quota for the minute | wait 60s; Nick falls back to recipes on its own |
| `connected` but no vision | Groq or a non-vision model | add Gemini, or use a `:free` vision model on OpenRouter |
| Key set, banner still says "no key" | you are looking at a cached page | reload; the badge reads the live provider |

## If the model says it is "not available to new users"

Google retires model names. A key created today can answer:

```
404: models/gemini-2.5-flash is not available to new users — please use a newer model
```

Nobody should have to learn a model name to use this. When a call fails like that,
Nick asks the same key what it *does* offer (`GET /models`), picks a flash-class
model with vision, retries once, and remembers the choice — in memory and in
`.data/model.json`, so a restart keeps it.

You can also do it by hand in the console: **Settings → Model → Find a working
model**, then tap one. That writes the same file. `GEMINI_MODEL` in the
environment still wins for the first attempt; it is only a starting guess now.

## Vision without Gemini

Seeing is not a Gemini feature any more. Each provider carries the models that can
see, and a picture takes that road through the same key:

| Provider | Sees with | Cost |
|---|---|---|
| Groq | `meta-llama/llama-4-scout-17b-16e-instruct`, then Maverick, then the 3.2 vision previews | free tier |
| OpenRouter | `google/gemma-3-27b-it:free`, `qwen/qwen2.5-vl-72b-instruct:free`, Llama 3.2 vision `:free` | free |
| Gemini | flash-class model auto-discovered from `/models` | free tier |
| Ollama | whatever `OLLAMA_VISION_MODEL` names, on your own machine | free, local |

A text model that is asked to look answers with a 400 that means nothing to a
person, so the picture goes straight to the vision candidates; a retired model name
costs one request and the next candidate answers. Override the order with
`GROQ_VISION_MODEL`, `OPENROUTER_VISION_MODEL` (comma-separated) or
`OLLAMA_VISION_MODEL` (one model).
