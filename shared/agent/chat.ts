/**
 * Small talk is not a search.
 *
 * The reported bug: *"Nick sometimes opens Google Search instead of answering a conversational
 * question."* The offline planner's last heuristic treated anything with "how", "what" or a
 * question mark as a web lookup — including "ఎలా ఉన్నావు?" ("how are you?") and "how are you,
 * Nick". So a greeting opened Chrome and a search page, which is indistinguishable from an
 * assistant that did not listen.
 *
 * Two changes in this file and one in the planner:
 *
 *  - greetings, identity and thanks are answered here, in the language they were asked in;
 *  - a *lookup* is only a lookup when the person asked for one ("search …", "what is … on the
 *    internet", a fact), and even then the model gets first refusal when one is configured.
 *
 * This is a floor, not a ceiling: when a model is available it answers these in its own words.
 * The floor exists so that a rate-limited, offline or cold-started server still sounds like a
 * person rather than like a browser.
 */
import { detectLanguage, languageRequest, replyLanguage, type Lang } from '../lang.ts';

type Line = Partial<Record<Lang, string>> & { en: string };

const HELLO: Line = {
  en: 'Hello. I am listening — say what you need.',
  te: 'నమస్తే. చెప్పండి, ఏం చేయాలి?',
  hi: 'नमस्ते। बोलिए, क्या करना है?',
  ta: 'வணக்கம். சொல்லுங்க, என்ன செய்ய வேண்டும்?',
  kn: 'ನಮಸ್ಕಾರ. ಹೇಳಿ, ಏನು ಮಾಡಬೇಕು?',
  ml: 'നമസ്കാരം. പറയൂ, എന്ത് വേണം?',
  bn: 'নমস্কার। বলুন, কী করতে হবে?',
  ur: 'السلام علیکم۔ بتائیں، کیا کرنا ہے؟',
};

const HOW: Line = {
  en: 'I am well, thank you — and ready. What shall I do?',
  te: 'నేను బాగున్నాను. చెప్పండి, మీకు ఏం సహాయం చేయాలి?',
  hi: 'मैं ठीक हूँ, धन्यवाद। बताइए, क्या मदद करूँ?',
  ta: 'நான் நலமாக இருக்கிறேன். என்ன உதவி வேண்டும்?',
  kn: 'ನಾನು ಚೆನ್ನಾಗಿದ್ದೇನೆ. ಏನು ಸಹಾಯ ಬೇಕು?',
  ml: 'ഞാൻ സുഖമാണ്. എന്ത് സഹായം വേണം?',
  bn: 'আমি ভালো আছি। কী সাহায্য করব?',
  ur: 'میں ٹھیک ہوں۔ کیا مدد کروں؟',
};

const WHO: Line = {
  en: 'I am Nick — built for you by your own team, and running on this device.',
  te: 'నేను నిక్. మీ కోసం మీ టీమ్ తయారు చేసింది. ఈ పరికరంలోనే పని చేస్తాను.',
  hi: 'मैं निक हूँ — आपकी टीम ने आपके लिए बनाया है, और इसी डिवाइस पर चलता हूँ।',
  ta: 'நான் நிக். உங்களுக்காக உங்கள் அணி உருவாக்கியது.',
  kn: 'ನಾನು ನಿಕ್. ನಿಮಗಾಗಿ ನಿಮ್ಮ ತಂಡ ಮಾಡಿದೆ.',
  ml: 'ഞാൻ നിക്ക്. നിങ്ങൾക്കായി നിങ്ങളുടെ ടീം ഉണ്ടാക്കിയത്.',
  bn: 'আমি নিক। আপনার জন্যই আপনার টিম বানিয়েছে।',
  ur: 'میں نک ہوں — آپ کی ٹیم نے آپ کے لیے بنایا ہے۔',
};

const THANKS: Line = {
  en: 'Any time. What next?',
  te: 'సరే. ఇంకా ఏం చేయాలి?',
  hi: 'ठीक है। आगे क्या करें?',
  ta: 'சரி. அடுத்து என்ன?',
  kn: 'ಸರಿ. ಮುಂದೆ ಏನು?',
  ml: 'ശരി. അടുത്തത്?',
  bn: 'ঠিক আছে. এরপর কী?',
  ur: 'ٹھیک ہے۔ آگے کیا؟',
};

const BYE: Line = {
  en: 'I will be here. Say my name when you need me.',
  te: 'నేను ఇక్కడే ఉంటాను. అవసరమైనప్పుడు నా పేరు పిలవండి.',
  hi: 'मैं यहीं हूँ। ज़रूरत हो तो मेरा नाम बोलिए।',
  ta: 'நான் இங்கே இருப்பேன். தேவைப்பட்டால் பெயரைச் சொல்லுங்கள்.',
  kn: 'ನಾನು ಇಲ್ಲೇ ಇರುತ್ತೇನೆ. ಬೇಕಾದಾಗ ಹೆಸರು ಹೇಳಿ.',
  ml: 'ഞാൻ ഇവിടെ ഉണ്ടാകും. വേണ്ടിവന്നാൽ പേര് വിളിക്കൂ.',
  bn: 'আমি এখানেই আছি। দরকার হলে নাম বলুন।',
  ur: 'میں یہیں ہوں۔ ضرورت ہو تو نام پکارئیں۔',
};

const OK: Line = {
  en: 'Right. What next?',
  te: 'సరే. ఇంకా?',
  hi: 'ठीक है। आगे?',
  ta: 'சரி. அடுத்து?',
  kn: 'ಸರಿ. ಮುಂದೆ?',
  ml: 'ശരി. അടുത്തത്?',
  bn: 'ঠিক। এরপর?',
  ur: 'ٹھیک۔ آگے؟',
};

const CONFUSED: Line = {
  en: 'I did not catch that. Say it once more — or say "help" for what I can do.',
  te: 'అర్థం కాలేదు. మళ్ళీ చెప్పండి — లేదా "help" అనండి.',
  hi: 'समझ नहीं आया। फिर से कहिए — या "help" बोलिए।',
  ta: 'புரியவில்லை. மீண்டும் சொல்லுங்கள்.',
  kn: 'ಅರ್ಥವಾಗಲಿಲ್ಲ. ಇನ್ನೊಮ್ಮೆ ಹೇಳಿ.',
  ml: 'മനസ്സിലായില്ല. ഒന്നുകൂടി പറയൂ.',
  bn: 'বুঝলাম না। আবার বলুন।',
  ur: 'سمجھ نہیں آیا۔ دوبارہ کہیں۔',
};

function pick(line: Line, lang: Lang): string {
  return line[lang] ?? line.en;
}

/**
 * `\b` is ASCII-only, and Telugu letters are not ASCII.
 *
 * The first version wrote every pattern with word boundaries around it, which silently meant
 * the Telugu, Hindi and Tamil alternatives could never match: "ఎలా ఉన్నావు" has no word
 * boundary at its start for a regular expression that only knows Latin letters. So the Indic
 * alternatives are matched with no boundary at all, and the Latin ones keep theirs.
 */
function either(latin: string, indic: string): RegExp {
  return new RegExp(`(?:\\b(?:${latin})\\b|(?:${indic}))`, 'i');
}

/** Greetings that carry no request. Matched whole, so "hi there, open maps" is a command. */
const GREET = /^(?:ok(?:ay)?\s+|so\s+)?(?:hi|hello|hey|hii+|namaste|namaskaram|namaskar|vanakkam|namaskara|salaam|salam|good\s+(?:morning|afternoon|evening|night)|శుభోదయం|నమస్తే|नमस्ते|नमस्कार|வணக்கம்)[\s!.,]*$/i;

const HOW_ARE = either(
  "how are you|how r u|how is it going|how do you do|what'?s up|sup",
  'ఎలా ఉన్నావు|ఎలా ఉన్నారు|బాగున్నావా|ఏం చేస్తున్నావు|कैसे हो|कैसे हैं|क्या हाल|எப்படி இருக்கிறீர்கள்|ಹೇಗಿದ್ದೀರಿ|എങ്ങനെ ഇരിക്കുന്നു',
);

const WHO_ARE = either(
  "who are you|who r u|what'?s your name|what is your name|your name|who made you|who built you|which ai|what model|are you (?:chatgpt|gemini|siri|google|alexa)",
  'నీ పేరు|నువ్వు ఎవరు|నీవు ఎవరు|तुम कौन|आप कौन|तुम्हारा नाम|உங்கள் பெயர்',
);

const THANK = /^(?:ok(?:ay)?\s+)?(?:thanks|thank you|thankyou|thx|tq|dhanyavadalu|dhanyavaad|dhanyavad|shukriya|నమస్కారం|ధన్యవాదాలు|థాంక్స్|धन्यवाद|शुक्रिया|நன்றி)[\s!.,]*$/i;

const BYE_BYE = /^(?:ok(?:ay)?\s+)?(?:bye|goodbye|bye bye|see you|good night|shubharatri|వీడ్కోలు|అలవిడా|अलविदा|शुभ रात्रि)[\s!.,]*$/i;

const AGREEMENT = /^(?:ok(?:ay)?|k|kk|hmm+|fine|got it|సరే|ఓకే|థాంక్స్|ठीक|हाँ|अच्छा)[\s!.,]*$/i;

/** A line that is only politeness — no action, nothing to search for. */
export function smallTalk(text: string, remembered?: Lang | null): string | null {
  const t = String(text ?? '').trim();
  if (!t || t.length > 60) return null;
  // an English greeting inside a Telugu conversation is still a Telugu conversation
  const lang = replyLanguage(t, remembered);
  if (languageRequest(t)) {
    const want = languageRequest(t)!;
    const name: Record<Lang, string> = {
      en: 'English',
      te: 'తెలుగు',
      hi: 'हिन्दी',
      ta: 'தமிழ்',
      kn: 'ಕನ್ನಡ',
      ml: 'മലയാളം',
      bn: 'বাংলা',
      gu: 'ગુજરાતી',
      pa: 'ਪੰਜਾਬੀ',
      ur: 'اردو',
    };
    if (want === 'te') return 'సరే, ఇకపై తెలుగులో మాట్లాడతాను.';
    if (want === 'hi') return 'ठीक है, अब हिंदी में बोलूँगा।';
    return `Right — ${name[want]} from now on.`;
  }
  if (GREET.test(t)) return pick(HELLO, lang);
  if (HOW_ARE.test(t)) return pick(HOW, lang);
  if (WHO_ARE.test(t)) return pick(WHO, lang);
  if (THANK.test(t)) return pick(THANKS, lang);
  if (BYE_BYE.test(t)) return pick(BYE, lang);
  if (AGREEMENT.test(t)) return pick(OK, lang);
  return null;
}

/** The sentence for "I did not understand", in the language of the conversation. */
export function notUnderstood(text: string, remembered?: Lang | null): string {
  return pick(CONFUSED, replyLanguage(text, remembered));
}

/**
 * Is this actually a request for information, rather than a sentence that merely contains
 * "what" or "how"? A question mark alone is not enough — "can you open YouTube?" is a command.
 */
export function isLookup(text: string): boolean {
  const t = String(text ?? '').trim();
  if (!t) return false;
  if (/\b(search(?: for)?|google|look up|lookup|on the internet|web search|వెతుకు|వెతకండి|खोजो|खोज)\b/i.test(t)) return true;
  if (/\b(what|who|when|where|why|how much|how many|how old|which)\b/i.test(t) && /\?|\b(is|are|was|were|does|do|did|meaning|capital|price|score|news|weather)\b/i.test(t)) {
    return true;
  }
  if (/(ఏమిటి|ఎంత|ఎప్పుడు|ఎక్కడ|ఎవరు|అర్థం|వాతావరణం|వార్తలు)/.test(t)) return true;
  if (/(क्या|कितना|कब|कहाँ|कौन|मतलब|मौसम|खबर)/.test(t)) return true;
  return false;
}
