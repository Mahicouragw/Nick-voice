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
import type { Action, MediaFile } from '../types.ts';
import { resolveApp } from '../appmap.ts';
import type { Plan } from './planner.ts';

export interface RecipeContext {
  media: MediaFile[];
  clipboard?: string;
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
      if (!/\b(game|tic.?tac.?toe|play)\b/i.test(text)) return null;
      if (!/\b(play|game)\b/i.test(text)) return null;
      if (/\b(video|youtube)\b/i.test(text)) return null;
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
      if (!/\b(selfie|take a (photo|picture)|snap|shoot a photo|capture)\b/i.test(text)) return null;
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
    id: 'open_app',
    title: 'Open an app',
    build: (text) => {
      const m = text.match(/\b(?:open|launch|start)\s+(?:the\s+)?([a-z0-9 ]{2,20}?)\s*(?:app)?\.?$/i);
      if (!m) return null;
      const app = resolveApp(m[1]);
      if (!app) return null;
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
];

export function matchRecipe(text: string, ctx: RecipeContext): Plan | null {
  for (const r of RECIPES) {
    const plan = r.build(text, ctx);
    if (plan) return plan;
  }
  return null;
}
