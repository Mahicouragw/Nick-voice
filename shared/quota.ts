/**
 * The free allowance, in one place.
 *
 * Skydive gives a fixed amount of talking per week and resets it on a schedule, and that is a
 * fairer shape than "unlimited until the bill arrives": everyone gets the same, nobody is asked
 * for a card, and the limit is visible instead of surprising. This module is the arithmetic —
 * no server, no phone — so the rule can be tested exactly.
 *
 * The numbers, as asked for: five hours of talking a week, one session no longer than five
 * minutes, and the clock starts again seven days after the week began.
 */

export interface QuotaConfig {
  /** talking allowed per week, in seconds */
  weeklySeconds: number;
  /** one session is cut here */
  sessionSeconds: number;
  /** how long a "week" is */
  weekMs: number;
}

export const QUOTA: QuotaConfig = {
  weeklySeconds: 5 * 60 * 60,
  sessionSeconds: 5 * 60,
  weekMs: 7 * 24 * 60 * 60_000,
};

export interface Ledger {
  /** when this week began, ms since epoch */
  since: number;
  /** seconds already spoken this week */
  usedSeconds: number;
}

export interface Standing {
  /** seconds left this week (never below zero) */
  remainingSeconds: number;
  /** ms until the week resets and the allowance comes back */
  resetInMs: number;
  /** may a new session start at all? */
  canStart: boolean;
  /** how long a session started now may run, in seconds */
  sessionSeconds: number;
}

export function freshLedger(now: number): Ledger {
  return { since: now, usedSeconds: 0 };
}

/** Roll the ledger over when the week has ended. Pure: returns a new ledger. */
export function rollOver(ledger: Ledger, now: number, cfg: QuotaConfig = QUOTA): Ledger {
  if (now - ledger.since < cfg.weekMs) return ledger;
  // whole weeks, so a phone that was off for a month does not get four allowances at once
  const weeks = Math.floor((now - ledger.since) / cfg.weekMs);
  return { since: ledger.since + weeks * cfg.weekMs, usedSeconds: 0 };
}

export function standing(ledger: Ledger, now: number, cfg: QuotaConfig = QUOTA): Standing {
  const current = rollOver(ledger, now, cfg);
  const remaining = Math.max(0, cfg.weeklySeconds - current.usedSeconds);
  return {
    remainingSeconds: remaining,
    resetInMs: Math.max(0, current.since + cfg.weekMs - now),
    canStart: remaining > 0,
    sessionSeconds: Math.min(cfg.sessionSeconds, remaining),
  };
}

/** Add what a session actually used. Pure. */
export function spend(ledger: Ledger, seconds: number, now: number, cfg: QuotaConfig = QUOTA): Ledger {
  const current = rollOver(ledger, now, cfg);
  const used = Math.max(0, Math.min(seconds, cfg.sessionSeconds));
  return { since: current.since, usedSeconds: Math.min(cfg.weeklySeconds, current.usedSeconds + used) };
}

/**
 * The limit, in the words a person needs — never "quota exceeded".
 *
 * Two short sentences: what is left, and when it comes back. The same sentence is used by the
 * phone, so the app and the server cannot disagree.
 */
export function quotaSentence(s: Standing): string {
  const hours = Math.floor(s.remainingSeconds / 3600);
  const minutes = Math.round((s.remainingSeconds % 3600) / 60);
  const left = hours > 0 ? `${hours} h ${minutes} min` : `${minutes} min`;
  if (s.canStart) return `Free time left this week: ${left}.`;
  const days = Math.ceil(s.resetInMs / (24 * 60 * 60_000));
  return `That is the free time used up for this week — it comes back in ${days} day${days === 1 ? '' : 's'}.`;
}

/** "1:05" — for a countdown in Settings. */
export function clock(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
