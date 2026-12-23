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
import type { Plan } from './planner.ts';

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
      const m = text.match(/\b(?:draft|compose|write)\s+(?:a\s+)?(?:new\s+)?(?:mail|email|gmail)\b(.*)$/i);
      if (!m) return null;
      const rest = m[1];
      const to = rest.match(/\b(?:to|for)\s+([\w.+-]+@[\w-]+\.[\w.]+)/i)?.[1] ?? '';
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
        steps: Array.from({ length: times }, () => ({ verb: 'scroll', direction: dir as 'up' | 'down', amount: 400 } satisfies Action)),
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
