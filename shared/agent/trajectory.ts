/**
 * Trajectories — the compounding part.
 *
 * A model plan is expensive and non-deterministic. Most of what a phone user
 * asks is the same twenty things on the same twenty screens. So when a plan
 * *works*, keep the path: same goal, same route in the same app → replay it
 * without asking a model at all.
 *
 * The cache is deliberately timid. It replays only when the label the first
 * step needs is actually on the screen in front of it, every replayed action
 * still goes through the safety gate, and two failures retire the path for
 * good. A cache that guesses is worse than no cache.
 *
 * Because the stored shape is just (goal, screen digest, steps), the same rows
 * double as a fine-tuning set — see server/training.ts and docs/FINE-TUNE.md.
 */
import type { Action, Screen, Target } from '../types.ts';
import { screenDigest } from '../text.ts';
import type { Plan, PlanContext, Planner } from './planner.ts';

/** Steps that describe the runtime, not the way through an app. */
const RUNTIME_ONLY = new Set(['say', 'look', 'wait', 'screenshot', 'spotlight', 'confirm', 'cancel', 'hangup', 'tool']);

export interface Trajectory {
  /** `${route}::${normalized goal}` */
  id: string;
  goal: string;
  route: string;
  /** what the screen looked like when the path was recorded */
  digest: string;
  steps: Action[];
  successes: number;
  failures: number;
  updatedAt: string;
}

/** Lowercase, strip punctuation and filler so "Go Home!" and "go home" are one key. */
export function normalizeGoal(goal: string): string {
  return goal
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    // the wake word is noise in a goal whether it is said alone or in a sentence
    .replace(/\b(please|kindly|nick|nivaro|can you|could you|now|then)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function trajectoryId(route: string, goal: string): string {
  return `${route}::${normalizeGoal(goal)}`;
}

/**
 * Reduce an executed action list to something worth replaying. Returns null
 * when nothing real happened — a run made of looks and waits teaches us nothing.
 */
export function distill(steps: Action[]): Action[] | null {
  const kept = steps.filter((s) => !RUNTIME_ONLY.has(s.verb));
  return kept.length ? kept : null;
}

function targetOf(action: Action): Target | undefined {
  return 'target' in action ? action.target : undefined;
}

/** Does this label exist on the screen as it is right now? */
export function findLabel(screen: Screen, target: Target | undefined): boolean {
  if (!target) return true;
  if ('x' in target) return true;
  if ('nodeId' in target) return screen.nodes.some((n) => n.id === target.nodeId);
  const needle = target.label.toLowerCase();
  const hits = screen.nodes.filter(
    (n) => n.label.toLowerCase().includes(needle) && (!target.role || n.role === target.role) && (n.clickable || n.editable || n.role === 'text'),
  );
  return hits.length > (target.nth ?? 0);
}

export interface ReplayVerdict {
  ok: boolean;
  reason?: string;
}

/**
 * Cheap up-front check: only the *next* action has to be possible right now.
 * Step two can't be judged until step one lands — that is the runner's job, and
 * if a replayed step fails the path is retired rather than guessed at.
 */
export function replayable(steps: Action[], screen: Screen): ReplayVerdict {
  if (!steps.length) return { ok: false, reason: 'empty path' };
  const next = steps[0];
  if (next) {
    const target = targetOf(next);
    if (!findLabel(screen, target)) {
      const label = target && 'label' in target ? target.label : 'the first control';
      return { ok: false, reason: `"${label}" isn't on this screen` };
    }
  }
  return { ok: true };
}

export interface TrajectorySource {
  /** newest-first list of everything we know */
  all(): Trajectory[];
  get(id: string): Trajectory | undefined;
}

export function lookup(src: TrajectorySource, route: string, goal: string): Trajectory | undefined {
  return src.get(trajectoryId(route, goal)) ?? src.get(`${route}::${normalizeGoal(goal)}`);
}

/**
 * A planner wrapper. Cache hit → the stored steps, labelled honestly.
 * Cache miss or a stale screen → the real planner, untouched.
 */
export class CachedPlanner implements Planner {
  name: string;
  canRepair: boolean;
  /** set when the returned plan came from the cache, so the run can be credited */
  replayed?: Trajectory;

  constructor(
    private inner: Planner,
    private source: TrajectorySource,
    private opts: { onSkip?: (t: Trajectory, reason: string) => void; maxFailures?: number } = {},
  ) {
    this.name = `${inner.name}+trajectories`;
    this.canRepair = inner.canRepair;
  }

  async plan(ctx: PlanContext): Promise<Plan> {
    const maxFailures = this.opts.maxFailures ?? 2;
    const hit = lookup(this.source, ctx.screen.route, ctx.goal);
    if (hit && hit.failures < maxFailures) {
      const verdict = replayable(hit.steps, ctx.screen);
      if (verdict.ok) {
        this.replayed = hit;
        return {
          say:
            hit.successes > 0
              ? `I've done this before — replaying the path that worked (${hit.successes}×).`
              : "I learned this one earlier — replaying the path that worked.",

          steps: hit.steps.map((s) => ({ ...s })),
          source: 'trajectory',
          recipeId: hit.id,
        };
      }
      this.opts.onSkip?.(hit, verdict.reason ?? 'screen moved on');
    }
    return this.inner.plan(ctx);
  }

  repair(ctx: PlanContext): Promise<Plan | null> {
    return this.inner.repair(ctx);
  }
}

/** The record we save after a run that worked. */
export function trajectoryFrom(goal: string, screen: Screen, steps: Action[], now = new Date()): Trajectory | null {
  const kept = distill(steps);
  if (!kept) return null;
  return {
    id: trajectoryId(screen.route, goal),
    goal,
    route: screen.route,
    digest: screenDigest(screen),
    steps: kept,
    successes: 0,
    failures: 0,
    updatedAt: now.toISOString(),
  };
}
