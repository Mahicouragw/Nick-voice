# Your own model — the honest version

You asked for a model of "1 million to trillion parameters, taught all the data".
This page is the straight answer, and the tooling that exists in this repo today.

## First, the arithmetic

| Size | Cost to pretrain | Can it control a phone? |
|---|---|---|
| 1M params | ~free | No. Too small to hold language, let alone screen reasoning. |
| 1B–8B | $50–$5,000 (fine-tune of an existing base) | **Yes.** This is the sweet spot for GUI agents. |
| 70B | $1M–$30M | Yes, but a server GPU, not a phone. |
| 1T params | $100M–$500M+, 10k+ GPUs for months | Yes, and it still cannot see *your* screens better than a small model trained on them. |

Two things follow, and both are good news:

1. **A trillion parameters is not the goal — it's a way of buying general knowledge
   you don't need.** Nick already reads the accessibility tree, so the model's job
   is narrow: *given these 40 labelled controls and one sentence, which control
   next, and with what text?* A 3B model does that well. A trillion-parameter one
   does it expensively.
2. **"All the data" is not how models learn facts.** Weights are a poor database.
   Facts belong in retrieval — `nick_memories`, which you already have. Training
   teaches *behaviour*: the shape of a good action sequence on your screens.

## What this repo gives you today

* **Learning from use** — a successful model-driven run is saved as a trajectory
  (goal + screen digest + the actions that worked) in `nick_recipes`.
* **Replay** — the same goal from the same screen skips the model entirely.
  Two failures retire a path.
* **Export** — `GET /api/training/export` (or Settings → Learning → *Export
  training data*) writes chat-format JSONL, one example per learned path:

```json
{"messages":[
  {"role":"system","content":"You control an Android phone for a user by voice…"},
  {"role":"user","content":"SCREEN:\nHOME  (home, com.nick.launcher)\n1 [tap] \"YouTube\"\n…\nGOAL: tap Upload a video"},
  {"role":"assistant","content":"{\"say\":\"On it.\",\"steps\":[{\"verb\":\"open_app\",\"app\":\"com.google.android.youtube\"},{\"verb\":\"tap\",\"target\":{\"label\":\"Upload a video\"}}]}"}
],"meta":{"id":"home::tap upload a video","route":"home","successes":3,"source":"trajectory"}}
```

That is a **planner** dataset: text in, actions out. It is what makes a small model
beat a big one at this job.

## When it is worth training

| Examples | Verdict |
|---|---|
| < 50 | No. Add recipes — each one removes a model call forever. |
| 200–2,000 | Yes — first LoRA. |
| 2,000–20,000 | Yes, and it starts to generalise across apps you never taught. |

The app says this too, instead of flattering you: Settings → Learning prints a
verdict, and `/api/trajectories` returns `stats.ready`.

**Evaluate against the baseline, not against the loss.** Hold out 10% of paths and
compare: recipes + prompt (today) vs recipes + your model. If your model is not
better on the held-out set, it has memorised and should not ship — that check is
worth more than any parameter count.

## The recipe, concretely

```bash
# 1. collect (use the app; every model-driven success lands here)
curl -s localhost:5173/api/training/export?format=jsonl > nick-sft.jsonl
wc -l nick-sft.jsonl

# 2. fine-tune a 3B vision-language model with QLoRA — a free Colab T4 or one
#    rented A100 for a couple of hours ($50–300), not millions
python scripts/finetune_qlora.py \
  --base Qwen/Qwen2.5-VL-3B-Instruct \
  --data nick-sft.jsonl \
  --out nick-planner-lora

# 3. serve it locally, then point Nick at it
ollama create nick-planner -f Modelfile   # see docs/API-KEYS.md § Ollama
```

`scripts/finetune_qlora.py` is in this repo: unzip the chat JSONL, mask everything
but the assistant turn, LoRA the attention and MLP projections, and print a
held-out eval at the end so you can see whether it actually beat the prompt.

## Vision, honestly

This dataset teaches the planner, not the eyes. Watching your screen needs image
pairs, and frames are deliberately **not** stored by default: screen capture stays
on the device unless the Android bridge is connected, and then it is a single
in-memory frame per action. If you want a vision dataset, that is a separate,
explicit opt-in — never a default, because it is your screen.

## Order of operations (cheapest first)

1. **Recipes** — free, deterministic, already 18.
2. **Trajectory replay** — free, now automatic.
3. **Prompting + a free key** — cheap, improves the 20% recipes can't reach.
4. **A 3B LoRA on your own paths** — $50–300, only once you have 200+.
5. **Bigger models** — someone else's business model, not yours.
