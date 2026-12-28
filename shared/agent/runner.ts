/**
 * The loop.
 *
 * Skydive is not a request/response chat — it is a stream: it watches, acts,
 * watches again, and keeps talking while it works. This runner is the same
 * shape, minus the WebRTC:
 *
 *   observe → plan → gate → act → observe → (repair) → …
 *
 * Everything the user can see (words, taps, screens, approval prompts) comes
 * out as a typed AgentEvent, so the UI is a pure function of the event stream.
 */
import type { Action, AgentEvent, AuditEntry, Device, Observation, PendingConfirm, Screen } from '../types.ts';
import { hashScreen } from '../device/simulator.ts';
import { describeAction, screenDigest } from '../text.ts';
import { DEFAULT_SAFETY, gate, type SafetyConfig } from './safety.ts';
import type { PlanContext, Planner } from './planner.ts';
import type { Lang } from '../lang.ts';

export interface ToolResult {
  note: string;
  data?: unknown;
  say?: string;
  /** extra steps the tool wants run, e.g. show the fetched page in the browser */
  actions?: Action[];
}

export type ToolRunner = (name: string, args: Record<string, unknown>, screen: Screen) => Promise<ToolResult>;

export type AgentMode = 'do' | 'guide';
export type ActionSpeed = 'deliberate' | 'balanced' | 'fast';

export interface RunnerOptions {
  device: Device;
  planner: Planner;
  /**
   * 'do' acts. 'guide' turns every mutating action into a spotlight — same plan,
   * same screens, but it points at the control instead of touching it. This is
   * Skydive's "guide me through it" mode, and because it is a transform on the
   * action stream it works for every recipe and every model, forever.
   */
  mode?: AgentMode;
  /** how fast taps land: deliberate adds a beat so you can follow along */
  speed?: ActionSpeed;
  /** custom instructions, prepended to what the planner knows about you */
  instructions?: string;
  /** the session transcript, so follow-ups resolve "it" and "that" */
  conversation?: import('./planner.ts').Turn[];
  /** the language the conversation is in, kept by the server across turns */
  lang?: Lang | null;
  tools?: ToolRunner;
  safety?: SafetyConfig;
  onEvent?: (e: AgentEvent) => void;
  /** called for commit actions; returning false aborts the run */
  approve?: (p: PendingConfirm) => Promise<boolean>;
  memory?: string[];
  media?: () => import('../types.ts').MediaFile[];
  maxSteps?: number;
  signal?: AbortSignal;
}

export interface RunResult {
  ok: boolean;
  said: string[];
  steps: number;
  stopped?: string;
  audit: AuditEntry[];
  screen: Screen;
  /**
   * The device actions that actually landed, in order. The audit log is written
   * for a human; this is the machine-readable path, and it is what becomes a
   * trajectory (and, later, a training example).
   */
  applied: Action[];
}

let confirmSeq = 0;

/** Steps that only read the phone: they cannot be "stuck", and repeating them is harmless. */
const READ_ONLY = ['look', 'screenshot', 'wait', 'spotlight', 'camera', 'say'];

export class AgentRunner {
  private audit: AuditEntry[] = [];
  private applied: Action[] = [];
  private confirmsUsed = 0;
  private steps = 0;
  private said: string[] = [];
  private screen: Screen;
  private lastActionKey = '';
  private lastActionStalled = false;
  /** the last picture the device attached, if any */
  private lastFrame?: { dataUrl: string; source: 'screen' | 'camera' };
  /** one vision turn per run: a frame is a cost, not a habit */
  private visionTurn = false;

  constructor(private o: RunnerOptions) {
    this.screen = o.device.observe();
  }

  private emit(e: AgentEvent) {
    this.o.onEvent?.(e);
  }

  private say(text: string) {
    if (!text) return;
    this.said.push(text);
    this.emit({ type: 'assistant', text, at: Date.now() });
  }

  private continuations = 0;

  /** never more than this many "what is left?" turns for one command */
  private static readonly MAX_CONTINUATIONS = 3;

  /**
   * Ask what is left, and drop anything already done.
   *
   * A model that is shown the screen and the last eight steps will hand back the next thing
   * to do — but it will also happily hand back a step that just succeeded, so the filter is
   * not optional: repeating `open Instagram` three times is worse than stopping.
   */
  private canReplan(): boolean {
    const name = String(this.o.planner.name ?? '');
    const last = [...this.audit].reverse().find((a) => a.verb !== 'say');
    // `look`/`wait` are the model asking to see the result of what it just did. A camera
    // frame is answered inside the same turn, and the rest are bookkeeping.
    const checkpoint = !!last && ['look', 'wait'].includes(last.verb);
    /**
     * A step that ran and changed nothing is also a checkpoint — the most useful one.
     *
     * "Play" tapped on a screen that did not move is information, not progress, and the model
     * is the only thing that can pick a different row. Without this the run ends happily on a
     * tap that did nothing, which is the transcript's "Nick: Playing Motivation Mix now."
     */
    return checkpoint && !!this.applied.length && !name.startsWith('offline');
  }

  private async nextSteps(ctxBase: Omit<PlanContext, 'screen'>): Promise<Action[]> {
    this.emit({ type: 'thought', text: 'checking what is left to do', at: Date.now() });
    const plan = await this.o.planner.plan({
      ...ctxBase,
      screen: this.screen,
      done: this.audit.slice(-8).map((a) => a.detail),
    });
    if (plan.say) this.say(plan.say);
    const done = new Set(this.audit.filter((a) => a.ok).map((a) => a.detail));
    return (plan.steps ?? []).filter((step) => !done.has(describeAction(step)));
  }

  private get safety(): SafetyConfig {
    return { ...DEFAULT_SAFETY, ...(this.o.safety ?? {}) };
  }

  private get speedFactor(): number {
    return this.o.speed === 'fast' ? 0.4 : this.o.speed === 'deliberate' ? 2 : 1;
  }

  // guide mode points instead of acting, and an intent launches another app just as
  // surely as a tap does
  private static readonly MUTATING = new Set(['tap', 'long_press', 'select', 'type', 'clear', 'swipe', 'scroll', 'key', 'intent']);

  /** In guide mode, anything that would change the phone becomes a pointer. */
  private asGuide(action: Action): Action {
    if (this.o.mode !== 'guide') return action;
    if (!AgentRunner.MUTATING.has(action.verb)) return action;
    const target = 'target' in action ? action.target : undefined;
    return {
      verb: 'spotlight',
      target,
      text: action.verb === 'open_app' ? `open ${action.app}` : `you'd ${describeAction(action)}`,
    };
  }

  async run(goal: string): Promise<RunResult> {
    const safety = this.safety;
    const maxSteps = this.o.maxSteps ?? safety.maxSteps;
    const startedAt = Date.now();
    const instructions = (this.o.instructions ?? '').trim();
    const ctxBase: Omit<PlanContext, 'screen'> = {
      goal,
      lang: this.o.lang ?? null,
      conversation: this.o.conversation ?? [],
      history: this.audit,
      memory: instructions ? [`USER PREFERENCES: ${instructions}`, ...(this.o.memory ?? [])] : this.o.memory ?? [],
      media: this.o.media?.() ?? [],
      done: [],
    };

    this.emit({ type: 'user', text: goal, at: Date.now() });

    let plan = await this.o.planner.plan({ ...ctxBase, screen: this.screen });
    if (this.o.mode === 'guide' && plan.steps.length) {
      this.say(`Showing you — I won't touch anything. ${plan.say}`);
    } else {
      this.say(plan.say);
    }
    let queue: Action[] = [...plan.steps];

    if (!queue.length) {
      this.emit({ type: 'done', text: 'nothing to do', at: Date.now() });
      return { ok: plan.steps.length === 0, said: this.said, steps: 0, audit: this.audit, screen: this.screen, applied: [] };
    }

    let failures = 0;

    /**
     * A plan that ends with `look` is a checkpoint, not an ending.
     *
     * "open Instagram, tap Reels and scroll down" produced `open → wait → look` and then the
     * run *finished* — one step of a three-part instruction, with "Done — opened Instagram"
     * spoken over it. The model stopped because it had asked to look, which is exactly what
     * it is supposed to do; the runner treated the end of the plan as the end of the task.
     *
     * Now, when the queue empties and something has actually been done, the planner is asked
     * what is left. Bounded at three continuations, and steps that already succeeded are
     * never repeated, so a confused model cannot loop or undo its own work.
     */
    while (true) {
      if (!queue.length) {
        // Only a plan that ends by *asking to look* is a checkpoint. A plan that ends with a
        // real action is very often the whole job, and re-planning there would spend a model
        // call to be told "nothing left".
        if (this.continuations >= AgentRunner.MAX_CONTINUATIONS || !this.canReplan()) break;
        const more = await this.nextSteps(ctxBase).catch(() => null);
        if (!more?.length) {
          /**
           * The dead end: the last thing that ran changed nothing, and nothing is left.
           *
           * "Play" tapped on a screen that did not move, four times, each announced as
           * progress. If the plan is exhausted and the last real step left the screen exactly
           * as it was, this did not work — and saying so is the whole difference between an
           * assistant and a machine that narrates.
           */
          if (this.lastActionStalled) {
            this.say('That button is not doing what it says. Tell me what you want and I will find another way.');
            return this.finish(false, 'the screen stopped moving');
          }
          break;
        }
        this.continuations++;
        queue = more;
      }
      if (this.o.signal?.aborted) return this.finish(false, 'stopped by user');
      if (this.steps >= maxSteps) return this.finish(false, `hit the ${maxSteps}-step safety cap`);
      if ((Date.now() - startedAt) / 1000 > safety.sessionLimitSec) {
        // A runaway guard, not a session limit: ten minutes of *one command* means something
        // is looping, and saying so is better than a silent stop.
        this.say(`That one took more than ${Math.round(safety.sessionLimitSec / 60)} minutes — I am stopping before I do something silly.`);
        return this.finish(false, 'one command ran too long');
      }

      let action = queue.shift()!;

      // ---- verbs the runtime owns, not the device -------------------------
      if (action.verb === 'say') {
        this.say(action.text);
        continue;
      }
      if (action.verb === 'cancel') {
        this.say(action.reason);
        return this.finish(false, action.reason);
      }
      if (action.verb === 'hangup') {
        this.emit({ type: 'done', text: 'session ended', at: Date.now() });
        return this.finish(true, 'hangup');
      }
      if (action.verb === 'tool') {
        if (!this.o.tools) continue;
        this.emit({ type: 'tool', text: action.name, at: Date.now() });
        try {
          const res = await this.o.tools(action.name, action.args, this.screen);
          this.emit({ type: 'thought', text: res.note, data: res.data, at: Date.now() });
          if (res.say) this.say(res.say);
          if (res.actions?.length) queue = [...res.actions, ...queue];
        } catch (err) {
          const note = `${action.name} failed: ${(err as Error).message}`;
          this.emit({ type: 'error', text: note, at: Date.now() });
          failures++;
        }
        continue;
      }

      /**
       * A tap with no name is not a tap.
       *
       * The transcript is full of them: `▸ tap ""`, spoken as "Done - tapped ""." A model
       * asked to tap something that is not on the screen will happily emit a target with an
       * empty label rather than admit it cannot see the control - and the phone then reports
       * a successful tap that never happened. Refusing here costs one step and keeps every
       * spoken sentence true.
       */
      if (['tap', 'long_press', 'select', 'spotlight'].includes(action.verb)) {
        const target = (action as { target?: { label?: string } }).target;
        const named = (target?.label ?? '').trim();
        const pointed = target && Number.isFinite((target as { x?: number }).x) && Number.isFinite((target as { y?: number }).y);
        if (!named && !pointed) {
          const note = 'that control has no name on the screen, so I did not tap it';
          this.emit({ type: 'thought', text: note, at: Date.now() });
          this.audit.push({ at: Date.now(), verb: action.verb, detail: `tap (no label)`, ok: false, note, screenHash: hashScreen(this.screen) });
          continue;
        }
      }

      /**
       * The same tap, twice, on a screen that did not move.
       *
       * "Play" was tapped four times in a row in the transcript, each time announced as
       * progress. Two identical attempts that both left the screen unchanged means the
       * control is not doing what the name suggests, and a third attempt is just noise.
       */
      const key = describeAction(action);
      const readOnly = READ_ONLY.includes(action.verb);
      if (!readOnly && key === this.lastActionKey && this.lastActionStalled) {
        const note = `“${key}” did nothing the last time either, so I stopped instead of tapping it again`;
        this.emit({ type: 'thought', text: note, at: Date.now() });
        this.say('That button is not doing what it says. Tell me what you want and I will find another way.');
        this.audit.push({ at: Date.now(), verb: action.verb, detail: key, ok: false, note, screenHash: hashScreen(this.screen) });
        return this.finish(false, 'the screen stopped moving');
      }

      // ---- guide mode: point instead of act -------------------------------
      const rawAction = action;
      action = this.asGuide(action);
      const guided = this.o.mode === 'guide' && rawAction !== action;
      if (action.verb === 'wait') {
        action = { ...action, ms: Math.min(Math.round(action.ms * this.speedFactor), 5000) };
      }

      // ---- safety gate ----------------------------------------------------
      const verdict = gate(action, this.screen, safety, this.confirmsUsed);
      if (verdict.allow === false) {
        this.emit({ type: 'error', text: verdict.reason, at: Date.now() });
        this.say(verdict.reason);
        return this.finish(false, verdict.reason);
      }
      if (verdict.allow === 'confirm') {
        this.confirmsUsed++;
        const pending: PendingConfirm = {
          id: `c${++confirmSeq}`,
          reason: verdict.reason,
          screenTitle: this.screen.title,
          detail: describeAction(action),
        };
        this.emit({ type: 'confirm', confirm: pending, at: Date.now() });
        const ok = this.o.approve ? await this.o.approve(pending) : false;
        if (!ok) {
          this.say('Okay, cancelled — nothing was sent.');
          this.emit({ type: 'done', text: 'cancelled at confirmation', at: Date.now() });
          return this.finish(false, 'cancelled at confirmation');
        }
        this.emit({ type: 'thought', text: 'approved by you', at: Date.now() });
      }

      // ---- act ------------------------------------------------------------
      this.steps++;
      this.emit({ type: 'action', action, text: describeAction(action), at: Date.now() });

      /**
       * A device that throws must not end the conversation.
       *
       * `execute` talks to a phone over a socket: it can time out, the screen can change
       * under it, the accessibility window can be gone for a moment. Until now any throw
       * here escaped `run()` and became one generic sentence for the whole command — the
       * person saw "something went wrong" three times in a row and had no idea that the
       * tap had simply raced the app.
       */
      let res;
      try {
        res = await this.o.device.execute(action);
      } catch (err) {
        const why = (err as Error).message || 'no answer';
        this.emit({ type: 'thought', text: `the phone did not answer (${why}) — trying once more`, at: Date.now() });
        await new Promise((r) => setTimeout(r, 450));
        try {
          res = await this.o.device.execute(action);
        } catch (again) {
          failures++;
          const note = `could not ${describeAction(action)}: ${(again as Error).message || why}`;
          this.emit({ type: 'thought', text: note, at: Date.now() });
          if (failures >= 3) {
            this.say('The phone stopped answering. Say the next thing when you are ready.');
            return this.finish(false, 'device unreachable');
          }
          continue;
        }
      }
      this.screen = res.screen;
      this.record(action, res);
      this.emit({ type: 'observation', observation: res, text: res.note, at: Date.now() });
      if (res.changed) this.emit({ type: 'screen', screen: res.screen, at: Date.now() });
      // remembered for the guard above: an action that changed nothing, and what it was
      this.lastActionKey = describeAction(action);
      this.lastActionStalled = !res.ok || res.changed === false;

      // A frame is worth one extra turn: this is the moment the agent can
      // actually see instead of predicting what the screen looks like. Without
      // it, "what do you see?" is answered by guessing from the node dump.
      if (res.frame) {
        const frame = { dataUrl: res.frame, source: res.frameSource ?? ('screen' as const) };
        this.lastFrame = frame;
        if (!this.visionTurn) {
          this.visionTurn = true;
          this.emit({
            type: 'thought',
            text: frame.source === 'camera' ? 'looked through the camera' : 'looked at the screen',
            at: Date.now(),
          });
          try {
            const seen = await this.o.planner.plan({
              ...ctxBase,
              screen: this.screen,
              frame,
              done: this.audit.slice(-8).map((a) => a.detail),
            });
            if (seen.say) this.say(seen.say);
            // asking for another camera frame when we are holding one is a loop,
            // not a plan; with no model key that is exactly what the heuristic says
            const extra = (seen.steps ?? []).filter(
              (a) => !(a.verb === 'camera' && frame.source === 'camera'),
            );
            if (extra.length) queue = [...extra, ...queue];
          } catch (err) {
            this.emit({
              type: 'error',
              text: `could not read the picture: ${(err as Error).message}`,
              at: Date.now(),
            });
          }
        }
      }

      if (!res.ok) {
        /**
         * Reading the screen back is not the work.
         *
         * A plan for "open Instagram" is `open` then `look` — and `look` fails whenever the
         * accessibility window has not settled yet, which is most of the time on a cold
         * start. That failure used to travel through `repair()` into `finish(false)`, so the
         * phone said "something went wrong in the middle of that" **after** Instagram had
         * already opened. This is the reported bug: the work was done and the app called it
         * a failure. A read-only step that cannot read is noted and skipped; the mutating
         * steps decide whether the run worked.
         */
        if (['look', 'screenshot', 'wait', 'spotlight'].includes(action.verb)) {
          this.emit({
            type: 'thought',
            text: `could not read the screen back (${res.note}) — that does not change what was done`,
            at: Date.now(),
          });
          // not a finish: the loop's own "what is left?" step decides whether this was the
          // end of the job or just the end of this plan
          continue;
        }
        failures++;
        const context: PlanContext = {
          ...ctxBase,
          screen: this.screen,
          lastFailure: `${describeAction(action)} → ${res.note}`,
          done: this.audit.slice(-8).map((a) => a.detail),
        };
        const repaired = await this.o.planner.repair(context);
        if (repaired?.say) this.say(repaired.say);
        if (repaired?.steps?.length) {
          queue = [...repaired.steps];
        } else {
          this.emit({ type: 'error', text: res.note, at: Date.now() });
          return this.finish(false, `could not continue: ${res.note}`);
        }
      }
      if (this.o.speed === 'deliberate') await new Promise((r) => setTimeout(r, 420));

      // One pointer, then the human takes their turn — that is what "guide" means.
      if (guided) {
        this.say('Your turn — I am watching. Do that and I will point at the next step.');
        return this.finish(true, 'guided one step');
      }
      if (failures > 5) return this.finish(false, 'too many failed steps in a row');
    }

    return this.finish(true, undefined);
  }

  private record(action: Action, res: Observation) {
    if (res.ok && action.verb !== 'spotlight' && action.verb !== 'look' && action.verb !== 'screenshot' && action.verb !== 'wait') {
      this.applied.push(action);
    }
    this.audit.push({
      at: Date.now(),
      verb: action.verb,
      detail: describeAction(action),
      ok: res.ok,
      note: res.note,
      screenHash: res.screenHash ?? hashScreen(this.screen),
      changed: res.changed,
    });
  }

  private finish(ok: boolean, stopped?: string): RunResult {
    if (ok && !stopped) {
      // a trailing `look`/`wait` is bookkeeping, not the accomplishment
      const meaningful = [...this.audit].reverse().find((a) => !['look', 'screenshot', 'wait', 'spotlight'].includes(a.verb));
      if (this.o.mode === 'guide') this.say('That is the whole path — your turn now.');
      else if (meaningful) this.say(`Done — ${meaningful.note}.`);
    }
    this.emit({
      type: 'done',
      text: stopped ?? (ok ? 'done' : 'stopped'),
      data: { steps: this.steps, confirms: this.confirmsUsed },
      at: Date.now(),
    });
    return { ok, said: this.said, steps: this.steps, stopped, audit: this.audit, screen: this.screen, applied: this.applied };
  }
}

/** Handy for the UI: the screen as the model would see it. */
export function digest(screen: Screen): string {
  return screenDigest(screen);
}
