/**
 * "Open Navneet." Which one?
 *
 * The reported failure was that an app name did not have to be exact: a person says the name
 * they see under the icon, the recogniser returns a near-miss, and the search ended at the
 * Play Store or at a random app whose package happened to contain the letters. Both are worse
 * than asking.
 *
 * So the matching lives here, as one pure function over the *installed* apps, with three
 * outcomes and no fourth:
 *
 *   one      → launch it;
 *   many     → ask which, naming the candidates;
 *   none     → say it is not installed, with the Play Store one tap away.
 *
 * The rules, in the order they win: the label as written, then the label ignoring case and
 * punctuation, then a prefix, then a word inside it ("Maps" in "Google Maps"), then the sound
 * of it (which is how "navneet" and "Navneet" and "nabneet" are the same app), then the tail
 * of the package name. A score that is not clearly better than the runner-up means the person
 * is asked — never guessed for.
 */
export type Installed = { package: string; label: string; aliases?: string[] };

export type Resolved =
  | { kind: 'one'; app: Installed; score: number }
  | { kind: 'many'; apps: Installed[] }
  | { kind: 'none' };

/** Lowercase, no punctuation, no filler, single spaces. */
export function plain(name: string): string {
  return String(name ?? '')
    .toLowerCase()
    .replace(/[.,'"’“”!?()[\]{}<>|/\\_-]+/g, ' ')
    // "the youtube app" and "youtube" are the same request
    .replace(/\b(the|app|application|please|open|launch|start|ki|ko|chey|kholo|khol)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The consonant skeleton of a word.
 *
 * Indian-English recognition confuses `v`/`w`, `b`/`p`, `d`/`t`, `th`/`t`, and drops or adds a
 * final vowel ("whatsappa"). Stripping vowels and folding those pairs makes "watsap",
 * "whatsapp" and "vhatsapp" one key, which is what a fuzzy match has to compare.
 */
export function soundKey(name: string): string {
  const t = plain(name)
    .replace(/ph/g, 'f')
    .replace(/th/g, 't')
    .replace(/sh/g, 's')
    .replace(/ch/g, 'c')
    .replace(/ck|q/g, 'k')
    .replace(/x/g, 'ks')
    .replace(/z/g, 's')
    // v and w are the same sound in Indian English, and so are b and p
    .replace(/[vw]/g, 'w')
    .replace(/[pb]/g, 'b')
    .replace(/[dt]/g, 't')
    .replace(/[gj]/g, 'k')
    .replace(/(.)\1+/g, '$1');
  const letters = t.replace(/[^a-z0-9]/g, '');
  if (!letters) return '';
  const skeleton = letters[0] + letters.slice(1).replace(/[aeiou]/g, '');
  return skeleton.slice(0, 8);
}

const FILLER = new Set(['the', 'app', 'application']);

function words(text: string): string[] {
  return plain(text)
    .split(' ')
    .filter((w) => w && !FILLER.has(w));
}

/** How well one name matches what was said. 0 means "not this app". */
export function score(spoken: string, app: Installed): number {
  const said = plain(spoken);
  if (!said) return 0;
  const names = [app.label, ...(app.aliases ?? []), app.package, app.package.split('.').pop() ?? '']
    .map(plain)
    .filter(Boolean);
  if (!names.length) return 0;

  let best = 0;
  for (const name of names) {
    if (name === said) best = Math.max(best, 100);
    else if (name.startsWith(said) || said.startsWith(name)) best = Math.max(best, 82);
    else if (name.includes(said)) best = Math.max(best, 68);
    else if (said.includes(name) && name.length >= 4) best = Math.max(best, 64);
  }
  if (best) return best;

  // a word of the spoken name inside the label: "maps" → "Google Maps"
  const saidWords = words(spoken);
  const nameWords = names.flatMap(words);
  const shared = saidWords.filter((w) => nameWords.some((n) => n === w || (w.length >= 4 && n.startsWith(w))));
  if (shared.length && shared[0].length >= 3) {
    const cover = shared.join('').length / said.replace(/ /g, '').length;
    return Math.round(48 + Math.min(18, cover * 18));
  }

  // the sound of it, which survives a mis-hearing
  const key = soundKey(spoken);
  if (key.length >= 3) {
    for (const name of names) {
      const k = soundKey(name);
      if (!k) continue;
      if (k === key) return 72;
      if (k.startsWith(key) || key.startsWith(k)) return 58;
      // one edit apart on the skeleton: "nabneet" for "navneet"
      if (Math.abs(k.length - key.length) <= 2 && edits(k, key) <= 1) return 54;
    }
  }
  return 0;
}

function edits(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
  }
  return dp[a.length][b.length];
}

/** The one decision the caller makes: launch it, ask, or explain. */
export function resolveSpoken(spoken: string, apps: Installed[]): Resolved {
  const scored = apps
    .map((app) => ({ app, s: score(spoken, app) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || a.app.label.localeCompare(b.app.label));

  if (!scored.length) return { kind: 'none' };
  const [first, second] = scored;
  // two icons with the same name are never a tie-break: the person can see both
  const sameName = scored.filter((x) => plain(x.app.label) === plain(first.app.label));
  if (sameName.length > 1 && first.s >= 48) return { kind: 'many', apps: sameName.slice(0, 3).map((x) => x.app) };
  // a name that is also a different app's name is a question, not a guess
  const tie = second && second.s >= first.s - 6;
  if (tie) {
    const near = scored.filter((x) => x.s >= first.s - 6).slice(0, 3).map((x) => x.app);
    return { kind: 'many', apps: near };
  }
  if (first.s < 48) return { kind: 'none' };
  return { kind: 'one', app: first.app, score: first.s };
}

/** The sentence for the ambiguous case, so every caller asks the same way. */
export function whichOne(spoken: string, apps: Installed[]): string {
  const names = apps.map((a) => a.label).join(', ');
  const heard = String(spoken ?? '').trim() || 'that';
  return `“${heard}” — ${apps.length} apps match: ${names}. Which one?`;
}
