/**
 * The same instruction, in the language it was actually said in.
 *
 * Everything downstream — recipes, the offline planner, the safety gate — matches
 * English words. A person who says "యూట్యూబ్ తెరిచి lofi ప్లే చెయ్" or "youtube kholo
 * aur lofi bajao" or "open chey youtube" got "I'm not sure how to do that" for a
 * request that is completely ordinary.
 *
 * So the sentence is normalised, not translated: the verbs and app names that carry
 * the intent become the English words the matcher already understands, and every
 * other word — the song, the name, the message — is left exactly as it was, because
 * that is the part being searched for and it must not be mangled.
 *
 * This is deliberately a table and not a model: it costs nothing, it answers in
 * microseconds, it works with no key at all, and every entry is a sentence somebody
 * can read and correct.
 */

/** Telugu (script) — the words people actually use for phone actions. */
const TELUGU: [RegExp, string][] = [
  // apps first, so "యూట్యూబ్ తెరవండి" keeps its app and gains a verb
  [/యూ?ట్యూబ్|యూట్యూబ|యుట్యూబ్|యూటూబ్/gi, 'youtube'],
  [/వాట్స్?\s*యాప్|వాట్సాప్|వాట్సప్|వాట్సప్ప్/gi, 'whatsapp'],
  [/ఇన్\s*స్టా\s*గ్రామ్|ఇన్స్టాగ్రామ్/gi, 'instagram'],
  [/స్పాటిఫై|స్పాటీఫై/gi, 'spotify'],
  [/ఫేస్\s*బుక్|ఫేస్బుక్/gi, 'facebook'],
  [/జీమెయిల్|జిమెయిల్|గ్మెయిల్|జీ\s*మెయిల్/gi, 'gmail'],
  [/గూగుల్\s*మ్యాప్స్|మ్యాప్స్|మ్యాప్/gi, 'maps'],
  [/టెలిగ్రామ్/gi, 'telegram'],
  [/క్రోమ్|బ్రౌజర్/gi, 'chrome'],
  [/ఫోన్|డయలర్/gi, 'phone'],

  // verbs
  [/తెరవండి|తెరిచి|తెరువు|తెరవు|తెర|ఓపెన్|ఓపెన్\s*చెయ్|ఓపెన్\s*చేయి/gi, 'open'],
  [/మూసివేయి|మూసేయి|క్లోజ్|బంద్/gi, 'close'],
  [/వెతుకు|వెతకండి|వెతుకుతాడు|సెర్చ్|వెతుకుము/gi, 'search'],
  [/ప్లే|ప్లే\s*చెయ్|వాయించు|ఆడించు|ప్లేచెయ్/gi, 'play'],
  [/కిందకి|కిందికి|క్రిందకి/gi, 'down'],
  [/పైకి|పైనకి/gi, 'up'],
  [/స్క్రోల్/gi, 'scroll'],
  [/స్వైప్|జరపు|జరపండి|జరిపించు|లాగు/gi, 'swipe'],
  [/అలారం|అలారమ్|అలారమ్\s*పెట్టు/gi, 'alarm'],
  [/గంటలకు|గంటకు/gi, "o'clock"],
  [/నిమిషాల|నిమిషం|నిముషాల|నిముషం/gi, 'minutes'],
  [/సెకన్లు|సెకన్ల|సెకను/gi, 'seconds'],
  [/గంటలు|గంటల|గంట/gi, 'hours'],
  [/టైమర్|టైమర్\s*పెట్టు/gi, 'timer'],
  [/వై[-\s]?ఫై|వైఫై/gi, 'wifi'],
  [/బ్లూటూత్|బ్లూటూతి/gi, 'bluetooth'],
  [/బ్యాటరీ/gi, 'battery'],
  [/సెట్టింగ్స్|సెట్టింగ్|సెట్టింగులు/gi, 'settings'],
  [/అనువాదం|అనువదించు|అనువాదం\s*చెయ్/gi, 'translate'],
  [/క్యాలెండర్|కాలెండర్/gi, 'calendar'],
  [/ఈమెయిల్|ఈ[-\s]?మెయిల్|మెయిల్/gi, 'email'],
  [/దగ్గరలో|దగ్గర\s*ఉన్న|దగ్గర/gi, 'near me'],
  [/దారి\s*చూపు|దారి|మార్గం/gi, 'directions to'],
  [/వాల్యూమ్|వాల్యుమ్|శబ్దం|సౌండ్/gi, 'volume'],
  [/పెంచు|పెంచండి|పెంచవా|పెరిగించు/gi, 'up'],
  [/తగ్గించు|తగ్గించండి|తగ్గించవా/gi, 'down'],
  [/మ్యూట్|నిశ్శబ్దం|సైలెంట్/gi, 'mute'],
  [/స్క్రీన్\s*షాట్|స్క్రీన్షాట్/gi, 'screenshot'],
  [/నోటిఫికేషన్స్|నోటిఫికేషన్లు|నోటిఫికేషన్/gi, 'notifications'],
  [/లాక్\s*చెయ్|లాక్/gi, 'lock'],
  [/తదుపరి|నెక్స్ట్/gi, 'next'],
  [/మునుపటి|గత\s*పాట|ప్రివియస్/gi, 'previous'],
  [/పాటలు|పాట|సాంగ్/gi, 'song'],
  [/టార్చ్|టార్చి|దీపం|టార్చ్\s*లైట్/gi, 'torch'],
  [/మూసివేయి|మూసేయి|క్లోజ్/gi, 'close'],
  [/ఎడమ(?:వైపు|కి)?|లెఫ్ట్|లెఫ్టు|లెఫ్టు\s*వైపు/gi, 'left'],
  [/కుడి(?:వైపు|కి)?|రైట్|రైటు|రైటు\s*వైపు/gi, 'right'],
  [/వెనక్కి|వెనుకకు|బ్యాక్/gi, 'back'],
  [/హోమ్|మొదటి\s*స్క్రీన్/gi, 'home'],
  [/కాల్|ఫోన్\s*చెయ్|కాల్\s*చెయ్/gi, 'call'],
  [/మెసేజ్|సందేశం|మెసేజి/gi, 'message'],
  [/పంపు|పంపండి|పంపించు|పంపేయి/gi, 'send'],
  [/టైప్|రాయి|రాయండి|టైప్\s*చెయ్/gi, 'type'],
  [/ఫోటో|ఫొటో|సెల్ఫీ|చిత్రం/gi, 'photo'],
  [/ట్యాప్|నొక్కు|నొక్కండి/gi, 'tap'],
  [/చూపించు|చూడు|చూడండి/gi, 'show'],
  [/చెప్పు|చెప్పండి|ఏంటి|ఏమిటి/gi, 'tell'],
  [/ఆపు|ఆపండి|ఆగు|ఆగండి/gi, 'stop'],
  [/ప్రశ్న|అడుగు/gi, 'ask'],

  // glue: "do", politeness, "and then"
  // only whole "do it" words: a two-letter rule for కి/కు once turned "కిందకి"
  // into "toందto", which is how a normaliser destroys the sentence it is fixing
  [/చేయండి|చెయ్యండి|చెయ్|చేయి|చేసి|చేయగలరు|చేయ/gi, ''],
  [/దయచేసి|ప్లీజ్/gi, ''],
  [/తర్వాత|అప్పుడు|మరియు|ఇంకా/gi, 'and'],
  [/తీసుకోండి|తీసుకో|తీసుకొండి/gi, 'take'],
  [/వెళ్ళండి|వెళ్ళు|వెళ్లు|పో/gi, 'go'],
  [/స్క్రీన్/gi, 'screen'],
];

/** Hindi / Devanagari. */
const HINDI: [RegExp, string][] = [
  [/यूट्यूब|युट्यूब/gi, 'youtube'],
  [/व्हाट्सएप|वाट्सएप|व्हाट्सऐप/gi, 'whatsapp'],
  [/इंस्टाग्राम/gi, 'instagram'],
  [/स्पॉटिफाई|स्पॉटिफाय/gi, 'spotify'],
  [/फेसबुक/gi, 'facebook'],
  [/जीमेल|जिमेल/gi, 'gmail'],
  [/मैप्स|नक्शा/gi, 'maps'],
  [/टेलीग्राम/gi, 'telegram'],
  [/क्रोम|ब्राउज़र/gi, 'chrome'],
  [/फोन|डायलर/gi, 'phone'],

  [/खोलो|खोल|खोलिए|चालू/gi, 'open'],
  [/बंद|क्लोज/gi, 'close'],
  [/खोजो|खोज|ढूंढो|सर्च/gi, 'search'],
  [/बजाओ|चलाओ|प्ले/gi, 'play'],
  [/नीचे/gi, 'down'],
  [/ऊपर/gi, 'up'],
  [/स्क्रॉल/gi, 'scroll'],
  [/स्वाइप|खिसकाओ|सरकाओ|खींचो/gi, 'swipe'],
  [/अलार्म/gi, 'alarm'],
  [/बजे/gi, "o'clock"],
  [/मिनटों|मिनट|मिनिट/gi, 'minutes'],
  [/सेकंड|सेकण्ड/gi, 'seconds'],
  [/घंटों|घंटे|घंटा/gi, 'hours'],
  [/टाइमर/gi, 'timer'],
  [/वाई[-\s]?फाई|वाईफाई|वाई[-\s]?फ़ाई/gi, 'wifi'],
  [/ब्लूटूथ|ब्लुटूथ/gi, 'bluetooth'],
  [/बैटरी/gi, 'battery'],
  [/सेटिंग्स|सेटिंग|सेटिंग्ज़/gi, 'settings'],
  [/अनुवाद|अनुवाद\s*करो|तरजुमा/gi, 'translate'],
  [/कैलेंडर|कैलेण्डर/gi, 'calendar'],
  [/ईमेल|ई[-\s]?मेल/gi, 'email'],
  [/आसपास|पास\s*में|पास/gi, 'near me'],
  [/रास्ता|दिशा\s*निर्देश/gi, 'directions to'],
  [/आवाज़|आवाज|वॉल्यूम|वाल्यूम/gi, 'volume'],
  [/बढ़ाओ|बढ़ा\s*दो|तेज़/gi, 'up'],
  [/कम\s*करो|कम\s*कर|घटाओ/gi, 'down'],
  [/म्यूट|साइलेंट|शांत/gi, 'mute'],
  [/स्क्रीनशॉट/gi, 'screenshot'],
  [/नोटिफिकेशन|सूचनाएं|सूचना/gi, 'notifications'],
  [/लॉक/gi, 'lock'],
  [/अगला|नेक्स्ट/gi, 'next'],
  [/पिछला|पिछले/gi, 'previous'],
  [/गाने|गाना|संगीत/gi, 'song'],
  [/टॉर्च|टार्च/gi, 'torch'],
  [/क्लोज|क्लोज़/gi, 'close'],
  [/बाएँ|बाएं|लेफ्ट|बायाँ|बायां/gi, 'left'],
  [/दाएँ|दाएं|राइट|दायाँ|दायां/gi, 'right'],
  [/पीछे|बैक/gi, 'back'],
  [/होम|मुख्य\s*स्क्रीन/gi, 'home'],
  [/कॉल|फोन\s*करो/gi, 'call'],
  [/संदेश|मैसेज/gi, 'message'],
  [/भेजो|भेज|भेजिए/gi, 'send'],
  [/टाइप|लिखो|लिखिए/gi, 'type'],
  [/फोटो|सेल्फी|तस्वीर/gi, 'photo'],
  [/टैप|दबाओ/gi, 'tap'],
  [/दिखाओ|देखो/gi, 'show'],
  [/बताओ|क्या|कौन|कैसे|क्यों/gi, 'tell'],
  [/रोको|रुको|बंद\s*करो/gi, 'stop'],

  [/करो|करें|करना|कीजिए|दीजिए/gi, ''],
  [/कृपया|प्लीज़/gi, ''],
  [/और|फिर/gi, 'and'],
  [/स्क्रीन/gi, 'screen'],
  [/लो|लेलो/gi, 'take'],
  [/जाओ|चलो/gi, 'go'],
];

/**
 * Romanised Telugu and Hindi — how most of it actually arrives from a keyboard or a
 * recogniser set to English. Only whole words, never fragments: "chey" inside a song
 * title must survive.
 */
const ROMAN: [RegExp, string][] = [
  [/\b(teeruvu|teruvu|teravandi|terichi|terava|open\s*chey|open\s*cheyi|kholo|khol|kholiye|chalu)\b/gi, 'open'],
  [/\b(museyi|moosey|band\s*karo|band)\b/gi, 'close'],
  [/\b(vethuku|vetaku|search\s*chey|khojo|khoj|dhundo)\b/gi, 'search'],
  [/\b(play\s*chey|play\s*cheyi|vaayinchu|vayinchu|bajao|chalao)\b/gi, 'play'],
  [/\b(scroll\s*chey|kindaki|kinda|neeche)\b/gi, 'scroll down'],
  [/\b(paini|oopar|upar)\b/gi, 'scroll up'],
  [/\b(venakki|wapas|piche)\b/gi, 'back'],
  [/\b(call\s*chey|call\s*cheyi|phone\s*chey|call\s*karo)\b/gi, 'call'],
  [/\b(pampu|pampandi|pampinchu|bhejo|bhej)\b/gi, 'send'],
  [/\b(type\s*chey|raayi|likho)\b/gi, 'type'],
  [/\b(tap\s*chey|nokku|nokkandi|dabao)\b/gi, 'tap'],
  [/\b(chudu|chupinchu|dikhao|dekho)\b/gi, 'show'],
  [/\b(cheppu|cheppandi|batao)\b/gi, 'tell'],
  [/\b(aapu|aapandi|aagu|roko|ruko)\b/gi, 'stop'],
  // "do it" glue, only as standalone words
  [/\b(chey|cheyi|cheyandi|cheyandi|karo|karo|kariye|kijiye)\b/gi, ''],
  [/\b(aur|tarvata|taruvata|tarvatha)\b/gi, 'and'],
  [/\b(mein|lo|lopala)\b/gi, 'in'],
  [/\b(se|nunchi|nundi)\b/gi, 'from'],
  [/\b(ko|ki|ku)\b/gi, 'to'],
];

const TABLES = [TELUGU, HINDI, ROMAN];

/**
 * The sentence in the words the matcher understands.
 *
 * Idempotent for English input: with no Telugu, Hindi or romanised word in it, the
 * result is the sentence with its whitespace tidied.
 */
export function canonical(text: string): string {
  let out = String(text ?? '');
  for (const table of TABLES) {
    for (const [pattern, replacement] of table) out = out.replace(pattern, replacement);
  }
  return out
    .replace(/[.,!?]+\s*$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** True when the sentence was not English to begin with. */
export function wasTranslated(original: string, canon: string): boolean {
  return canonical(original) === canon && original.trim().toLowerCase().replace(/[.,!?]+$/, '').replace(/\s+/g, ' ') !== canon;
}

/** The verbs this project can act on — the anchors of a sentence. */
const VERBS = new Set([
  'open',
  'play',
  'search',
  'call',
  'send',
  'type',
  'tap',
  'scroll',
  'show',
  'take',
  'look',
  'stop',
  'close',
  'message',
  'back',
  'home',
  'go',
]);

/** Words that glue clauses together and can be dropped from a rewritten sentence. */
const GLUE = new Set(['and', 'then', 'please', 'to', 'in', 'from', 'the', 'a', 'an', 'me']);

/**
 * Telugu and Hindi are subject-object-verb: "యూట్యూబ్ తెరిచి" is "youtube open".
 * English recipes read verb-first, so the clauses are rebuilt in that order, with
 * the noun that precedes a verb attached to it — which is exactly what a speaker of
 * either language means.
 *
 * "youtube open lofi play" → "open youtube", "play lofi"
 */
export function clauses(canon: string): string[] {
  const tokens = canon.split(' ').filter(Boolean);
  const out: string[] = [];
  let clause: string[] = [];
  let hasVerb = false;

  const flush = () => {
    if (clause.length) out.push(clause.join(' '));
    clause = [];
    hasVerb = false;
  };

  for (const token of tokens) {
    if (GLUE.has(token)) continue;

    if (VERBS.has(token)) {
      if (hasVerb) {
        // two verbs in one breath: the sentence is two instructions
        flush();
        clause = [token];
        hasVerb = true;
      } else {
        // SOV: the nouns already collected belong to this verb
        clause.unshift(token);
        hasVerb = true;
      }
      continue;
    }

    // a noun after a finished clause starts the next one ("open youtube" + "lofi")
    if (hasVerb && !['down', 'up', 'left', 'right'].includes(token)) flush();
    clause.push(token);
  }
  flush();
  return out.filter(Boolean);
}

/** True when this was not written in English to begin with. */
export function foreign(text: string): boolean {
  if (/[\u0900-\u097F\u0C00-\u0C7F]/.test(text)) return true;
  return /\b(chey|cheyi|cheyandi|aapu|teruvu|teeruvu|pampu|chudu|venakki|kindaki|kholo|karo|bajao|chalao|bhejo|likho|dikhao|ruko)\b/i.test(
    text,
  );
}

/**
 * Every reading of the sentence the matcher should try: as it arrived, normalised,
 * and clause by clause. The first one that a recipe understands wins, so an English
 * request behaves exactly as before.
 */
export function intents(text: string): string[] {
  const raw = String(text ?? '').trim();
  const canon = canonical(raw);
  if (foreign(raw)) {
    const parts = clauses(canon);
    const list = [raw];
    // "యూట్యూబ్ తెరిచి lofi ప్లే చెయ్" is one instruction with two verbs. Read as
    // clauses it is "open youtube" + "play lofi"; the whole thing reads as
    // "open youtube play lofi", which is the sentence a recipe can act on.
    if (parts.length > 1) list.push(parts.join(' '));
    list.push(...parts);
    return [...new Set(list.filter((t) => t.length > 0))];
  }
  // English: exactly as it arrived, then tidied. The middle form — words replaced
  // but not reordered — is deliberately never tried: "youtube open lofi play" once
  // matched "open … lofi play" and opened the Games app.
  return [...new Set([raw, canon].filter((t) => t.length > 0))];
}

/**
 * A language tag for the answer: the script of what was said, else the words that
 * survived normalisation ("kholo", "chey") mean Telugu/Hindi even in Latin letters.
 */
export function replyLanguage(original: string, canon = canonical(original)): 'te-IN' | 'hi-IN' | 'en-IN' {
  if (/[\u0C00-\u0C7F]/.test(original)) return 'te-IN';
  if (/[\u0900-\u097F]/.test(original)) return 'hi-IN';
  if (/\b(chey|cheyi|cheyandi|aapu|teruvu|pampu|chudu|venakki|kindaki)\b/i.test(original)) return 'te-IN';
  if (/\b(karo|kholo|bajao|chalao|bhejo|likho|dikhao|ruko|band)\b/i.test(original)) return 'hi-IN';
  return canon === original.toLowerCase().trim() ? 'en-IN' : 'en-IN';
}
