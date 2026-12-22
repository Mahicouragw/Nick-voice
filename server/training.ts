/**
 * Training data — turning real use into a dataset.
 *
 * The claim in the README is that you could train your own model on your own
 * phone's behaviour. This is the honest first half of that: every trajectory a
 * model produced and that *worked on the real screen* is a supervised example
 * of (screen, goal) → actions.
 *
 * What this dataset can teach: the planner half — "given this screen and this
 * sentence, which action next". That is the job a small 1–4B model can genuinely
 * do better than a general one, and it is why the export is text, not video.
 *
 * What it cannot teach: vision. For that you need the frames, which are not
 * stored by default (screen capture stays on the device unless you turn on the
 * bridge). docs/FINE-TUNE.md says so plainly.
 */
import type { Action } from '../shared/types.ts';
import type { Trajectory } from '../shared/agent/trajectory.ts';

export const SFT_SYSTEM = [
  'You control an Android phone for a user by voice.',
  'You are given the screen as an accessibility-tree digest and one instruction.',
  'Reply with JSON only: {"say": "<one short sentence>", "steps": [<actions>]}',
  'Allowed actions:',
  '  {"verb":"tap","target":{"label":"..."}}',
  '  {"verb":"type","text":"...","target":{"label":"..."}}',
  '  {"verb":"scroll","direction":"down"}',
  '  {"verb":"key","key":"back"|"home"|"enter"}',
  '  {"verb":"open_app","app":"com.example.app"}',
  '  {"verb":"wait","ms":300}',
  'Prefer labels that appear in the digest. Never invent a label.',
  'If the instruction needs a destructive or public action (posting, paying, sending, deleting), include {"verb":"confirm","reason":"..."} as the last step.',
].join('\n');

export interface SftRow {
  messages: { role: 'system' | 'user' | 'assistant'; content: string }[];
  meta: { id: string; route: string; successes: number; source: 'trajectory' };
}

/** One example per learned trajectory. Deterministic ordering so diffs are stable. */
export function sftExamples(rows: Trajectory[]): SftRow[] {
  return [...rows]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((t) => ({
      meta: { id: t.id, route: t.route, successes: t.successes, source: 'trajectory' as const },
      messages: [
        { role: 'system' as const, content: SFT_SYSTEM },
        { role: 'user' as const, content: `SCREEN:\n${t.digest}\n\nGOAL: ${t.goal}` },
        {
          role: 'assistant' as const,
          content: JSON.stringify({ say: `On it — ${t.goal}.`, steps: t.steps }),
        },
      ],
    }));
}

export function toJsonl(rows: SftRow[]): string {
  return rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');
}

/**
 * Chat-format JSONL is what almost every fine-tuning tool expects (OpenAI,
 * Together, Axolotl, LLaMA-Factory). The same records are also emitted as plain
 * prompt/completion so a hand-rolled QLoRA script needs no parsing.
 */
export function toPlain(rows: SftRow[]): string {
  return (
    rows
      .map((r) =>
        JSON.stringify({
          prompt: `${r.messages[0].content}\n\n${r.messages[1].content}\n\nJSON:`,
          completion: ` ${r.messages[2].content}`,
        }),
      )
      .join('\n') + (rows.length ? '\n' : '')
  );
}

export interface DatasetStats {
  examples: number;
  routes: string[];
  actions: number;
  withConfirm: number;
  /** a dataset under this is not worth a GPU — more use first */
  ready: boolean;
  verdict: string;
}

export function stats(rows: Trajectory[]): DatasetStats {
  const routes = [...new Set(rows.map((r) => r.route))].sort();
  const actions = rows.reduce((n, r) => n + r.steps.length, 0);
  const withConfirm = rows.filter((r) => r.steps.some((s: Action) => s.verb === 'confirm')).length;
  const examples = rows.length;
  const ready = examples >= 200;
  const verdict = ready
    ? `${examples} examples is enough for a first LoRA. Watch the held-out score, not the loss.`
    : `${examples} examples — keep using Nick. Under ~200 a fine-tune memorises instead of generalising; recipes and prompts are cheaper until then.`;
  return { examples, routes, actions, withConfirm, ready, verdict };
}
