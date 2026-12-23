/**
 * What a person is allowed to read.
 *
 * The loop is full of sentences written for whoever built it: provider names, model
 * ids, `.data/keys.json`, "no model key configured". They are useful in a log and
 * corrosive in a chat — the person asked for a video to play, not for a diagnosis
 * of the deployment. Worse, a message that names the plumbing is a message that
 * tells a stranger what to attack.
 *
 * So everything written to the screen or spoken out loud passes through here
 * first. The technical truth stays in the server log, where it belongs.
 */

/** Sentences that describe the deployment rather than the task. */
const INTERNAL: RegExp[] = [
  /\bapi[\s_-]?key\b/i,
  /\bNICK_[A-Z_]+\b/,
  /\b[A-Z][A-Z0-9_]{5,}_KEY\b/,
  /\.data\//i,
  /\blocalhost\b|127\.0\.0\.1/i,
  /\b(stack trace|traceback|TypeError|ReferenceError|undefined is not)\b/i,
  /\bENOENT\b|\bECONNREFUSED\b|\bETIMEDOUT\b/,
  // the sentence that started this: a person asking for a song was told about keys
  /\b(no|missing|invalid)\s+(model\s+)?(api\s+)?key\b/i,
  /\bnot configured\b/i,
  /\brecipes only\b/i,
  /\bquota (exceeded|exhausted)\b/i,
  // the vocabulary of this loop, not of a phone
  /\bplanner\b/i,
  /\brecipe source\b/i,
];

/**
 * A provider name is only machinery *next to* a key/config word: "what is Gemini"
 * is a question, "Gemini key rejected" is a diagnosis.
 */
function namesPlumbing(sentence: string): boolean {
  if (!/\b(gemini|groq|openrouter|ollama|supabase|render)\b/i.test(sentence)) return false;
  return /\b(key|token|env|environment|billing|quota|configured|deploy(ed|ment)?)\b/i.test(sentence);
}

/** What to say when there is nothing to say. */
export const NOT_SURE_YET =
  "I'm not sure how to do that yet. Tell me which app to open, or what to tap, and I'll try it that way.";

/** True when a sentence is about the machinery, not the task. */
export function isInternal(text: string): boolean {
  return INTERNAL.some((pattern) => pattern.test(text)) || namesPlumbing(text);
}

/**
 * A user-facing version of `text`.
 *
 * Sentences that mention the machinery are dropped; if that leaves nothing, the
 * caller gets a sentence a person can act on instead of an empty bubble.
 */
export function forUser(text: string, fallback = NOT_SURE_YET): string {
  const raw = String(text ?? '').trim();
  if (!raw) return '';

  const sentences = raw
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const kept = sentences.filter((s) => !isInternal(s));
  const clean = kept.join(' ').trim();
  if (clean) return clean;
  // every sentence was about the plumbing: say something useful instead
  return fallback;
}

/**
 * The same idea for an error a person caused (a wrong URL, a refused permission):
 * keep it short, keep it actionable, never show the internals.
 */
export function forUserError(text: string): string {
  const raw = String(text ?? '').trim();
  if (!raw) return 'Something went wrong. Try again.';
  const clean = forUser(raw, '');
  if (clean) return clean;
  if (/permission|denied|denied by user/i.test(raw)) return 'Android said no to that. Open Settings → Access and allow it, then ask again.';
  if (/not installed/i.test(raw)) return 'That app is not installed on this phone.';
  if (/timeout|timed out/i.test(raw)) return 'That took too long, so I stopped. Ask again and I will retry.';
  return 'That did not work. Try asking in a simpler way.';
}
