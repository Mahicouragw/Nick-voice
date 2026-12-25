# Free AI, in December 2026 — what is actually free, and why "unlimited" does not exist

## The complaint this answers

> "It shows all API keys are retired. I created the newest one. Gemini retired, Groq retired,
> everything is retired. I need free unlimited API quota, not limited once."

Two different things were happening, and only one of them was about quota.

### 1. "Retired" was our word, and it was wrong

The app asked every provider for a **model name written in 2025**:

| provider | the name we asked for | the names free keys carry now |
|---|---|---|
| Gemini | `gemini-2.5-flash` | `gemini-4-hydrogen`, `gemini-3.8-flash`, `gemini-3.6-flash`, `gemini-3.5-flash-lite` |
| Groq | `llama-3.3-70b-versatile` | `openai/gpt-oss-120b`, `openai/gpt-oss-20b`, `qwen/qwen3.8-27b` |
| OpenRouter | `meta-llama/llama-3.3-70b-instruct:free` | `nvidia/nemotron-3-ultra-550b-a55b:free`, `google/gemma-4-31b-it:free` |

A valid, brand-new key answers **404** for a name that no longer exists. The app called that
"the key is retired" — for every provider at once, which is exactly what was reported.

Fixed in 0.3.25:

* the server **asks each provider what it offers** (`GET /models`; Gemini at its own
  endpoint, because the OpenAI-compatible path does not list models) and picks from that
* it does this **at boot** and again on **Settings → The AI → Find a working model**, so a
  fresh key never meets a 404 at all
* the ranking is rewritten for the 2026 catalogues (`flash`, `gpt-oss`, `qwen`, `nemotron`,
  `hydrogen`, newer version numbers win), and **non-chat models are excluded** rather than
  ranked low — an embedding model fails exactly like a retired name
* OpenRouter is restricted to **`:free`** ids only: a paid model in a fallback list is
  billed, and an assistant that quietly charges is worse than one that says it cannot
* the phone no longer prints "retired": it says *"key ok, model name out of date"*

### 2. "Free unlimited" does not exist — and here is the real table

Checked against provider documentation in December 2026:

| provider | free allowance | reset | what it means in this app |
|---|---|---|---|
| **Google Gemini** (AI Studio) | free input/output on eligible models (e.g. `gemini-4-hydrogen`, the Flash family), limited **per project**, limits shown in AI Studio | midnight Pacific | the most generous for a personal assistant; a few hundred commands a day |
| **Groq** | `gpt-oss-120b` / `gpt-oss-20b` / `qwen3.8-27b`: **30 requests/min, 1,000 requests/day**, 8K tokens/min, 200K tokens/day | rolling + daily | **about 1,000 commands a day** — the highest request count of any free tier |
| **OpenRouter** | models ending `:free`: **20 requests/min, 50/day** (1,000/day after a one-time $10 of credits) | 00:00 UTC | a spare key, not a daily driver unless credits are bought |
| **Ollama** (your own machine) | none — it is your hardware | — | **the only genuinely unlimited option**, and the only one with no key at all |
| Cloudflare Workers AI | small daily free allowance | daily | fine as a fallback adapter, not a main brain |

Two facts worth keeping:

* every free tier is **rate-limited, not unlimited**; the providers pay for the GPUs, and no
  vendor offers infinite free inference — anyone claiming otherwise is selling something
* **Groq at 1,000 requests/day is the closest thing to "unlimited" for this app**, because
  one voice command is one request, and the phone only spends a request when the sentence is
  not a crisp built-in command

### 3. What this app does so a limit does not become silence

* the local recipes answer instantly and spend **no** quota (open an app, scroll, volume,
  torch, alarms, timers, calls, messages, maps, translate)
* the AI is called only for sentences that are not a crisp command
* when a provider is rate-limited the server tries the **next configured provider** — Groq
  then Gemini then OpenRouter then Ollama
* when every provider is out, the phone says *which* limit was hit
  (`Settings → The AI`) instead of "I didn't catch that"
* the app's own runaway-loop guard was 200 runs/day and became **5,000**, adjustable with
  `NICK_DAILY_MODEL_RUNS`

### 4. The three-key setup that gives the most free headroom

1. **Groq** — `console.groq.com/keys` → free key → 1,000 requests/day
2. **Gemini** — `aistudio.google.com/apikey` → free key → its own daily free quota
3. **OpenRouter** — `openrouter.ai/keys` → free key → spare, `:free` models only

Put all three in Render → Environment (`GROQ_API_KEY`, `GEMINI_API_KEY`,
`OPENROUTER_API_KEY`), then **Manual Deploy → Deploy latest commit**. The server uses
whichever answers, so one exhausted quota is not a silent assistant.

For truly unlimited, run **Ollama** on a PC and set `OLLAMA_BASE_URL` — no key, no quota,
your own electricity. It is slower than Groq and needs a reachable machine.
