/**
 * The language a sentence is written in — the browser's copy of `Voice.detect` on Android.
 *
 * One rule in both places, because the same person uses both: Telugu in, Telugu out. The
 * script is the honest signal; the romanised keywords matter because most people dictate
 * "open chey", "youtube kholo" in Latin letters and would otherwise be answered in English.
 */
const SCRIPTS: Array<[RegExp, string]> = [
  [/[\u0C00-\u0C7F]/, 'te-IN'],
  [/[\u0900-\u097F]/, 'hi-IN'],
  [/[\u0980-\u09FF]/, 'bn-IN'],
  [/[\u0B80-\u0BFF]/, 'ta-IN'],
  [/[\u0C80-\u0CFF]/, 'kn-IN'],
  [/[\u0D00-\u0D7F]/, 'ml-IN'],
];

const TELUGU_WORDS =
  /\b(chey|cheyi|cheyandi|chesi|aapu|pampu|chudu|chudandi|venakki|kindaki|paina|vaayinchu|chalu|vaddu|enti|emiti|ela|ekkada|kavali|ivvu|pilu|teesuko|chupinchu|cheppu|matladu|vinu|nuvvu|naku|naaku|meeru|gurinchi|kosam)\b/i;

const HINDI_WORDS =
  /\b(kholo|khol|karo|kar|bajao|baja|chalao|chala|bhejo|bhej|likho|likh|dikhao|dikha|ruko|roko|band|bat|kijiye|kijiya|hai|kya|kaise|kahan|mujhe|mera|tum|aap|chahiye|de|sunao|batao|padho)\b/i;

export type Lang = 'auto' | 'te-IN' | 'hi-IN' | 'en-IN';

export const LANGS: Array<{ id: Lang; label: string; short: string }> = [
  { id: 'auto', label: 'Auto — answer in whatever I speak', short: 'Auto' },
  { id: 'te-IN', label: 'తెలుగు — Telugu', short: 'తెలుగు' },
  { id: 'hi-IN', label: 'हिन्दी — Hindi', short: 'हिन्दी' },
  { id: 'en-IN', label: 'English', short: 'English' },
];

/** The language of a piece of text: script first, then the romanised words. */
export function detectLang(text: string): 'te-IN' | 'hi-IN' | 'en-IN' {
  for (const [pattern, tag] of SCRIPTS) if (pattern.test(text)) return tag as 'te-IN' | 'hi-IN' | 'en-IN';
  if (TELUGU_WORDS.test(text)) return 'te-IN';
  if (HINDI_WORDS.test(text)) return 'hi-IN';
  return 'en-IN';
}

/**
 * Which language to listen in next.
 *
 * `auto` is a shortlist, not the browser's own locale: a Telugu speaker on an English
 * browser must still be heard. The last language that produced words wins; otherwise the
 * order is Telugu, English, Hindi.
 */
export const AUTO_ORDER = ['te-IN', 'en-IN', 'hi-IN'] as const;

export function nextListenLang(chosen: Lang, lastHeard: string | null, turn: number): string {
  if (chosen !== 'auto') return chosen;
  if (lastHeard) return lastHeard;
  return AUTO_ORDER[turn % AUTO_ORDER.length];
}
