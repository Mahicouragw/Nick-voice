#!/usr/bin/env python3
"""
Fine-tune a small planner on Nick's own trajectories.

    python scripts/finetune_qlora.py --data nick-sft.jsonl --out nick-planner-lora

Input is what `GET /api/training/export?format=jsonl` writes: one chat record per
learned path, {"messages": [system, user, assistant]}. The user turn carries the
screen digest and the goal; the assistant turn is the action JSON.

Why a 3B model and not a bigger one: the job is "pick the next control from a
list the accessibility tree already gave me". That is pattern matching over a
short context, and a small model does it on a phone. See docs/FINE-TUNE.md for
the arithmetic — it is the difference between $300 and $300,000,000.

Not run in CI: training needs a GPU. This script is deliberately readable, and
prints a held-out score at the end, because a loss curve alone tells you nothing
about whether the model is better than the prompt you already have.

Tested against: transformers 4.44+, peft 0.12+, trl 0.9+, bitsandbytes 0.43+
"""

from __future__ import annotations

import argparse
import json
import random
import sys
from pathlib import Path

SYSTEM_FALLBACK = "You control an Android phone for a user by voice. Reply with JSON only."


def load(path: Path) -> list[dict]:
    rows: list[dict] = []
    with path.open(encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            row = json.loads(line)
            if "messages" in row:
                rows.append(row)
            elif "prompt" in row and "completion" in row:  # --format plain
                rows.append(
                    {
                        "messages": [
                            {"role": "system", "content": SYSTEM_FALLBACK},
                            {"role": "user", "content": row["prompt"]},
                            {"role": "assistant", "content": row["completion"]},
                        ]
                    }
                )
    return rows


def split(rows: list[dict], holdout: float, seed: int) -> tuple[list[dict], list[dict]]:
    rng = random.Random(seed)
    shuffled = rows[:]
    rng.shuffle(shuffled)
    if len(shuffled) < 2:  # a single example has to train; there is nothing to hold
        return shuffled, []
    n = min(max(1, int(len(shuffled) * holdout)), len(shuffled) - 1)
    return shuffled[n:], shuffled[:n]


def to_text(tokenizer, messages: list[dict]) -> str:
    return tokenizer.apply_chat_template(messages, tokenize=False, add_generation_prompt=False)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", type=Path, required=True, help="JSONL from /api/training/export")
    ap.add_argument("--base", default="Qwen/Qwen2.5-7B-Instruct", help="base model to adapt")
    ap.add_argument("--out", type=Path, default=Path("nick-planner-lora"))
    ap.add_argument("--epochs", type=float, default=2.0)
    ap.add_argument("--holdout", type=float, default=0.1, help="fraction kept for the honest score")
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--lr", type=float, default=1e-4)
    ap.add_argument("--dry-run", action="store_true", help="validate the data only — no GPU needed")
    args = ap.parse_args()

    rows = load(args.data)
    if not rows:
        print("no examples found — run some goals first, then export again", file=sys.stderr)
        return 2
    train, held = split(rows, args.holdout, args.seed)
    print(f"{len(rows)} examples → {len(train)} train / {len(held)} held out")

    if len(rows) < 200:
        print(
            f"warning: {len(rows)} examples. Under ~200 a LoRA memorises rather than generalises.\n"
            "         Keep using the app — recipes and prompting are cheaper until then.",
            file=sys.stderr,
        )

    if args.dry_run:
        # shape check without importing torch: every row must be system/user/assistant
        for i, row in enumerate(rows):
            roles = [m["role"] for m in row["messages"]]
            if roles != ["system", "user", "assistant"]:
                print(f"row {i}: unexpected roles {roles}", file=sys.stderr)
                return 3
            json.loads(row["messages"][2]["content"])  # the target must be valid JSON
        print("data is valid — drop --dry-run on a machine with a GPU")
        return 0

    import torch
    from datasets import Dataset
    from peft import LoraConfig, get_peft_model, prepare_model_for_kbit_training
    from transformers import (AutoModelForCausalLM, AutoTokenizer, BitsAndBytesConfig,
                              DataCollatorForLanguageModeling, Trainer, TrainingArguments)

    tokenizer = AutoTokenizer.from_pretrained(args.base)
    if tokenizer.pad_token is None:
        tokenizer.pad_token = tokenizer.eos_token

    def encode(sample: dict) -> dict:
        text = to_text(tokenizer, sample["messages"])
        ids = tokenizer(text, truncation=True, max_length=3072)["input_ids"]
        labels = list(ids)
        # mask everything before the assistant turn: we are training the answer,
        # not the instructions, or the model learns to parrot the digest
        marker = "assistant"
        prompt_text = to_text(tokenizer, sample["messages"][:-1] + [{"role": "assistant", "content": ""}])
        cut = len(tokenizer(prompt_text, truncation=True, max_length=3072)["input_ids"]) - 1
        if sample["messages"][0]["content"] and marker not in sample["messages"][1]["content"]:
            labels[: max(0, cut)] = [-100] * max(0, cut)
        return {"input_ids": ids, "labels": labels}

    ds = Dataset.from_list(
        [{"messages": r["messages"]} for r in train]
    ).map(encode, remove_columns=["messages"])

    quant = BitsAndBytesConfig(load_in_4bit=True, bnb_4bit_quant_type="nf4", bnb_4bit_compute_dtype=torch.bfloat16)
    model = AutoModelForCausalLM.from_pretrained(args.base, quantization_config=quant, device_map="auto")
    model = prepare_model_for_kbit_training(model)
    model = get_peft_model(
        model,
        LoraConfig(r=16, lora_alpha=32, lora_dropout=0.05, bias="none", task_type="CAUSAL_LM",
                   target_modules=["q_proj", "k_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj"]),
    )

    trainer = Trainer(
        model=model,
        args=TrainingArguments(
            output_dir=str(args.out),
            num_train_epochs=args.epochs,
            per_device_train_batch_size=2,
            gradient_accumulation_steps=8,
            learning_rate=args.lr,
            lr_scheduler_type="cosine",
            warmup_ratio=0.03,
            logging_steps=10,
            save_strategy="epoch",
            bf16=True,
        ),
        train_dataset=ds,
        data_collator=DataCollatorForLanguageModeling(tokenizer, mlm=False),
    )
    trainer.train()
    trainer.save_model(str(args.out))
    tokenizer.save_pretrained(str(args.out))

    # ---- the only number that matters -------------------------------------
    model.eval()
    exact = 0
    for row in held:
        prompt = to_text(tokenizer, row["messages"][:-1])
        ids = tokenizer(prompt, return_tensors="pt").to(model.device)
        out = model.generate(**ids, max_new_tokens=256, do_sample=False)
        text = tokenizer.decode(out[0][ids["input_ids"].shape[1]:], skip_special_tokens=True)
        try:
            got = json.loads(text[text.index("{"): text.rindex("}") + 1])
            want = json.loads(row["messages"][2]["content"])
            if [s.get("verb") for s in got.get("steps", [])] == [s.get("verb") for s in want.get("steps", [])]:
                exact += 1
        except Exception:
            pass
    score = exact / max(1, len(held))
    print(f"held-out step-sequence match: {score:.1%} ({exact}/{len(held)})")
    print(
        "Ship it only if that beats recipes + prompt on the same held-out set."
        if score > 0
        else "Zero matches — do not ship this. More data or a bigger base, not more epochs."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
