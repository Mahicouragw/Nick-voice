/**
 * Recipes: the zero-cost, zero-latency path.
 *
 * A recipe is a declarative trajectory — the same trick that makes a 4B
 * on-device model feel instant. Adding a recipe beats making the model bigger:
 * "upload this clip to YouTube" should cost 0 tokens and ~1s, not a 12-step
 * vision loop.
 *
 * Every step is an ordinary Action with label-based targets, so it plays
 * against a real phone exactly as it plays against the simulator. When a
 * recipe step fails, the runner repairs with the model and (optionally) saves
 * the corrected trajectory back as a recipe.
 */
import type { Action, MediaFile, Screen, UiNode } from '../types.ts';
import { resolveApp } from '../appmap.ts';
import { intents } from './normalize.ts';
import { HELP, type Plan } from './planner.ts';

export interface RecipeContext {
  media: MediaFile[];
  clipboard?: string;
  /** the screen right now — follow-up commands are matched against it */
  screen?: Screen;
}

/** Find a control on the current screen, preferring something touchable. */
function onScreen(ctx: RecipeContext, pattern: RegExp, role?: UiNode['role']): UiNode | null {
  if (!ctx.screen) return null;
  const hits = ctx.screen.nodes.filter(
    (n) => pattern.test(n.label) && (!role || n.role === role),
  );
  const touchable = hits.filter((n) => n.clickable || n.editable);
  return (touchable.length ? touchable : hits)[0] ?? null;
}

function firstEditable(ctx: RecipeContext): UiNode | null {
  return ctx.screen?.nodes.find((n) => n.editable) ?? null;
}

export interface Recipe {
  id: string;
  title: string;
  build: (text: string, ctx: RecipeContext) => Plan | null;
}

const ORDINALS: Record<string, number> = {
  first: 0, '1st': 0, one: 0, second: 1, '2nd': 1, two: 1, third: 2, '3rd': 2, three: 2,
  fourth: 3, '4th': 3, four: 3, fifth: 4, '5th': 4, five: 4,
};

const NUM_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6 };

function pickMedia(ctx: RecipeContext, text: string, kind: 'photo' | 'video' | 'any'): MediaFile | null {
  const pool = ctx.media.filter((m) => kind === 'any' || m.kind === kind);
  if (!pool.length) return null;
  // explicit filename wins
  const named = pool.find((m) => text.toLowerCase().includes(m.name.toLowerCase()));
  if (named) return named;
  const lower = text.toLowerCase();
  if (/\b(last|latest|newest|most recent)\b/.test(lower)) {
    return [...pool].sort((a, b) => b.createdAt - a.createdAt)[0];
  }
  if (/\b(oldest|first ever)\b/.test(lower)) return [...pool].sort((a, b) => a.createdAt - b.createdAt)[0];
  for (const [word, idx] of Object.entries(ORDINALS)) {
    if (new RegExp(`\\b${word}\\b`).test(lower) && pool[idx]) return pool[idx];
  }
  for (const [word, n] of Object.entries(NUM_WORDS)) {
    if (new RegExp(`\\b${word}\\b`).test(lower)) return pool[Math.min(n - 1, pool.length - 1)];
  }
  return kind === 'video'
    ? [...pool].sort((a, b) => b.createdAt - a.createdAt)[0]
    : [...pool].sort((a, b) => b.createdAt - a.createdAt)[0];
}

function pickMany(ctx: RecipeContext, text: string, kind: 'photo' | 'video' | 'any'): MediaFile[] {
  const pool = ctx.media.filter((m) => kind === 'any' || m.kind === kind);
  const lower = text.toLowerCase();
  const countWord = lower.match(/\b(?:first|last|latest)\s+(one|two|three|four|five|six|\d+)\b/);
  const bareCount = lower.match(/\b(one|two|three|four|five|six|\d+)\s+(?:photos?|videos?|clips?|pictures?|images?|items?)\b/);
  const raw = countWord?.[1] ?? bareCount?.[1];
  const count = raw ? (NUM_WORDS[raw] ?? (Number(raw) || 1)) : 1;
  const ordered = /\b(last|latest|newest|recent)\b/.test(lower)
    ? [...pool].sort((a, b) => b.createdAt - a.createdAt)
    : pool;
  return ordered.slice(0, Math.max(1, Math.min(count, 9)));
}

function quoted(text: string): string | null {
  const m = text.match(/["“'‘]([^"”'’]{2,300})["”'’]/);
  if (m) return m[1];
  const cap = text.match(/\bcaption(?:ed)?(?:\s+(?:with|saying|as))?:?\s+(.+)$/i);
  return cap ? cap[1].replace(/^["']|["']$/g, '').trim() : null;
}

function titleAfter(text: string): string | null {
  const m = text.match(/\b(?:titled|title[:\s]+|called|named)\s+["“']?(.+)$/i);
  if (!m) return null;
  // a title usually ends at a comma or a trailing qualifier
  const cut = m[1].split(/\s*(?:,|\band\b|\bwith\b|\bas\b|\bto\b|\bunlisted\b|\bprivate\b|\bpublic\b)\s*/i)[0];
  const clean = cut.replace(/^["“'‘]+|["”'’]+$/g, '').trim();
  return clean.length >= 2 ? clean.slice(0, 120) : null;
}

function visibilityOf(text: string): 'Private' | 'Unlisted' | 'Public' {
  if (/\bpublic\b/i.test(text)) return 'Public';
  if (/\bunlisted\b/i.test(text)) return 'Unlisted';
  return 'Private';
}

const IG_CREATE: Action = { verb: 'tap', target: { label: 'Create' } };

export const RECIPES: Recipe[] = [
  {
    id: 'youtube.upload',
    title: 'Upload a clip to YouTube',
    build: (text, ctx) => {
      const wants =
        /(upload|publish|post).{0,40}(youtube|yt)\b/i.test(text) ||
        /\b(youtube|yt)\b.{0,30}(upload|publish)/i.test(text) ||
        /upload (this|the|my) (video|clip)/i.test(text);
      if (!wants) return null;
      const file = pickMedia(ctx, text, 'video');
      const title = titleAfter(text) ?? file?.name.replace(/\.\w+$/, '').replace(/_/g, ' ') ?? 'My clip';
      const vis = visibilityOf(text);
      const desc = quoted(text) && quoted(text) !== title ? quoted(text)! : `Uploaded by Nick on ${new Date().toDateString()}`;
      return {
        say: `Uploading ${file?.name ?? 'your clip'} to YouTube as “${title}”, ${vis.toLowerCase()}. I'll pause before the final tap.`,
        source: 'recipe',
        recipeId: 'youtube.upload',
        steps: [
          { verb: 'open_app', app: 'com.google.android.youtube' },
          { verb: 'wait', ms: 400 },
          { verb: 'tap', target: { label: 'Upload a video' } },
          { verb: 'tap', target: { label: 'Select video from Photos' } },
          { verb: 'select', target: { label: file?.name ?? 'VID' } },
          { verb: 'tap', target: { label: 'Next' } },
          { verb: 'tap', target: { label: 'Title' } },
          { verb: 'type', text: title },
          { verb: 'tap', target: { label: 'Description' } },
          { verb: 'type', text: desc },
          { verb: 'tap', target: { label: vis } },
          { verb: 'tap', target: { label: 'Upload' } },
        ],
      };
    },
  },
  {
    id: 'instagram.post',
    title: 'Post media to Instagram',
    build: (text, ctx) => {
      const wants = /\b(instagram|insta|ig)\b/i.test(text) && /(post|share|upload|story|reel|put)/i.test(text);
      if (!wants) return null;
      const story = /\bstory\b/i.test(text);
      const files = pickMany(ctx, text, 'any');
      if (!files.length) return null;
      const caption = quoted(text) ?? '';
      const steps: Action[] = [
        { verb: 'open_app', app: 'com.instagram.android' },
        { verb: 'wait', ms: 300 },
        IG_CREATE,
        { verb: 'wait', ms: 200 },
        ...files.map<Action>((f) => ({ verb: 'select', target: { label: f.name } })),
        { verb: 'tap', target: { label: 'Next' } },
      ];
      if (caption) {
        steps.push({ verb: 'tap', target: { label: 'caption' } }, { verb: 'type', text: caption });
      }
      if (story) steps.push({ verb: 'tap', target: { label: 'Also share to story' } });
      steps.push({ verb: 'tap', target: { label: 'Share' } });
      return {
        say: `Posting ${files.length === 1 ? files[0].name : `${files.length} items`} to Instagram${caption ? ` with the caption “${caption}”` : ''}. I'll ask before it goes live.`,
        source: 'recipe',
        recipeId: 'instagram.post',
        steps,
      };
    },
  },
  {
    id: 'games.ticTacToe',
    title: 'Play Tic Tac Toe',
    build: (text) => {
      // "play" alone is not a game. Every other app uses that word — a music
      // player, a video, a playlist — and claiming it turned "play lofi on
      // Spotify" into a game of tic-tac-toe. The game has to be named.
      if (!/\b(tic.?tac.?toe|noughts and crosses|checkers|chess|the game|a game|games app)\b/i.test(text))
        return null;
      if (/\b(video|youtube|spotify|song|music|playlist|episode)\b/i.test(text)) return null;
      return {
        say: 'Opening Games. I play centre first, then block — the bot draws a lot.',
        source: 'recipe',
        recipeId: 'games.ticTacToe',
        steps: [
          { verb: 'open_app', app: 'com.nick.games' },
          { verb: 'wait', ms: 300 },
          { verb: 'tap', target: { label: 'cell 5' } },
          { verb: 'look', note: 'see where the bot went' },
          // targets resolve against the live board, so "cell" always means the
          // first *empty* square — never a square the bot already took
          { verb: 'tap', target: { label: 'cell' } },
          { verb: 'tap', target: { label: 'cell' } },
        ],
      };
    },
  },
  {
    id: 'youtube.play',
    title: 'Play something on YouTube',
    build: (text) => {
      const m = text.match(/\b(?:play|watch|put on)\s+(.+?)(?:\s+(?:on|in)\s+(?:youtube|yt))?$/i);
      if (!m) return null;
      // "play" is overloaded — only claim it when a video surface is named or implied
      if (!/\b(youtube|yt|watch|video|song|music|trailer)\b/i.test(text)) return null;
      if (/\b(tic.?tac|checkers|chess|game|games)\b/i.test(text)) return null;
      const q = m[1].replace(/\s+(on|in)\s+(youtube|yt)$/i, '').trim();
      if (!q) return null;
      return {
        say: `Playing “${q}” on YouTube.`,
        source: 'recipe',
        recipeId: 'youtube.play',
        steps: [
          { verb: 'deep_link', url: `youtube://results?search_query=${encodeURIComponent(q)}` },
          { verb: 'wait', ms: 400 },
          { verb: 'tap', target: { label: q, role: 'video' } },
        ],
      };
    },
  },
  {
    id: 'youtube.search',
    title: 'Search YouTube',
    build: (text) => {
      const m = text.match(/\bsearch\s+(?:youtube|yt)\s+for\s+(.+)$/i);
      if (!m) return null;
      return {
        say: `Searching YouTube for “${m[1]}”.`,
        source: 'recipe',
        recipeId: 'youtube.search',
        steps: [
          { verb: 'deep_link', url: `youtube://results?search_query=${encodeURIComponent(m[1])}` },
          { verb: 'wait', ms: 300 },
        ],
      };
    },
  },
  {
    id: 'camera.selfie',
    title: 'Take a photo',
    build: (text) => {
      if (!/\b(selfie|take (a )?(photo|picture)|snap|shoot a photo|capture|photo take|camera)\b/i.test(text)) return null;
      return {
        say: 'Opening the camera and taking the shot.',
        source: 'recipe',
        recipeId: 'camera.selfie',
        steps: [
          { verb: 'open_app', app: 'com.android.camera2' },
          { verb: 'wait', ms: 500 },
          { verb: 'tap', target: { label: 'Shutter' } },
          { verb: 'look', note: 'confirm the photo was saved' },
        ],
      };
    },
  },
  {
    id: 'browse',
    title: 'Open a page in the browser',
    build: (text) => {
      const url = text.match(/https?:\/\/[^\s"']+/)?.[0];
      const site = text.match(/\b(?:browse|open|go to|visit)\s+(?:the\s+)?(?:website\s+|site\s+)?([a-z0-9-]+(?:\.[a-z]{2,})[^\s"']*)/i)?.[1];
      const target = url ?? (site && site.includes('.') ? `https://${site.replace(/^https?:\/\//, '')}` : null);
      if (!target) return null;
      if (!/\b(browse|open|go to|visit|web|browser|site|url)\b/i.test(text)) return null;
      return {
        say: `Opening ${target}.`,
        source: 'recipe',
        recipeId: 'browse',
        steps: [
          { verb: 'tool', name: 'browse', args: { url: target } },
          { verb: 'open_app', app: 'com.android.chrome' },
          { verb: 'deep_link', url: target },
        ],
      };
    },
  },
  {
    id: 'phone.call',
    title: 'Dial a number',
    build: (text) => {
      // a number can be dialled offline, in one step, with no model at all.
      // A *name* needs contacts, which is a permissions conversation — so this
      // recipe stays honest and leaves names to the planner.
      const m = text.match(/\b(?:call|dial|phone)\s+(?:the\s+)?(?:number\s+)?(\+?[\d][\d\s-]{4,17}[\d])\s*$/i);
      if (!m) return null;
      const digits = m[1].replace(/[\s-]/g, '');
      return {
        say: `Dialling ${digits}.`,
        source: 'recipe',
        recipeId: 'phone.call',
        steps: [{ verb: 'call', number: digits }],
      };
    },
  },
  {
    id: 'whatsapp.message',
    title: 'Message someone on WhatsApp',
    build: (text) => {
      // "whatsapp 9876543210 saying I am late" / "message 9876543210 on whatsapp ..."
      const m = text.match(
        /\b(?:whatsapp|wa)\s+(?:message\s+)?(?:to\s+)?(\+?[\d][\d\s-]{6,15}[\d])\s*(?:saying|that|with|:)?\s*(.*)$/i,
      ) ?? text.match(
        /\b(?:message|msg|text)\s+(\+?[\d][\d\s-]{6,15}[\d])\s+(?:on\s+whatsapp|in\s+whatsapp)\s*(?:saying|that|:)?\s*(.*)$/i,
      );
      if (!m) return null;
      const digits = m[1].replace(/[\s-]/g, '');
      const body = (m[2] ?? '').trim();
      const url =
        'https://wa.me/' + digits.replace(/^\+/, '') + (body ? '?text=' + encodeURIComponent(body) : '');
      return {
        say: body ? `Opening the chat with the message typed — you press send.` : `Opening the chat with ${digits}.`,
        source: 'recipe',
        recipeId: 'whatsapp.message',
        steps: [{ verb: 'deep_link', url }, { verb: 'wait', ms: 400 }, { verb: 'look', note: 'chat is open' }],
      };
    },
  },
  {
    id: 'gmail.draft',
    title: 'Draft a mail',
    build: (text) => {
      const m =
        text.match(/\b(?:draft|compose|write|send)\s+(?:an?\s+)?(?:new\s+)?(?:mail|email|gmail)\b(.*)$/i) ??
        text.match(/\bemail\s+(?:to\s+)?([\w.+-]+@[\w-]+\.[\w.]+)(.*)$/i);
      if (!m) return null;
      // "write a mail to a@b.com about dinner" and "email a@b.com about dinner" are the
      // same request, and the address can be anywhere in the rest of the sentence
      const rest = m[1] + (m[2] ?? '');
      const to = rest.match(/[\w.+-]+@[\w-]+\.[\w.]+/)?.[0] ?? '';
      // "about dinner saying see you at 8" is a subject and a body, not one long
      // subject: stop the subject where the body starts
      const subject =
        rest.match(/\b(?:about|subject|regarding)\s+["“']?(.+?)(?=\s+(?:saying|body|with text)\b|$)/i)?.[1]?.trim() ??
        '';
      const body = rest.match(/\b(?:saying|body|with text)\s+["“']?(.+)$/i)?.[1]?.trim() ?? '';
      const q: string[] = [];
      if (subject) q.push('subject=' + encodeURIComponent(subject));
      if (body) q.push('body=' + encodeURIComponent(body));
      const url = 'mailto:' + to + (q.length ? '?' + q.join('&') : '');
      return {
        say: 'Opening a draft in Gmail — it is not sent until you send it.',
        source: 'recipe',
        recipeId: 'gmail.draft',
        steps: [{ verb: 'deep_link', url }, { verb: 'wait', ms: 500 }, { verb: 'look', note: 'the draft is on screen' }],
      };
    },
  },
  {
    /**
     * The transport, not a search.
     *
     * "next", "skip", "pause", "go back a song" are one `media` call each, and they work in
     * every player at once because they go through the media session rather than a tap on one
     * app's button. The old behaviour re-opened Spotify and searched for a song that was
     * already playing — the reported "it searches even though the mix is already there".
     */
    id: 'media.transport',
    title: 'Play, pause, next, previous',
    build: (text) => {
      const t = text.trim().replace(/[.!?]+$/, '');
      const control = (() => {
        if (/^(next( (song|track|one))?|skip( (this|song|track|it))?|forward|తరువాత|अगला|आगे|skip karo|agla gaana)$/i.test(t)) return 'next';
        // never a bare "back": in a sentence about an app that means the Back button
        if (/^(previous( (song|track|one))?|last (song|track)|पिछला|మునుపటి|pichla gaana)$/i.test(t)) return 'previous';
        if (/^(pause|stop( the)? (music|song|playback)|रोको|ఆపు|pause karo|band karo)$/i.test(t)) return 'pause';
        if (/^(play|resume|unpause|चलाओ|chalao|bajao)$/i.test(t)) return 'play';
        return null;
      })();
      if (!control) return null;
      const said: Record<string, string> = {
        next: 'Next one.',
        previous: 'Previous one.',
        pause: 'Paused.',
        play: 'Playing.',
      };
      return {
        say: said[control],
        source: 'recipe',
        recipeId: 'media.transport',
        steps: [{ verb: 'media', control: control as 'next' | 'previous' | 'pause' | 'play' }],
      };
    },
  },
  {
    /**
     * "open Spotify and play <anything>".
     *
     * The old recipe only deep-linked a search and stopped there, so the model took over and
     * tapped a tab called "Search" over and over while claiming it was playing music. It was
     * reported with a screenshot: "Playing Motivation Mix now" under a tap on
     * "Search, Tab 2 of 5".
     *
     * The search itself is the part that must be exact, and `spotify:search:` types the words
     * into the app's own field - no guessing at a text box. Then it looks, because the next
     * decision (which row is the song) can only be made from the screen.
     */
    id: 'spotify.play',
    title: 'Search Spotify and play it',
    build: (text) => {
      const m =
        text.match(/\b(?:play|search(?: for)?)\s+(.+?)\s+(?:on|in)\s+spotify\b/i) ??
        text.match(/\b(?:open|launch)\s+(?:a\s+|the\s+)?spotify\s*(?:app)?\s*(?:and|then|,)?\s*(?:play|search(?: for)?)\s+(.+)$/i) ??
        text.match(/^spotify[,:]?\s*(?:play|search(?: for)?)\s+(.+)$/i) ??
        // "play Telugu Christmas songs": music words and no app named means Spotify
        (/\b(?:play|put on)\b/i.test(text) &&
        /\b(songs?|music|playlist|mix|album|tracks?|telugu|hindi|christmas|lofi|melody)\b/i.test(text)
          ? text.match(/\b(?:play|put on)\s+(?:me\s+)?(.+)$/i)
          : null);
      if (!m) return null;
      const q = m[1].trim().replace(/[.?!]+$/, '');
      if (!q || q.length > 90) return null;
      // a named app that is not Spotify is not this recipe's business
      const other = resolveApp(q);
      if (other && other.package !== 'com.spotify.music' && /^open\b/i.test(text)) return null;
      return {
        say: `Searching Spotify for “${q}” — I will play the first match I can see.`,
        source: 'recipe',
        recipeId: 'spotify.play',
        steps: [
          { verb: 'open_app', app: 'com.spotify.music' },
          { verb: 'wait', ms: 900 },
          { verb: 'deep_link', url: `spotify:search:${encodeURIComponent(q)}` },
          { verb: 'wait', ms: 900 },
          { verb: 'look', note: `the Spotify results for “${q}” are on screen` },
        ],
      };
    },
  },
  {
    id: 'spotify.search',
    title: 'Search Spotify',
    build: (text) => {
      const m = text.match(/\b(?:play|search)\s+(.+?)\s+(?:on|in)\s+spotify\b/i);
      if (!m) return null;
      const q = m[1].trim();
      return {
        say: `Searching Spotify for “${q}”.`,
        source: 'recipe',
        recipeId: 'spotify.search',
        steps: [{ verb: 'deep_link', url: `spotify:search:${encodeURIComponent(q)}` }, { verb: 'wait', ms: 400 }],
      };
    },
  },
  {
    id: 'device.look',
    title: 'Show me what is on screen',
    build: (text) => {
      if (
        !/^(look|see|show( me)?( the)? screen|show me|what is on (my )?screen|screenshot|read the screen|screen)[.!]?$/i.test(
          text.trim(),
        )
      )
        return null;
      return {
        say: 'Looking at your screen.',
        source: 'recipe',
        recipeId: 'device.look',
        steps: [{ verb: 'screenshot' }, { verb: 'look', note: 'describe what is on the screen' }],
      };
    },
  },
  {
    id: 'device.recents',
    title: 'Open the recent apps',
    build: (text) => {
      if (!/^(recent(s)?|app switcher|show (recent )?apps|open (recent )?apps)[.!]?$/i.test(text.trim())) return null;
      return {
        say: 'Here are your recent apps.',
        source: 'recipe',
        recipeId: 'device.recents',
        steps: [{ verb: 'key', key: 'recents' }, { verb: 'look' }],
      };
    },
  },

  /* ------------------------------------------------------------------------
   * THE PHONE'S OWN VOCABULARY
   *
   * Alarms, timers, settings pages, navigation, mail, texts, calendar entries and
   * translation are all things Android can be asked to do by name. They used to
   * need a Kotlin change and a release; now they are one intent each, so the list
   * can grow without the app growing. Every one of them is something you ask for
   * by saying it, in any of the three languages.
   * --------------------------------------------------------------------- */

  {
    id: 'alarm.set',
    title: 'Set an alarm',
    build: (text) => {
      const m =
        text.match(/\b(?:set|put|make|create|add)\s+(?:an?\s+)?alarm\s*(?:for|at|to)?\s*(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?\b/i) ??
        text.match(/\b(?:wake\s+me|wake\s+up)\s*(?:at|by|around)?\s*(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?\b/i) ??
        text.match(/^alarm\s*(?:for|at)?\s*(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?\b/i) ??
        // "6 am alarm", "6 గంటలకు అలారం"
        text.match(/(\d{1,2})(?:[:.](\d{2}))?\s*(?:o'?clock)?\s*(am|pm)?\s*(?:ki|ku|ke)?\s*(?:alarm|hours?)\b/i);
      if (!m) return null;
      let hour = Number(m[1]);
      const minute = Number(m[2] ?? '0');
      const half = (m[3] ?? '').toLowerCase();
      if (half === 'pm' && hour < 12) hour += 12;
      if (half === 'am' && hour === 12) hour = 0;
      if (!Number.isFinite(hour) || hour > 23 || minute > 59) return null;
      const pretty = `${String(hour % 12 === 0 ? 12 : hour % 12).padStart(2, '0')}:${String(minute).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'}`;
      return {
        say: `Alarm for ${pretty}.`,
        source: 'recipe',
        recipeId: 'alarm.set',
        steps: [
          {
            verb: 'intent',
            action: 'android.intent.action.SET_ALARM',
            extras: {
              'android.intent.extra.alarm.HOUR': hour,
              'android.intent.extra.alarm.MINUTES': minute,
              'android.intent.extra.alarm.SKIP_UI': true,
              'android.intent.extra.alarm.MESSAGE': 'Nick',
            },
          },
          { verb: 'look', note: 'the alarm is saved' },
        ],
      };
    },
  },
  {
    id: 'timer.set',
    title: 'Set a timer',
    build: (text) => {
      const m = text.match(
        /\b(?:set|start|put)\s+(?:a\s+)?timer\s+(?:for\s+)?(\d+(?:\.\d+)?)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?)\b/i,
      ) ??
        text.match(/\bremind\s+me\s+in\s+(\d+)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?)\b/i) ??
        // the word order Telugu and Hindi use: "10 minutes timer"
        text.match(/(\d+(?:\.\d+)?)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?)\s*(?:(?:ka|ke|ki|का|की|के)\s+)?(?:timer|alarm)\b/i) ??
        // and the other order, "timer 5 minutes"
        text.match(/(?:timer|alarm)\s*(?:for)?\s*(\d+(?:\.\d+)?)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?)\b/i);
      if (!m) return null;
      const n = Number(m[1]);
      const unit = m[2].toLowerCase();
      const seconds = Math.round(n * (unit.startsWith('h') ? 3600 : unit.startsWith('m') && !unit.startsWith('mi') ? 60 : unit.startsWith('mi') ? 60 : 1));
      if (!Number.isFinite(seconds) || seconds < 1 || seconds > 86_400) return null;
      return {
        say: `Timer for ${n} ${unit}.`,
        source: 'recipe',
        recipeId: 'timer.set',
        steps: [
          {
            verb: 'intent',
            action: 'android.intent.action.SET_TIMER',
            extras: {
              'android.intent.extra.alarm.LENGTH': seconds,
              'android.intent.extra.alarm.SKIP_UI': true,
              'android.intent.extra.alarm.MESSAGE': 'Nick',
            },
          },
          { verb: 'look', note: 'the timer is running' },
        ],
      };
    },
  },
  {
    id: 'settings.page',
    title: 'Open a settings page',
    build: (text) => {
      const PAGES: [RegExp, string, string][] = [
        [/\bwi-?fi\b|\binternet\b/i, 'android.settings.WIFI_SETTINGS', 'Wi-Fi'],
        [/\bbluetooth\b/i, 'android.settings.BLUETOOTH_SETTINGS', 'Bluetooth'],
        [/\b(?:mobile\s+data|data\s+usage|sim)\b/i, 'android.settings.NETWORK_OPERATOR_SETTINGS', 'mobile network'],
        [/\bairplane\b|\baeroplane\b/i, 'android.settings.AIRPLANE_MODE_SETTINGS', 'aeroplane mode'],
        [/\bbattery\b/i, 'android.settings.BATTERY_SAVER_SETTINGS', 'battery'],
        [/\b(?:display|brightness|dark\s+mode)\b/i, 'android.settings.DISPLAY_SETTINGS', 'display'],
        [/\b(?:sound|volume|ringtone)\b/i, 'android.settings.SOUND_SETTINGS', 'sound'],
        [/\b(?:storage|memory)\b/i, 'android.settings.INTERNAL_STORAGE_SETTINGS', 'storage'],
        [/\b(?:location|gps)\b/i, 'android.settings.LOCATION_SOURCE_SETTINGS', 'location'],
        [/\b(?:apps?|applications?)\b/i, 'android.settings.APPLICATION_SETTINGS', 'apps'],
        [/\b(?:keyboard|input\s+method)\b/i, 'android.settings.INPUT_METHOD_SETTINGS', 'keyboard'],
        [/\b(?:security|fingerprint|screen\s*lock)\b/i, 'android.settings.SECURITY_SETTINGS', 'security'],
        [/\b(?:language|locale)\b/i, 'android.settings.LOCALE_SETTINGS', 'language'],
        [/\bnotifications?\b/i, 'android.settings.NOTIFICATION_SETTINGS', 'notifications'],
        [/\b(?:accessibility|screen\s*reader)\b/i, 'android.settings.ACCESSIBILITY_SETTINGS', 'accessibility'],
        [/\b(?:date|time\s+zone)\b/i, 'android.settings.DATE_SETTINGS', 'date and time'],
      ];
      // "volume up" mentions sound, but it is a request to change the level, not to
      // look at a settings page — the switches recipe owns those words
      const changing =
        /\b(?:volume|louder|quieter|mute|unmute|sound\s+(?:up|down|on|off))\b/i.test(text) &&
        /\b(?:up|down|louder|quieter|mute|unmute|increase|decrease|raise|lower|full|max)\b/i.test(text);
      if (changing) return null;

      // "open notifications" is the shade itself, not the notification *settings* page —
      // and "quick settings" is the panel, which this page list does not own
      const shade = /\b(?:open|show|pull\s+down|see|check|clear|view)\b.{0,12}\bnotifications?\b/i.test(text);
      if (shade) return null;

      // closing something is not a settings page, whatever words are in it
      if (/\b(?:close|quit|exit|dismiss)\b/i.test(text)) return null;

      const page = PAGES.find(([pattern]) => pattern.test(text));
      // "open wifi settings", "turn on bluetooth" — and also "battery", "brightness":
      // one or two words that name a page are a request to see it, not a question
      const asked =
        /\bsettings?\b/i.test(text) ||
        /\b(?:turn\s+on|turn\s+off|enable|disable|switch\s+on|switch\s+off)\b/i.test(text) ||
        text.trim().split(/\s+/).length <= 5;
      if (!page || !asked) return null;
      return {
        // honest: an app cannot flip another app's switch, but it can put the switch
        // in front of you, which is the whole job
        say: `Opening ${page[2]} settings — the switch is there.`,
        source: 'recipe',
        recipeId: 'settings.page',
        steps: [{ verb: 'intent', action: page[1] }, { verb: 'wait', ms: 700 }, { verb: 'look', note: `${page[2]} settings are open` }],
      };
    },
  },
  {
    id: 'maps.navigate',
    title: 'Navigate somewhere',
    build: (text) => {
      const m =
        text.match(/\b(?:navigate|route|directions?)\s+(?:me\s+)?to\s+(.+)$/i) ??
        text.match(/\btake\s+me\s+to\s+(.+)$/i) ??
        text.match(/\bhow\s+(?:do\s+i|to)\s+(?:get|go)\s+to\s+(.+)$/i);
      if (!m) return null;
      const place = m[1].replace(/[?.!]+$/, '').trim();
      if (place.length < 2) return null;
      return {
        say: `Getting directions to ${place}.`,
        source: 'recipe',
        recipeId: 'maps.navigate',
        steps: [
          { verb: 'deep_link', url: `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(place)}` },
          { verb: 'wait', ms: 900 },
          { verb: 'look', note: `route to ${place}` },
        ],
      };
    },
  },
  {
    id: 'maps.find',
    title: 'Find something nearby',
    build: (text) => {
      const m =
        text.match(/\b(?:find|show|search)\s+(?:me\s+)?(?:the\s+)?(.+?)\s+near\s+(?:me|here|by)\b/i) ??
        text.match(/\b(.+?)\s+near\s+(?:me|here)\b/i) ??
        text.match(/\bwhere\s+(?:is|are)\s+(?:the\s+)?(.+?)\s+(?:near|around)\s+(?:me|here)\b/i);
      if (!m) return null;
      const what = m[1].replace(/[?.!]+$/, '').trim();
      if (what.length < 2 || what.length > 60) return null;
      return {
        say: `Looking for ${what} near you.`,
        source: 'recipe',
        recipeId: 'maps.find',
        steps: [
          { verb: 'deep_link', url: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${what} near me`)}` },
          { verb: 'wait', ms: 900 },
          { verb: 'look', note: `${what} near you` },
        ],
      };
    },
  },
  {
    id: 'sms.compose',
    title: 'Write a text message',
    build: (text) => {
      const m = text.match(
        /\b(?:send\s+)?(?:an?\s+)?(?:sms|text\s+message)\s+to\s+(\+?[\d][\d\s-]{6,15})\s*(?:saying|that|with|:)?\s*(.*)$/i,
      );
      if (!m) return null;
      const digits = m[1].replace(/[\s-]/g, '');
      const body = (m[2] ?? '').trim();
      return {
        say: body ? 'Opening the message with the text typed — you press send.' : `Opening a message to ${digits}.`,
        source: 'recipe',
        recipeId: 'sms.compose',
        steps: [
          {
            verb: 'intent',
            action: 'android.intent.action.SENDTO',
            data: `smsto:${digits}`,
            ...(body ? { extras: { sms_body: body } } : {}),
          },
          { verb: 'wait', ms: 700 },
          { verb: 'look', note: 'the message is ready to send' },
        ],
      };
    },
  },
  {
    id: 'calendar.add',
    title: 'Put something in the calendar',
    build: (text) => {
      const m = text.match(/\b(?:add|put|create)\s+(?:an?\s+)?(?:event|meeting|appointment)\b(.*)$/i) ??
        text.match(/\b(?:schedule|book)\s+(?:an?\s+)?(?:event|meeting|appointment)\b(.*)$/i);
      if (!m) return null;
      const rest = m[1].replace(/^[\s:,-]+/, '').trim();
      const quoted = rest.match(/["“']([^"”']{2,80})["”']/)?.[1];
      const title = (quoted ?? rest.replace(/\b(?:tomorrow|today|at\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?|on\s+\w+day)\b.*$/i, '').trim()) || 'Event';
      return {
        say: 'Opening the calendar with the event filled in — you pick the time.',
        source: 'recipe',
        recipeId: 'calendar.add',
        steps: [
          {
            verb: 'intent',
            action: 'android.intent.action.INSERT',
            data: 'content://com.android.calendar/events',
            extras: { title: title.slice(0, 80) },
          },
          { verb: 'wait', ms: 800 },
          { verb: 'look', note: 'the event form is open' },
        ],
      };
    },
  },
  {
    id: 'translate',
    title: 'Translate something',
    build: (text) => {
      const m = text.match(/\btranslate\s+(.+?)\s+(?:in)?to\s+(\w+)\s*$/i) ?? text.match(/\b(?:what\s+is|how\s+do\s+you\s+say)\s+(.+?)\s+in\s+(\w+)\s*$/i);
      if (!m) return null;
      const LANGS: Record<string, string> = {
        telugu: 'te', telgu: 'te', telungu: 'te', hindi: 'hi', english: 'en', tamil: 'ta', kannada: 'kn',
        malayalam: 'ml', marathi: 'mr', bengali: 'bn', urdu: 'ur', french: 'fr', spanish: 'es',
        german: 'de', japanese: 'ja', chinese: 'zh-CN', arabic: 'ar', russian: 'ru',
      };
      const code = LANGS[m[2].toLowerCase()];
      if (!code) return null;
      const phrase = m[1].replace(/["“”']/g, '').trim();
      if (!phrase) return null;
      return {
        say: 'Opening the translation.',
        source: 'recipe',
        recipeId: 'translate',
        steps: [
          {
            verb: 'deep_link',
            url: `https://translate.google.com/?sl=auto&tl=${code}&text=${encodeURIComponent(phrase)}&op=translate`,
          },
          { verb: 'wait', ms: 900 },
          { verb: 'look', note: 'read the translation' },
        ],
      };
    },
  },
  {
    id: 'open_app',
    title: 'Open an app',
    build: (text) => {
      // the name is greedy: "open whatsapp" used to be parsed as "whats" + the
      // word "app", which resolved to nothing — so the app named WhatsApp could
      // never be opened by its own name
      const m = text.match(/\b(?:open|launch|start|go to)\s+(?:the\s+)?([\p{L}\p{N} .'-]{2,28}?)\.?$/iu);
      if (!m) return null;
      const raw = m[1].trim();
      const app = resolveApp(raw) ?? resolveApp(raw.replace(/\s+app$/i, ''));
      if (!app) return null;
      // "open … play …" must not resolve to an app because it owns the word "play":
      // the name in the sentence has to be one of the app's real names
      const says = raw.toLowerCase();
      const named = app.keys.some((k) => says.includes(k.toLowerCase()));
      const generic = ['play', 'game', 'games', 'chat'];
      const specific = app.keys.some((k) => says.includes(k.toLowerCase()) && !generic.includes(k.toLowerCase()));
      if (!named || (!specific && !generic.some((g) => says === g))) return null;
      return {
        say: `Opening ${app.label}.`,
        source: 'recipe',
        recipeId: 'open_app',
        steps: [
          { verb: 'open_app', app: app.package },
          { verb: 'look', note: `confirm ${app.label} is in front` },
        ],
      };
    },
  },
  {
    id: 'video.edit',
    title: 'Edit a clip in the editor',
    build: (text, ctx) => {
      const wants = /\b(edit|trim|cut|crop|shorten)\b/i.test(text) && /\b(video|clip|reel|footage|it|that)\b/i.test(text);
      if (!wants) return null;
      const clip = pickMedia(ctx, text, 'video');
      if (!clip) return null;
      const aspect = /\b(square|1:1|feed)\b/i.test(text)
        ? '1:1'
        : /\b(16:9|landscape|youtube|wide)\b/i.test(text)
          ? '16:9'
          : '9:16';
      return {
        say: `Opening ${clip.name} in the editor — ${aspect} crop, trimmed 1s in. I'll pause before the export.`,
        source: 'recipe',
        recipeId: 'video.edit',
        steps: [
          { verb: 'open_app', app: 'com.nick.editor' },
          { verb: 'wait', ms: 200 },
          { verb: 'tap', target: { label: clip.name } },
          { verb: 'tap', target: { label: aspect } },
          { verb: 'tap', target: { label: 'Start +1s' } },
          { verb: 'tap', target: { label: 'End -1s' } },
          { verb: 'tap', target: { label: 'Export' } },
          { verb: 'tool', name: 'media_export', args: { ids: [clip.id], target: aspect === '9:16' ? 'reel-9x16' : aspect === '1:1' ? 'square-1x1' : 'wide-16x9' } },
        ],
      };
    },
  },
  /* ------------------------------------------------------------------------
   * FOLLOW-UPS
   *
   * These are what make a session feel live. After "open YouTube" you keep
   * talking: go home, back, scroll, next, play, tap that, type this. They are
   * deliberately last in the list so a precise recipe always wins, and each one
   * validates against the screen in front of it — if the thing isn't there, the
   * recipe declines and the planner (or the human) gets a turn instead of a
   * blind tap.
   * --------------------------------------------------------------------- */

  {
    id: 'follow.home',
    title: 'Go to the home screen',
    build: (text) => {
      if (!/^(go\s+)?(to\s+the\s+)?home(\s+screen)?[.!]?$/i.test(text.trim())) return null;
      return {
        say: 'Going home.',
        source: 'recipe',
        recipeId: 'follow.home',
        steps: [{ verb: 'key', key: 'home' }, { verb: 'look' }],
      };
    },
  },
  {
    id: 'follow.back',
    title: 'Go back one screen',
    build: (text) => {
      if (!/^(go\s+)?back[.!]?$/i.test(text.trim()) && !/^previous(\s+screen)?[.!]?$/i.test(text.trim())) return null;
      return { say: 'Back.', source: 'recipe', recipeId: 'follow.back', steps: [{ verb: 'key', key: 'back' }, { verb: 'look' }] };
    },
  },
  {
    id: 'follow.scroll',
    title: 'Scroll the current screen',
    build: (text) => {
      const m = text.match(/\bscroll\s+(up|down|left|right)\b/i) || text.match(/^(up|down)\b/i);
      if (!m) return null;
      const dir = m[1].toLowerCase();
      const times = /(twice|two screens|more)/i.test(text) ? 2 : 1;
      return {
        say: `Scrolling ${dir}.`,
        source: 'recipe',
        recipeId: 'follow.scroll',
        // amount 0 means "one comfortable screenful", computed from the display — 400
        // pixels is most of a small phone and a sixth of a large one
        steps: Array.from({ length: times }, () => ({ verb: 'scroll', direction: dir as 'up' | 'down', amount: 0 } satisfies Action)),
      };
    },
  },
  {
    id: 'follow.swipe',
    title: 'Swipe the screen in a direction',
    build: (text) => {
      // "next photo" is a swipe left in every gallery, story and feed there is
      const next = /\b(next|forward)\s+(page|photo|picture|image|story|slide|reel|video|tab)\b/i.test(text) ||
        /^next(\s+one)?[.!]?$/i.test(text.trim());
      const prev = /\b(previous|prev|last|back)\s+(page|photo|picture|image|story|slide|reel|video|tab)\b/i.test(text) ||
        /^previous(\s+one)?[.!]?$/i.test(text.trim());
      const m = text.match(/\bswipe\s+(up|down|left|right)\b/i);
      const dir = (m?.[1]?.toLowerCase() ?? (next ? 'left' : prev ? 'right' : null)) as
        | 'up' | 'down' | 'left' | 'right' | null;
      if (!dir) return null;
      const times = /(twice|two|more|again)/i.test(text) ? 2 : 1;
      // fractions of the real display: the same two numbers work on every phone, in
      // both orientations, and the device clamps them to the screen it actually has
      const points = {
        down: [{ x: 0.5, y: 0.72 }, { x: 0.5, y: 0.28 }],
        up: [{ x: 0.5, y: 0.28 }, { x: 0.5, y: 0.72 }],
        left: [{ x: 0.82, y: 0.5 }, { x: 0.18, y: 0.5 }],
        right: [{ x: 0.18, y: 0.5 }, { x: 0.82, y: 0.5 }],
      }[dir] as [{ x: number; y: number }, { x: number; y: number }];
      const steps: Action[] = Array.from(
        { length: times },
        () =>
          ({
            verb: 'swipe',
            from: points[0],
            to: points[1],
            durationMs: dir === 'left' || dir === 'right' ? 200 : 260,
          }) satisfies Action,
      );
      return { say: `Swiping ${dir}.`, source: 'recipe', recipeId: 'follow.swipe', steps };
    },
  },
  {
    id: 'follow.tap',
    title: 'Tap a named control on this screen',
    build: (text, ctx) => {
      const quoted = text.match(/["“'‘]([^"”'’]{2,60})["”'’]/);
      const bare =
        text.match(/\b(?:tap|click|press|hit|select|choose)\s+(?:on\s+)?(?:the\s+)?(.{2,40}?)(?:\s+button|\s+option|\s+icon)?[.!]?$/i)?.[1] ??
        text.match(/^(?:the\s+)?(.{2,40}?)\s+button[.!]?$/i)?.[1];
      const label = (quoted?.[1] ?? bare ?? '').trim();
      if (!label) return null;
      // only claim it if the label is actually on screen — otherwise stay quiet
      const node = onScreen(ctx, new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
      if (!node) return null;
      return {
        say: `Tapping "${node.label}".`,
        source: 'recipe',
        recipeId: 'follow.tap',
        steps: [{ verb: 'tap', target: { label: node.label } }, { verb: 'look' }],
      };
    },
  },
  {
    id: 'follow.next',
    title: 'Press Next / Done / Continue',
    build: (text, ctx) => {
      if (!/^(next|continue|done|ok|okay|proceed|forward)[.!]?$/i.test(text.trim())) return null;
      const node = onScreen(ctx, /^(next|continue|done|ok|okay|proceed|forward)\b/i);
      if (!node) return null;
      return {
        say: `Pressing "${node.label}".`,
        source: 'recipe',
        recipeId: 'follow.next',
        steps: [{ verb: 'tap', target: { label: node.label } }, { verb: 'look' }],
      };
    },
  },
  {
    id: 'follow.type',
    title: 'Type text into the current field',
    build: (text, ctx) => {
      const quoted = text.match(/["“'‘]([^"”'’]{1,300})["”'’]/);
      const m =
        quoted ??
        text.match(/\b(?:type|write|enter|put|say|add)\s+(?:the\s+)?(?:text\s+|words?\s+)?(.{1,300}?)(?:\s+in(?:to)?\s+(?:the\s+)?(?:caption|box|field|search|title|description))?[.!]?$/i);
      if (!m) return null;
      const value = (quoted ? quoted[1] : m[1]).trim();
      if (!value) return null;
      // A precise action name beats a guess: "type" alone means whatever field
      // is focused, which is usually what a human means mid-flow.
      const steps: Action[] = [];
      const field = firstEditable(ctx);
      if (field && !/focused|here|this field/i.test(text)) {
        steps.push({ verb: 'tap', target: { label: field.label } });
      }
      steps.push({ verb: 'type', text: value });
      steps.push({ verb: 'look' });
      return { say: `Typing "${value}".`, source: 'recipe', recipeId: 'follow.type', steps };
    },
  },
  {
    id: 'follow.playPause',
    title: 'Play or pause',
    build: (text, ctx) => {
      if (!/^(play|pause|resume|stop the video|unpause)[.!]?$/i.test(text.trim())) return null;
      const node = onScreen(ctx, /play|pause|resume/i);
      if (!node) return null;
      return {
        say: `Pressing "${node.label}".`,
        source: 'recipe',
        recipeId: 'follow.playPause',
        steps: [{ verb: 'tap', target: { label: node.label } }, { verb: 'look' }],
      };
    },
  },
  {
    id: 'follow.firstResult',
    title: 'Open the first result / item',
    build: (text, ctx) => {
      if (!/\b(first|top)\s+(one|result|item|video|post|option)\b/i.test(text) && !/^open (the )?first\b/i.test(text)) return null;
      const node = onScreen(ctx, /./, 'video') ?? onScreen(ctx, /./, 'item') ?? onScreen(ctx, /./, 'image');
      if (!node) return null;
      return {
        say: `Opening "${node.label}".`,
        source: 'recipe',
        recipeId: 'follow.firstResult',
        steps: [{ verb: 'tap', target: { label: node.label } }, { verb: 'look' }],
      };
    },
  },
  {
    id: 'follow.searchHere',
    title: 'Search inside the current app',
    build: (text, ctx) => {
      const m = text.match(/^search\s+(?:for\s+)?(.+)$/i);
      if (!m) return null;
      const q = m[1].replace(/\s+(?:here|in this app|on this screen)$/i, '').trim();
      if (!q) return null;
      const field = onScreen(ctx, /search/i);
      if (!field) return null;
      return {
        say: `Searching for "${q}".`,
        source: 'recipe',
        recipeId: 'follow.searchHere',
        steps: [
          { verb: 'tap', target: { label: field.label } },
          { verb: 'type', text: q },
          { verb: 'key', key: 'enter' },
          { verb: 'look' },
        ],
      };
    },
  },

  /* ------------------------------------------------------------------------
   * THE PHONE'S SWITCHES
   *
   * Volume, media buttons, the notification shade, the quick panel, a screenshot, the
   * lock screen. All of these are things a person asks for out loud while their hands
   * are busy — which is the only reason a voice assistant exists.
   * --------------------------------------------------------------------- */

  {
    id: 'volume.set',
    title: 'Change the volume',
    build: (text) => {
      const t = text.trim();
      const direction =
        /\b(?:volume|sound|audio|awaaz|awaz)\b.*\b(?:up|louder|increase|raise|more|boost)\b/i.test(t) ||
        /\b(?:louder|increase the volume|turn it up|turn up)\b/i.test(t)
          ? 'up'
          : /\b(?:volume|sound|audio|awaaz|awaz)\b.*\b(?:down|lower|decrease|less|reduce)\b/i.test(t) ||
              /\b(?:quieter|lower the volume|turn it down|turn down)\b/i.test(t)
            ? 'down'
            : /\b(?:unmute|sound on|turn the sound back on)\b/i.test(t)
              ? 'unmute'
              : /\b(?:mute|silence|silent mode|sound off)\b/i.test(t)
                ? 'mute'
                : /\b(?:full volume|max volume|maximum volume|volume full|volume max)\b/i.test(t)
                  ? 'max'
                  : null;
      if (!direction) return null;
      return {
        say: {
          up: 'Louder.',
          down: 'Quieter.',
          mute: 'Muted.',
          unmute: 'Sound back on.',
          max: 'Full volume.',
        }[direction],
        source: 'recipe',
        recipeId: 'volume.set',
        steps: [{ verb: 'volume', direction } as Action],
      };
    },
  },
  {
    id: 'media.key',
    title: 'Play, pause, next or previous',
    build: (text) => {
      const t = text.trim();
      // only the words that mean the *media buttons* — "play lofi" is a different job
      const control =
        /^(?:next|skip)(?:\s+(?:song|track|music))?[.!]?$/i.test(t) || /\bnext (?:song|track)\b/i.test(t)
          ? 'next'
          : /^(?:previous|prev|last)(?:\s+(?:song|track))?[.!]?$/i.test(t) || /\bprevious (?:song|track)\b/i.test(t)
            ? 'previous'
            : /^(?:pause|pause music|pause the music|pause the song)[.!]?$/i.test(t) || /\bpause (?:music|song|playback)\b/i.test(t)
              ? 'pause'
              : /^(?:resume|continue|play music|resume music)[.!]?$/i.test(t)
                ? 'play'
                : null;
      if (!control) return null;
      return {
        say: { next: 'Next.', previous: 'Previous.', pause: 'Paused.', play: 'Playing.' }[control as 'next'],
        source: 'recipe',
        recipeId: 'media.key',
        steps: [{ verb: 'media', control } as Action],
      };
    },
  },
  {
    id: 'global.gesture',
    title: 'Notifications, quick settings, screenshot, lock',
    build: (text) => {
      const t = text.trim();
      const name =
        /\b(?:take\s+a\s+)?screenshot\b/i.test(t) && /\b(?:take|grab|capture)\b/i.test(t)
          ? 'screenshot'
          : /\b(?:notification|notifications)\b/i.test(t) && /\b(?:open|show|pull|see|check|clear)\b/i.test(t)
            ? 'notifications'
            : /\b(?:quick\s+settings|quick\s+panel|control\s+panel|toggles)\b/i.test(t)
              ? 'quicksettings'
              : /\block\s+(?:the\s+)?(?:phone|screen|device)\b/i.test(t) || /\b(?:phone|screen|device)\s+lock\b/i.test(t)
                ? 'lock'
                : /\bpower\s+(?:menu|options|button)\b/i.test(t)
                  ? 'power'
                  : null;
      if (!name) return null;
      return {
        say: {
          screenshot: 'Screenshot.',
          notifications: 'Notifications.',
          quicksettings: 'Quick settings.',
          lock: 'Locking.',
          power: 'Power menu.',
        }[name],
        source: 'recipe',
        recipeId: 'global.gesture',
        steps: [{ verb: 'global', name } as Action],
      };
    },
  },

  {
    id: 'torch.set',
    title: 'Torch on or off',
    build: (text) => {
      const asked = /\b(?:torch|flashlight|flash\s?light|lamp)\b/i.test(text);
      if (!asked) return null;
      const off = /\b(?:turn\s+off|off|close|stop|band|disable)\b/i.test(text) || /\blem\s+band\b/i.test(text);
      return {
        say: off ? 'Torch off.' : 'Torch on.',
        source: 'recipe',
        recipeId: 'torch.set',
        steps: [{ verb: 'torch', on: !off } as Action],
      };
    },
  },
  {
    id: 'site.search',
    title: 'Search inside an app or a site',
    build: (text) => {
      const SITES: [RegExp, string, (q: string) => string][] = [
        [/\bamazon\b/i, 'Amazon', (q) => `https://www.amazon.in/s?k=${q}`],
        [/\bflipkart\b/i, 'Flipkart', (q) => `https://www.flipkart.com/search?q=${q}`],
        [/\bmyntra\b/i, 'Myntra', (q) => `https://www.myntra.com/${q}`],
        [/\bswiggy\b/i, 'Swiggy', (q) => `https://www.swiggy.com/search?query=${q}`],
        [/\bzomato\b/i, 'Zomato', (q) => `https://www.zomato.com/search?q=${q}`],
        [/\bwikipedia\b/i, 'Wikipedia', (q) => `https://en.wikipedia.org/w/index.php?search=${q}`],
        [/\bgithub\b/i, 'GitHub', (q) => `https://github.com/search?q=${q}`],
        [/\bplay\s?store\b/i, 'Play Store', (q) => `market://search?q=${q}`],
        [/\bgoogle\b/i, 'Google', (q) => `https://www.google.com/search?q=${q}`],
        [/\byoutube\b/i, 'YouTube', (q) => `https://www.youtube.com/results?search_query=${q}`],
      ];
      // "search amazon for shoes" / "amazon లో shoes వెతుకు"
      const site = SITES.find(([pattern]) => pattern.test(text));
      if (!site) return null;

      // Google and YouTube are named in sentences that are not searches at all —
      // "youtube kholo aur lofi bajao" is a request to play something. A shop name is
      // almost always a search; those two need a search word or a preposition.
      const SEARCHY = /\b(?:search|find|look\s+for|buy|order|shop\s+for|show\s+me)\b|వెతుకు|వెతకండి|సెర్చ్|खोजो|खोज|ढूंढो|सर्च/i;
      const GLUE = /\b(?:for|on|in|at|lo|mein|par)\b|पर|में|లో|కోసం/i;
      const ambiguous = /\b(?:youtube|google|play\s?store)\b/i.test(text);
      if (ambiguous && !SEARCHY.test(text) && !GLUE.test(text)) return null;
      // The site's own word, the verb and the glue are all noise; what is left is the
      // query. Doing it by removal rather than by capture means "search amazon for
      // running shoes", "amazon for running shoes" and "on amazon running shoes" all
      // produce the same two words.
      const q = text
        .replace(site[0], ' ')
        .replace(
          /\b(?:search|find|look\s+for|shop\s+for|buy|show\s+me|order|open|launch)\b|వెతుకు|వెతకండి|సెర్చ్|खोजो|खोज|ढूंढो|सर्च/gi,
          ' ',
        )
        .replace(/^\s*(?:for|on|in|at|lo|mein|par|पर|में|లో|కోసం)\s+/i, '')
        .replace(/\s*\b(?:for|on|in|at|lo|mein|par|पर|में|లో|కోసం)\s*$/i, '')
        .replace(/[?.!]+$/, '')
        .replace(/\s+/g, ' ')
        .trim();
      // the query has to be about something: "open amazon" is not a search
      if (q.length < 2 || /^(?:amazon|flipkart|myntra|swiggy|zomato|wikipedia|github|google|youtube|play store)$/i.test(q)) return null;
      return {
        say: `Searching ${site[1]} for ${q}.`,
        source: 'recipe',
        recipeId: 'site.search',
        steps: [
          { verb: 'deep_link', url: site[2](encodeURIComponent(q)) },
          { verb: 'wait', ms: 900 },
          { verb: 'look', note: `${site[1]} results for ${q}` },
        ],
      };
    },
  },
  {
    id: 'app.close',
    title: 'Close what is on screen',
    build: (text) => {
      if (!/^(?:close|quit|exit|dismiss)\s+(?:this|the)?\s*(?:app|application|screen)?[.!]?$/i.test(text.trim())) return null;
      return {
        say: 'Closing.',
        source: 'recipe',
        recipeId: 'app.close',
        // back out of whatever is open, then stand on the home screen: two backs cover
        // a dialog and a screen, and home is what "closed" means to a person
        steps: [{ verb: 'key', key: 'back' }, { verb: 'wait', ms: 350 }, { verb: 'key', key: 'back' }, { verb: 'wait', ms: 350 }, { verb: 'key', key: 'home' }],
      };
    },
  },
  {
    id: 'scroll.top',
    title: 'Jump to the top of a list',
    build: (text) => {
      if (!/\b(?:go\s+)?(?:to\s+)?(?:the\s+)?top\b/i.test(text) && !/\bscroll\s+(?:all\s+the\s+way\s+)?up\s+(?:to\s+)?top\b/i.test(text)) return null;
      return {
        say: 'To the top.',
        source: 'recipe',
        recipeId: 'scroll.top',
        steps: [
          { verb: 'scroll', direction: 'up', amount: 0 },
          { verb: 'scroll', direction: 'up', amount: 0 },
          { verb: 'scroll', direction: 'up', amount: 0 },
          { verb: 'look' },
        ],
      };
    },
  },

  {
    id: 'follow.send',
    title: 'Send what is on screen',
    build: (text, ctx) => {
      if (!/^(?:send(?:\s+it)?|send\s+the\s+(?:message|mail|email|text)|press\s+send|hit\s+send)[.!]?$/i.test(text.trim())) {
        // Telugu and Hindi put the verb first or last; accept "send" anywhere as the
        // only verb in a short sentence
        if (!/^(?:పంపు|పంపండి|भेजो|भेज\s+दो|send\s+కరో)[.!]?$/i.test(text.trim())) return null;
      }
      const node = onScreen(ctx, /^(?:send|పంపు|भेजो|bejo|pampu)$/i) ?? onScreen(ctx, /send|పంపు|भेजो/i);
      if (!node) return null;
      return {
        say: `Tapping \"${node.label}\".`,
        source: 'recipe',
        recipeId: 'follow.send',
        steps: [{ verb: 'tap', target: { label: node.label } }, { verb: 'look' }],
      };
    },
  },
  {
    id: 'contacts.find',
    title: 'Find a person in contacts',
    build: (text) => {
      // a number is dialled directly; a *name* needs the contacts app, and this opens
      // it with the name already typed rather than guessing which "Ravi" was meant
      const m =
        text.match(/\b(?:call|dial|phone)\s+(?:to\s+)?([\p{L}][\p{L} .'-]{1,40}?)\s*$/iu) ??
        text.match(/\b(?:find|search)\s+(?:for\s+)?([\p{L}][\p{L} .'-]{1,40}?)\s+in\s+(?:my\s+)?contacts\b/iu);
      if (!m) return null;
      const name = m[1].trim();
      if (!name || /^(?:me|now|back|later|again|the|a|an)$/i.test(name)) return null;
      return {
        say: `Opening contacts for ${name} — tap the number.`,
        source: 'recipe',
        recipeId: 'contacts.find',
        steps: [
          {
            verb: 'intent',
            action: 'android.intent.action.SEARCH',
            data: 'content://com.android.contacts/contacts',
            extras: { query: name },
          },
          { verb: 'wait', ms: 900 },
          { verb: 'look', note: `contacts matching ${name}` },
        ],
      };
    },
  },
  {
    id: 'camera.video',
    title: 'Open the video camera',
    build: (text) => {
      if (!/\b(?:record|shoot|make)\s+(?:a\s+)?(?:video|movie|clip)\b/i.test(text) && !/\bvideo\s+record\b/i.test(text)) return null;
      return {
        say: 'Video camera — it starts when you press record.',
        source: 'recipe',
        recipeId: 'camera.video',
        steps: [
          { verb: 'intent', action: 'android.media.action.VIDEO_CAMERA' },
          { verb: 'wait', ms: 900 },
          { verb: 'look', note: 'the video camera is open' },
        ],
      };
    },
  },

  {
    id: 'help',
    title: 'What can I do',
    build: (text) => {
      // The catalogue is only ever spoken when it is asked for. It used to be appended to
      // every sentence Nick did not understand, which made a missed word sound like a
      // menu being read down the phone.
      const asked =
        /^(?:help|what can you do|what can i say|examples|list|commands)\??$/i.test(text.trim()) ||
        /\bwhat\s+(?:can|could)\s+(?:you|i)\s+(?:do|say)\b/i.test(text) ||
        /^(?:సహాయం|సహాయము|मदद|सहायता)\??$/i.test(text.trim());
      if (!asked) return null;
      return { say: HELP, source: 'recipe', recipeId: 'help', steps: [] };
    },
  },
];


/**
 * Match what was said, then what it means.
 *
 * An English sentence is tried exactly as it arrived first, so nothing about its
 * behaviour changes. If no recipe claims it — and only then — the sentence is
 * normalised from Telugu, Hindi or romanised mixed speech and tried again, which is
 * how "యూట్యూబ్ తెరిచి lofi ప్లే చెయ్" becomes "open youtube play lofi" and lands on the
 * same recipe as the English one.
 */
export function matchRecipe(text: string, ctx: RecipeContext): Plan | null {
  for (const r of RECIPES) {
    const plan = r.build(text, ctx);
    if (plan) return plan;
  }

  // then every reading of it: normalised words, and clause by clause
  for (const reading of intents(text).slice(1)) {
    for (const r of RECIPES) {
      const plan = r.build(reading, ctx);
      if (plan) return plan;
    }
  }
  return null;
}