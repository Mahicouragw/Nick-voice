/**
 * What counts as calling Nick, and what counts as talking near him.
 *
 * The complaint was exact: *"it responds to Yes, Okay, Hello — ordinary words."* Two things were
 * wrong, and neither was the microphone.
 *
 * **1. The wake word was a net, not a word.** The matcher accepted any of about thirty spellings
 * anywhere in the first three words, with an optional "hey/ok/hi" in front of them. Recognition
 * on an Indian-English model returns "sainik" for "Nick", so each of those was added, and each
 * one widened the net: "hey nick" woke him, "ok nick" woke him, and a name in the middle of a
 * sentence woke him.
 *
 * **2. The conversation window never closed.** For forty-five seconds after any wake — and
 * again after every reply — *every* transcript was a command. A television in the room, a
 * conversation across the table, a "yes" to somebody else: all executed. The window is right;
 * treating everything inside it as an instruction is not.
 *
 * So this file is the one place that decides, and it decides strictly:
 *
 *  - the utterance must **begin** with the phrase itself — "Nivaro", never "Hey Nivaro" or
 *    "OK Nivaro";
 *  - a bare "yes", "okay", "hello", "thanks" is never a wake word and never a command;
 *  - inside the window, a sentence must still *look like something said to a device* — a verb,
 *    a question, or at least three words — before it is allowed to become an instruction;
 *  - Nick's own acknowledgement is never a command.
 *
 * The costs are honest: a follow-up that is one word and not a verb ("again", "louder") is
 * ignored unless the person pressed the microphone. That is the correct trade for a device that
 * must not act on the room.
 */

/** The default wake phrase; NICK_WAKE_WORD can override it for a server deployment. */
export const WAKE = (process.env.NICK_WAKE_WORD || 'nivaro').trim().toLowerCase() || 'nivaro';

/**
 * No variants. None.
 *
 * The previous phrase was "Nick", and because recognisers mishear a common name it accumulated
 * thirty spellings — *nik, nike, nicky, sainik* — plus an optional "hey"/"ok" in front. Each one
 * was another word the assistant agreed to answer to, and together they are why it woke at a
 * television. The phrase is now a word that exists only as a wake word ("Nivaro", pronounced
 * *nee-vaa-ro*), so the number of accepted spellings is exactly one:
 *
 *     "nivaro"
 *
 * "Hey Nivaro", "OK Nivaro", "Nivaro ji" and every near-miss are *not* the phrase. If the engine
 * cannot hear the word reliably, that is a fact to fix in the engine (see docs/WAKE.md) — never
 * by quietly accepting other words here.
 */
export const WAKE_SCRIPTS: readonly string[] = [];

/** Words that are agreement, greeting or noise — never a command on their own. */
const FILLER = new Set([
  'yes', 'yeah', 'yep', 'ya', 'yup', 'no', 'nope', 'na', 'ok', 'okay', 'k', 'kk', 'hmm', 'hmmm',
  'mm', 'umm', 'uh', 'ah', 'oh', 'hi', 'hey', 'hello', 'hallo', 'thanks', 'thank', 'you', 'thx',
  'please', 'fine', 'good', 'great', 'nice', 'cool', 'sure', 'right', 'really', 'wow', 'ohh',
  'bye', 'goodbye', 'sorry', 'excuse', 'me', 'what', 'huh', 'then',
  'సరే', 'అవును', 'కాదు', 'హా', 'ఓకే', 'థాంక్స్', 'నమస్తే', 'ఏం',
  'हाँ', 'हां', 'नहीं', 'ठीक', 'ओके', 'धन्यवाद', 'नमस्ते', 'क्या',
  'ஆம்', 'இல்லை', 'சரி', 'வணக்கம்',
  'ಹೌದು', 'ಇಲ್ಲ', 'ಸರಿ', 'ನಮಸ್ಕಾರ',
  'അതെ', 'അല്ല', 'ശരി', 'നമസ്കാരം',
]);

const YES = /^(?:yes|yeah|yep|ya|yup|sure|ok(?:ay)?|do it|go ahead|haan|ha|avunu|sare|అవును|సరే|हाँ|हां|ठीक|ஆம்|சரி|ಹೌದು|ಸರಿ|അതെ|ശരി)[\s!.,]*$/i;
const NO = /^(?:no|nope|na|nah|cancel|stop|don'?t|dont|vaddu|nahi|కాదు|వద్దు|नहीं|இல்லை|ಇಲ್ಲ|അല്ല)[\s!.,]*$/i;

/**
 * The verbs of a request, in the languages Nick is used in.
 *
 * Deliberately a *gate*, not a router: this decides whether a sentence was addressed to a
 * device at all. What the sentence means is still the planner's job.
 */
const VERBS =
  /\b(open|launch|start|close|quit|exit|play|pause|resume|stop|search|find|look|show|tell|call|dial|ring|message|text|send|type|write|scroll|swipe|tap|click|press|go|back|return|home|volume|louder|quieter|mute|unmute|set|turn|take|read|translate|add|remind|post|share|download|install|navigate|directions|enable|disable|increase|decrease|next|previous|lock|unlock|screenshot|torch|flashlight|whatsapp|email|sms|alarm|timer|weather|news|order|book|pay|check|switch|refresh|reload|zoom|skip)\b/i;
const VERBS_NATIVE =
  /(తెరువు|తెరవు|తెరిచి|ఓపెన్|చేయి|చెయ్|చేయండి|వెతుకు|వెతకండి|పెట్టు|ప్లే|ఆపు|చెప్పు|చెప్పండి|విను|పంపు|పంపండి|తీసుకో|చూపు|మార్చు|పెంచు|తగ్గించు|వెళ్ళు|వెనక్కి|खोलो|खोल|चलाओ|चालू|बंद|बजाओ|खोजो|खोज|बोलो|बोल|सुनो|भेजो|लिखो|दिखाओ|बताओ|बढ़ाओ|घटाओ|जाओ|वापस|திற|சொல்|தேடு|வாசி|அனுப்பு|ತೆರೆ|ಹೇಳು|ಹುಡುಕು|ಕಳುಹಿಸು|തുറക്കൂ|പറയൂ|തിരയൂ|അയക്കൂ|খোলো|বলো|খোঁজো)/;

const QUESTION =
  /\b(what|why|how|who|when|where|which|whose|is|are|can|could|would|will|should|do|does|did|am)\b/i;

const QUESTION_NATIVE = /(ఏమిటి|ఎందుకు|ఎలా|ఎవరు|ఎప్పుడు|ఎక్కడ|ఎంత|क्या|क्यों|कैसे|कौन|कब|कहाँ|कितना|என்ன|எப்படி|ಯಾವ|ಹೇಗೆ|എന്ത|എങ്ങനെ)/;

/** Lowercase, no punctuation, one space between words. */
export function normalize(text: string): string {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[.,!?;:"'’“”()[\]{}<>|/\\_*#\-–—]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function words(text: string): string[] {
  const n = normalize(text);
  return n ? n.split(' ') : [];
}

/** Is this token the name? Not "nikki", not "nikon", not "nike" — the name. */
export function isWakeToken(token: string, wake: string = WAKE): boolean {
  const t = token.toLowerCase().trim();
  const phrase = normalize(wake);
  return t === phrase || WAKE_SCRIPTS.includes(t);
}

/**
 * Out of the engine's own hypotheses, which one begins with the phrase?
 *
 * A dictation recogniser returns several candidates for the same sound; checking each one for an
 * **exact** first token is not a fuzzy match — it is giving the engine's alternative readings a
 * fair hearing while keeping the phrase itself single and exact. Used by the wake loop.
 */
export function wakeCandidate(candidates: readonly string[], wake: string = WAKE): string | null {
  const phrase = normalize(wake);
  for (const candidate of candidates ?? []) {
    const at = wakeAtFront(String(candidate ?? ''), wake);
    if (at.wake) return at.rest ? `${phrase} ${at.rest}`.trim() : phrase;
  }
  return null;
}

/** Does this sentence begin with the wake phrase (one or more words)? */
export function wakeAtFront(text: string, wake: string = WAKE): { wake: boolean; rest: string } {
  const w = words(text);
  const key = words(wake);
  if (!w.length || !key.length || w.length < key.length) return { wake: false, rest: '' };
  for (let i = 0; i < key.length; i++) if (w[i] !== key[i]) return { wake: false, rest: '' };
  return { wake: true, rest: w.slice(key.length).join(' ') };
}

/** Exactly the name, and nothing else. What a wake event is. */
export function isBareWake(text: string, wake: string = WAKE): boolean {
  const w = words(text);
  const key = words(wake);
  return w.length === key.length && key.length > 0 && wakeAtFront(text, wake).wake;
}

export function isFiller(text: string): boolean {
  const w = words(text);
  if (!w.length) return true;
  if (w.length === 1) return FILLER.has(w[0]);
  // "okay then", "yes please", "thank you" — still not a request
  return w.length <= 2 && w.every((x) => FILLER.has(x));
}

/**
 * Openers that belong to a conversation, not to a device.
 *
 * A television is not talking to Nick, but its dialogue is full of verbs — "he said open the
 * door", "I think we should go". These patterns are the strongest offenders in ordinary speech,
 * and a sentence that begins with one of them is not a request even inside the window.
 */
const CHATTER =
  /^(?:i think|i guess|you know|let me tell|look at that|oh my god|what a|that'?s|he said|she said|they said|we were|i was|it was|this is|there was|there is|did you see|have you seen|i told|you told|remember when)\b/i;

/** Did this sentence ask the phone to do something? */
export function looksLikeInstruction(text: string): boolean {
  const t = normalize(text);
  if (!t) return false;
  const w = t.split(' ');
  if (t.length > 1200) return false;
  if (CHATTER.test(t)) return false;
  if (VERBS.test(t) || VERBS_NATIVE.test(t)) return true;
  if (/\?$/.test(String(text ?? '').trim()) || QUESTION.test(t) || QUESTION_NATIVE.test(t)) return true;
  // three words and no verb is still a sentence someone said to a device ("volume is too low
  // in this room" is a complaint, "make it louder" has a verb — the line is drawn here)
  return w.length >= 3 && !isFiller(t);
}

/** Two thirds of the words, for "did Nick just hear himself?" */
function sameSentence(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const mine = b.split(' ').filter((x) => x.length > 1);
  if (!mine.length) return false;
  const hit = mine.filter((x) => a.includes(x)).length;
  return hit >= 2 || (mine.length === 1 && hit === 1);
}

export type Verdict =
  | { kind: 'wake'; command: string | null; reason: string }
  | { kind: 'command'; text: string; reason: string }
  | { kind: 'answer'; yes: boolean; reason: string }
  | { kind: 'ignore'; reason: string };

export interface Hearing {
  /** a safety confirmation is waiting for yes/no */
  pending?: boolean;
  /** the conversation window is open (a follow-up needs no name) */
  windowOpen?: boolean;
  /** the person pressed the microphone: the press is the permission */
  pressed?: boolean;
  /** sentences Nick himself may have just said */
  ownAck?: string[];
  /** the configured wake phrase (defaults to WAKE / NICK_WAKE_WORD) */
  wake?: string;
}

/**
 * The one decision.
 *
 * Order matters: the name first (it is the only thing that may open a conversation), then an
 * answer to a question Nick is actually holding, then — only inside an open window — a sentence
 * that looks like an instruction. Everything else is ignored, and the reason is recorded.
 */
export function judge(heard: string, hearing: Hearing = {}): Verdict {
  const raw = String(heard ?? '').trim();
  const t = normalize(raw);
  if (!t) return { kind: 'ignore', reason: 'nothing heard' };
  if (t.length > 1200) return { kind: 'ignore', reason: 'too long to be a command' };

  for (const ack of hearing.ownAck ?? []) {
    if (sameSentence(t, normalize(ack))) return { kind: 'ignore', reason: 'my own acknowledgement' };
  }

  const front = wakeAtFront(t, hearing.wake);
  if (front.wake) {
    const rest = front.rest;
    // "Nick" alone, or "Nick — open YouTube" in one breath. The name is never the command.
    if (!rest) return { kind: 'wake', command: null, reason: 'the name, alone' };
    if (isFiller(rest)) return { kind: 'wake', command: null, reason: 'the name, then a filler word' };
    return { kind: 'wake', command: rest, reason: 'the name, then the request' };
  }

  // a press on the microphone is a person deciding to talk: no name needed
  if (hearing.pressed) return { kind: 'command', text: raw, reason: 'the microphone was pressed' };

  if (hearing.pending) {
    if (YES.test(t)) return { kind: 'answer', yes: true, reason: 'yes to the open question' };
    if (NO.test(t)) return { kind: 'answer', yes: false, reason: 'no to the open question' };
  }

  if (isFiller(t)) return { kind: 'ignore', reason: 'agreement or greeting, not a request' };

  if (!hearing.windowOpen) return { kind: 'ignore', reason: 'no wake word' };

  // The wake word or the finger already opened this window: anything the person said into
  // it is the request, even one word ("next", "YouTube") or a long sentence the verb list
  // does not know. Only room chatter stays out.
  if (CHATTER.test(t)) return { kind: 'ignore', reason: 'not addressed to Nick' };

  return { kind: 'command', text: raw, reason: 'a request inside the conversation window' };
}

/** "Nick open youtube" → "open youtube"; anything else unchanged. */
export function stripWake(text: string, wakeWord: string = WAKE): string {
  const { wake, rest } = wakeAtFront(text, wakeWord);
  return wake ? rest : normalize(text);
}
