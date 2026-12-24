/**
 * The numbers that decide how much a person can do before something says no.
 *
 * They live here, apart from the server and apart from the phone, for one reason: a
 * limit that ends a conversation is the difference between an assistant and a demo, and
 * it should be impossible to lower one by accident without a test noticing.
 */
export const LIMITS = {
  /** runs allowed per address in one window — far beyond any real conversation */
  runsPerWindow: 600,
  /** the window itself */
  windowMs: 10 * 60_000,
  /** runs that may be in flight at once (a household, not a crowd) */
  parallelRuns: 40,
  /** how long after an answer a follow-up needs no wake word (the phone's default) */
  awakeDefaultMs: 45_000,
  /** the shortest and longest conversation window the app will accept */
  awakeMinMs: 10_000,
  awakeMaxMs: 300_000,
  /** how long a single run may take before the phone assumes it died */
  runDeadlineMs: 90_000,
} as const;

export type Limits = typeof LIMITS;
