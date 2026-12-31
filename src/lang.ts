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
  [/[\u0B80-\u0BFF]/, 'ta-IN'],
  [/[\u0C80-\u0CFF]/, 'kn-IN'],
  [/[\u0D00-\u0D7F]/, 'ml-IN'],
  [/[\u0980-\u09FF]/, 'bn-IN'],
  [/[\u0A80-\u0AFF]/, 'gu-IN'],
  [/[\u0A00-\u0A7F]/, 'pa-IN'],
  [/[\u0600-\u06FF]/, 'ur-IN'],
];

const TELUGU_WORDS =
  /\b(chey|cheyi|cheyandi|chesi|aapu|pampu|chudu|chudandi|venakki|kindaki|paina|vaayinchu|chalu|vaddu|enti|emiti|ela|ekkada|kavali|ivvu|pilu|teesuko|chupinchu|cheppu|matladu|vinu|nuvvu|naku|naaku|meeru|gurinchi|kosam)\b/i;

const HINDI_WORDS =
  /\b(kholo|khol|karo|kar|bajao|baja|chalao|chala|bhejo|bhej|likho|likh|dikhao|dikha|ruko|roko|band|bat|kijiye|kijiya|hai|kya|kaise|kahan|mujhe|mera|tum|aap|chahiye|de|sunao|batao|padho)\b/i;

const TAMIL_WORDS = /\b(sey|seyya|seiyum|thira|thirakka|podu|podhum|enna|eppadi|enge|yaaru|sollu|pesu|paaru|vaanguka)\b/i;
const KANNADA_WORDS = /\b(madu|maadi|tere|tereyiri|beku|beda|heli|helu|nodbu|hogu|banni|eshtu|yake|yelli|yaru)\b/i;
const MALAYALAM_WORDS = /\b(cheyyu|cheyyam|thurakku|thura|venda|venam|parayu|kelkku|nokku|entha|enthu|evide|aaru)\b/i;

export type Lang = 'auto' | 'te-IN' | 'hi-IN' | 'en-IN' | 'ta-IN' | 'kn-IN' | 'ml-IN' | 'bn-IN' | 'gu-IN' | 'pa-IN' | 'ur-IN';

export const LANGS: Array<{ id: Lang; label: string; short: string }> = [
  { id: 'auto', label: 'Auto — answer in whatever I speak', short: 'Auto' },
  { id: 'te-IN', label: 'తెలుగు — Telugu', short: 'తెలుగు' },
  { id: 'hi-IN', label: 'हिन्दी — Hindi', short: 'हिन्दी' },
  { id: 'en-IN', label: 'English', short: 'English' },
  { id: 'ta-IN', label: 'தமிழ் — Tamil', short: 'தமிழ்' },
  { id: 'kn-IN', label: 'ಕನ್ನಡ — Kannada', short: 'ಕನ್ನಡ' },
  { id: 'ml-IN', label: 'മലയാളം — Malayalam', short: 'മലയാളം' },
  { id: 'bn-IN', label: 'বাংলা — Bengali', short: 'বাংলা' },
  { id: 'gu-IN', label: 'ગુજરાતી — Gujarati', short: 'ગુજરાતી' },
  { id: 'pa-IN', label: 'ਪੰਜਾਬੀ — Punjabi', short: 'ਪੰਜਾਬੀ' },
  { id: 'ur-IN', label: 'اردو — Urdu', short: 'اردو' },
];

/** The language of a piece of text: script first, then the romanised words. */
export function detectLang(text: string): Exclude<Lang, 'auto'> {
  for (const [pattern, tag] of SCRIPTS) if (pattern.test(text)) return tag as Exclude<Lang, 'auto'>;
  if (TELUGU_WORDS.test(text)) return 'te-IN';
  if (HINDI_WORDS.test(text)) return 'hi-IN';
  if (TAMIL_WORDS.test(text)) return 'ta-IN';
  if (KANNADA_WORDS.test(text)) return 'kn-IN';
  if (MALAYALAM_WORDS.test(text)) return 'ml-IN';
  return 'en-IN';
}

/**
 * Which language to listen in next.
 *
 * `auto` is a shortlist, not the browser's own locale: a Telugu speaker on an English
 * browser must still be heard. The last language that produced words wins; otherwise the
 * order is Telugu, English, Hindi, then the rest of the languages Nick speaks.
 */
export const AUTO_ORDER = ['te-IN', 'en-IN', 'hi-IN', 'ta-IN', 'kn-IN', 'ml-IN', 'bn-IN', 'ur-IN'] as const;

export function nextListenLang(chosen: Lang, lastHeard: string | null, turn: number): string {
  if (chosen !== 'auto') return chosen;
  if (lastHeard) return lastHeard;
  return AUTO_ORDER[turn % AUTO_ORDER.length];
}
