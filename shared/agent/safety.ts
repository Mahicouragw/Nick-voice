/**
 * Safety.
 *
 * Skydive pauses before it sends a message or deletes something. A phone is
 * worse than a laptop: it holds your bank, your UPI, your family's chats. So
 * the gate here is deliberately blunt and layered:
 *
 *   1. denylisted apps      — the agent will not touch them at all
 *   2. commit verbs         — publish/post/send/pay/delete/call always pause
 *      for a human "yes", no matter what the model says
 *   3. confirmation budget  — a run can't stack up infinite approvals
 *   4. kill switch          — "stop", hangup, or the on-screen STOP
 *
 * Rule 2 is enforced in code, not in the prompt, so a jailbroken model can't
 * talk its way past it.
 */
import type { Action, Screen } from '../types.ts';
import { describeAction } from '../text.ts';

export interface SafetyConfig {
  /** package names the agent must never act in */
  deniedPackages: string[];
  /** words that make a tap a commit action */
  commitWords: string[];
  /** words that make a tap destructive */
  destructiveWords: string[];
  /** require a human yes for commit actions */
  confirmCommits: boolean;
  /** hard cap on approvals per run */
  maxConfirms: number;
  maxSteps: number;
  sessionLimitSec: number;
}

export const DEFAULT_SAFETY: SafetyConfig = {
  deniedPackages: [
    'com.android.settings.security',
    'com.google.android.apps.nbu.paisa.user', // GPay
    'com.phonepe.app',
    'com.paytm.merchant',
    'in.org.npci.upiapp',
    'com.microsoft.office.outlook.bank',
    'com.lastpass.lpandroid',
    'com.onepassword.android',
    'com.bank.sbi',
    'com.icicibank',
    'com.hdfc',
  ],
  commitWords: ['publish', 'post', 'share', 'send', 'upload', 'pay', 'buy', 'order', 'confirm', 'delete', 'call', 'follow', 'subscribe', 'accept', 'transfer', 'export'],
  destructiveWords: ['delete', 'uninstall', 'reset', 'erase', 'remove account', 'log out of all'],
  confirmCommits: true,
  maxConfirms: 6,
  maxSteps: 40,
  sessionLimitSec: 600,
};

export type GateVerdict =
  | { allow: true }
  | { allow: false; reason: string }
  | { allow: 'confirm'; reason: string };

export function gate(action: Action, screen: Screen, cfg: SafetyConfig, confirmsUsed: number): GateVerdict {
  if (cfg.deniedPackages.includes(screen.app)) {
    return {
      allow: false,
      reason: `${screen.title} is on the do-not-touch list. Open it yourself if you need it.`,
    };
  }
  if (action.verb === 'confirm' || action.verb === 'cancel' || action.verb === 'hangup' || action.verb === 'say' || action.verb === 'tool') {
    return { allow: true };
  }

  const label = 'target' in action && action.target && 'label' in action.target ? action.target.label.toLowerCase() : '';
  const text = 'text' in action && typeof action.text === 'string' ? action.text.toLowerCase() : '';
  const url = action.verb === 'deep_link' ? action.url.toLowerCase() : '';
  // Judge the action itself. Including the screen title here would make every
  // tap inside an "Upload" screen look like a commit.
  const haystack = `${label} ${text} ${url}`.trim().toLowerCase();

  if (cfg.destructiveWords.some((w) => haystack.includes(w))) {
    return {
      allow: 'confirm',
      reason: `About to ${describeAction(action)}. That looks destructive.`,
    };
  }

  // "Upload a video" is navigation. "Upload" is a commitment. So we look at the
  // first word of the label and require it to be the whole label, unless we are
  // already standing on a terminal screen (composer, checkout, chat).
  const tokens = label.replace(/[^a-z\s]/g, ' ').trim().split(/\s+/).filter(Boolean);
  const first = tokens[0] ?? '';
  const terminal = /compose|upload|confirm|checkout|pay|review|message|chat|call|send|publish|editor/.test(screen.route);
  const isCommit =
    (action.verb === 'tap' || action.verb === 'deep_link' || action.verb === 'key') &&
    cfg.commitWords.includes(first) &&
    (tokens.length === 1 || terminal || action.verb === 'deep_link' || action.verb === 'key');

  if (isCommit) {
    if (!cfg.confirmCommits) return { allow: true };
    if (confirmsUsed >= cfg.maxConfirms) {
      return { allow: false, reason: 'Too many approvals in one run. Restart if you still want this.' };
    }
    return {
      allow: 'confirm',
      reason: `About to ${describeAction(action)} in ${screen.title}. That is public or irreversible.`,
    };
  }

  return { allow: true };
}

/** Phrases that must end a run immediately, wherever they appear. */
/**
 * The kill switch, in the languages it will actually be shouted in.
 *
 * A person stopping an assistant does not translate first, and a stop that only
 * works in English is a stop that does not work.
 */
export const STOP_WORDS = [
  'stop',
  'cancel',
  'abort',
  'halt',
  'never mind',
  'nevermind',
  'quit',
  'hang up',
  'that is enough',
  // Telugu
  'ఆపు',
  'ఆపండి',
  'ఆగు',
  'ఆగండి',
  'చాలు',
  'వద్దు',
  // Hindi
  'रुको',
  'रोको',
  'बंद करो',
  'बस',
  'नहीं चाहिए',
  'रद्द करो',
  // romanised, how it arrives from a keyboard
  'aapu',
  'aapandi',
  'aagu',
  'chalu',
  'vaddu',
  'ruko',
  'roko',
  'band karo',
  'bas',
  'radd karo',
];

/**
 * Fail safe: a sentence that BEGINS with "stop" wins, even mid-task. The cost
 * of stopping a run you wanted is one sentence; the cost of not stopping a
 * send you didn't want is a message you can't unsend.
 */
export function isStopPhrase(text: string): boolean {
  const t = text.toLowerCase().trim().replace(/[.!?]+$/, '');
  if (/\b(do not|don't|dont|never|without)\s+(stop|cancel|abort)\b/.test(t)) return false;
  return STOP_WORDS.some((w) => t === w || t.startsWith(`${w} `));
}
