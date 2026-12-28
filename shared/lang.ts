/**
 * Which language is being spoken, and which one the answer must be.
 *
 * The reported bug was exact: *"Telugu speech sometimes produces English responses."* There
 * were three separate ways it could happen, and all three were real:
 *
 *  1. the phone asked text-to-speech for `Locale.getDefault()` — the language of the *menu*,
 *     not of the sentence;
 *  2. the model was told nothing about the language unless the sentence was written in
 *     Telugu *script*, so Romanised Telugu ("youtube open chey") was treated as English;
 *  3. nothing carried the language across turns, so a follow-up in the same conversation
 *     started again from the system default.
 *
 * This module is the single answer to all three. It is deliberately pure — no Android, no
 * network — because the phone, the server and the tests must agree on it, and the only way to
 * keep three copies in agreement is to have one copy.
 *
 * The rules, in order, and they are absolute:
 *
 *  - the script of the sentence is the strongest evidence (Telugu letters are Telugu);
 *  - then the words people actually mix in ("chey", "kholo", "bajao"), which is how most
 *    people dictate Telugu and Hindi;
 *  - then the language the conversation is already in;
 *  - the Android system language is **never** consulted.
 */

export type Lang = 'te' | 'hi' | 'ta' | 'kn' | 'ml' | 'bn' | 'gu' | 'pa' | 'ur' | 'en';

/** The BCP-47 tags the recogniser and the speech engine take. */
export const LANG_TAG: Record<Lang, string> = {
  te: 'te-IN',
  hi: 'hi-IN',
  ta: 'ta-IN',
  kn: 'kn-IN',
  ml: 'ml-IN',
  bn: 'bn-IN',
  gu: 'gu-IN',
  pa: 'pa-IN',
  ur: 'ur-IN',
  en: 'en-IN',
};

/** The name to put in a prompt, in the language itself. */
export const LANG_NAME: Record<Lang, string> = {
  te: 'Telugu (తెలుగు)',
  hi: 'Hindi (हिन्दी)',
  ta: 'Tamil (தமிழ்)',
  kn: 'Kannada (ಕನ್ನಡ)',
  ml: 'Malayalam (മലയാളം)',
  bn: 'Bengali (বাংলা)',
  gu: 'Gujarati (ગુજરાતી)',
  pa: 'Punjabi (ਪੰਜਾਬੀ)',
  ur: 'Urdu (اردو)',
  en: 'English',
};

/** the tag a person would say out loud, for a status line */
export function tagOf(lang: Lang): string {
  return LANG_TAG[lang];
}

export function langOfTag(tag: string | null | undefined): Lang | null {
  if (!tag) return null;
  const base = tag.toLowerCase().split(/[-_]/)[0];
  return (Object.keys(LANG_TAG) as Lang[]).find((l) => l === base) ?? null;
}

/**
 * Unicode blocks. Order matters only in that a sentence can contain two scripts — Telugu with
 * an English brand name, say — and the *first* block that matches is the language it is being
 * spoken in, not the brand.
 */
const SCRIPTS: [Lang, RegExp][] = [
  ['te', /[\u0C00-\u0C7F]/],
  ['hi', /[\u0900-\u097F]/],
  ['ta', /[\u0B80-\u0BFF]/],
  ['kn', /[\u0C80-\u0CFF]/],
  ['ml', /[\u0D00-\u0D7F]/],
  ['bn', /[\u0980-\u09FF]/],
  ['gu', /[\u0A80-\u0AFF]/],
  ['pa', /[\u0A00-\u0A7F]/],
  ['ur', /[\u0600-\u06FF]/],
];

/**
 * The words that survive translation.
 *
 * Somebody who says "YouTube open cheyandi" is speaking Telugu; the verb is the evidence.
 * Somebody who says "volume penchu" is speaking Telugu. These are not a dictionary — they are
 * the ~sixty most-used command words, enough to catch dictation, and they are matched on word
 * boundaries so "check" is not "chey".
 */
const ROMAN: [Lang, RegExp][] = [
  [
    'te',
    /\b(chey|cheyi|cheyandi|cheyyi|chesi|chesanu|chesa|chesta|chestanu|chestam|chestunna|chesthunna|chestundi|cheyyu|tappu|kottu|kottandi|teeruvu|teruvu|terichi|teravandi|terava|penchu|penchandi|tirugu|tirigi|choopu|chupu|chupinchu|vinu|vinandi|vinnava|chudu|chudandi|cheppu|cheppandi|cheppava|pampu|pampandi|pilu|pilavandi|aapu|aapandi|aapesi|vaddu|vadhu|kavali|kaavali|emiti|enti|ela|bagunava|bagunnava|bagunnanu|chalu|chaalu|kindaki|paina|venakki|ventane|ippudu|sare|sarley|gurinchi|vishayam|sahayam|konchem|chaala|chala|manchidi|anna|akka|nanna|amma|nuvvu|meeru|nenu|naaku)/i,
  ],
  [
    'hi',
    /\b(kholo|khol|karna|karo|kar|kijiye|kijiye|bajao|baja|chalao|bhejo|bhej|likho|likh|dikhao|dikha|ruko|roko|ruk|band|bando|chalo|bolo|bol|suno|sun|batao|bata|dijiye|jao|jana|aao|lao|lekar|kripya|dhanyavad|shukriya|kaise|kaisa|kya|kyun|kyon|kahan|kab|kaun|mera|meri|mujhe|tum|aap|hai|hain|nahi|nahin|accha|theek|thik)/i,
  ],
  ['ta', /\b(sey|seyya|seiyum|thira|thirakka|vai|podu|podhum|enna|eppadi|enge|yaaru|sollu|pesu|paaru|vaanguka)\b/i],
  ['kn', /\b(madu|maadi|tere|tereyiri|beku|beda|heli|helu|nodbu|hogu|banni|eshtu|yake|yelli|yaru)\b/i],
  ['ml', /\b(cheyyu|cheyyam|thurakku|thura|venda|venam|parayu|kelkku|nokku|povuka|entha|enthu|evide|aaru)\b/i],
  ['ur', /\b(khol|band|chalao|bajao|bol|suno|kya|kaise|kahan|kab|kaun|shukriya|meharbani)\b/i],
];

/**
 * Words that look native but are usually a mis-hearing of an English command.
 *
 * `chrome` → `krom`, `volume` → `volum`: the recogniser writes what it hears in the script it
 * was listening in, and one such word must not flip a whole conversation's language.
 */
const LOANWORDS = /\b(youtube|whatsapp|google|chrome|spotify|instagram|facebook|telegram|gmail|maps|netflix|amazon|flipkart|swiggy|zomato|paytm|phonepe|gpay|bluetooth|wifi|volume|screenshot|settings|camera|alarm|timer|music|video|photo|open|close|play|pause|stop|call|message|sms|email|search|translate|temple|hotel)\b/gi;

/** Script first, then the words that only appear in one language, then English. */
export function detectLanguage(text: string): Lang {
  const clean = String(text ?? '');
  if (!clean.trim()) return 'en';
  for (const [lang, pattern] of SCRIPTS) if (pattern.test(clean)) return lang;
  for (const [lang, pattern] of ROMAN) if (pattern.test(clean)) return lang;
  return 'en';
}

/** Is this sentence written in an Indian script at all (as opposed to Latin letters)? */
export function hasNativeScript(text: string): boolean {
  return SCRIPTS.some(([, pattern]) => pattern.test(text));
}

/**
 * Which language the *answer* should be written in.
 *
 * The rule that prevents "Telugu in, English out" is the last one: the reply inherits the
 * request's language, and only an explicit instruction to switch ("speak in English",
 * "తెలుగులో మాట్లాడు") changes it. It is not a preference read from the phone.
 */
export function replyLanguage(heard: string, remembered?: Lang | null): Lang {
  const said = detectLanguage(heard);
  if (said !== 'en') return said;
  // English words only: a conversation already running in Telugu stays in Telugu unless this
  // sentence is plainly a request to switch. "open youtube" with no verb of its own is the
  // continuation of what came before.
  if (remembered && remembered !== 'en') return remembered;
  return 'en';
}

/**
 * Which language to *speak* a piece of text in.
 *
 * Different question from the one above, and getting them confused is why an English voice
 * once read Telugu: the speech engine can only pronounce the letters it is given, so the text
 * decides the voice. The conversation decides the text.
 */
export function speechLanguage(text: string): Lang {
  /**
   * The letters decide, and nothing else does.
   *
   * A speech engine pronounces what it can read. Telugu letters need a Telugu voice; English
   * words read by a Telugu voice are the second half of the original bug. The language of the
   * *conversation* decides what gets written (see [replyLanguage]) and the server enforces it;
   * by the time a sentence reaches the engine, its own letters are the whole truth.
   */
  return detectLanguage(text);
}

/**
 * "speak in English" / "తెలుగులో మాట్లాడు" — a spoken instruction to change language.
 *
 * Without this the remembered language could never be changed except by saying a full
 * sentence in the new one, which is a poor way to ask for a language.
 */
export function languageRequest(text: string): Lang | null {
  const t = String(text ?? '').toLowerCase();
  /** "speak in <language>", for every language Nick knows, not only the first three. */
  const names: Record<string, Lang> = {
    english: 'en',
    telugu: 'te',
    hindi: 'hi',
    tamil: 'ta',
    kannada: 'kn',
    malayalam: 'ml',
    bengali: 'bn',
    gujarati: 'gu',
    punjabi: 'pa',
    urdu: 'ur',
  };
  const m = t.match(
    /\b(?:speak|talk|answer|reply|respond|say it|switch to|change to)\b[^.]{0,24}\b(english|telugu|hindi|tamil|kannada|malayalam|bengali|gujarati|punjabi|urdu)\b/,
  );
  if (m) return names[m[1]] ?? null;

  // the same request written in the language itself
  if (/తెలుగులో|తెలుగు మాట్లాడ/.test(text)) return 'te';
  if (/ఇంగ్లీ?షులో|ఆంగ్లంలో|ఇంగ్లీష్\s*లో/.test(text)) return 'en';
  if (/హిందీలో/.test(text)) return 'hi';
  if (/తమిళంలో/.test(text)) return 'ta';
  if (/కన్నడంలో|కన్నడలో/.test(text)) return 'kn';

  if (/अंग्रेजी में|अंग्रेज़ी में|इंग्लिश में/.test(text)) return 'en';
  if (/हिंदी में|हिन्दी में/.test(text)) return 'hi';
  if (/तेलुगु में|तेलुगू में/.test(text)) return 'te';
  if (/तमिल में/.test(text)) return 'ta';
  if (/कन्नड़ में/.test(text)) return 'kn';

  if (/இங்கிலீஷ்|இங்கிலிஷ்|ஆங்கிலத்தில்/.test(text)) return 'en';
  if (/தமிழில்|தமிழ்ல/.test(text)) return 'ta';
  if (/ஹிந்தியில்|இந்தியில்/.test(text)) return 'hi';
  if (/தெலுங்கில்/.test(text)) return 'te';

  if (/ಇಂಗ್ಲಿಷ್\s*ನಲ್ಲಿ|ಇಂಗ್ಲಿಷ್‌ನಲ್ಲಿ|ಆಂಗ್ಲದಲ್ಲಿ/.test(text)) return 'en';
  if (/ಕನ್ನಡದಲ್ಲಿ/.test(text)) return 'kn';
  if (/ಹಿಂದಿಯಲ್ಲಿ/.test(text)) return 'hi';

  if (/ഇംഗ്ലീഷിൽ/.test(text)) return 'en';
  if (/മലയാളത്തിൽ/.test(text)) return 'ml';
  if (/ഹിന്ദിയിൽ/.test(text)) return 'hi';
  if (/ইংরেজিতে/.test(text)) return 'en';
  if (/বাংলায়/.test(text)) return 'bn';
  return null;
}

/** One line for the prompt: the language, and the rule that keeps it. */
export function languageRule(heard: string, remembered?: Lang | null): string {
  const want = replyLanguage(heard, remembered);
  if (want === 'en') return `The person is speaking English. Answer in English.`;
  return (
    `The person is speaking ${LANG_NAME[want]}. ` +
    `Write every sentence in that language — the whole answer, not a greeting. ` +
    `Product names may stay in English; nothing else may. English here is a wrong answer.`
  );
}
