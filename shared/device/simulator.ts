/**
 * A phone, in software.
 *
 * This is a faithful little Android: a route stack, a focus model for text
 * inputs, a multi-select media picker, deep links, a games app, and the
 * publish flows that the agent has to get right. It speaks exactly the same
 * Device interface as the real Android bridge (android/), so the agent code,
 * the recipes and the tests are identical for both.
 *
 * Why it exists: you can develop and test the agent with no phone, no API key
 * and no network. When you install the bridge, `NickDevice` swaps in and
 * nothing else changes.
 */
import type { Action, Bounds, Device, MediaFile, NodeRole, Observation, Screen, Target, UiNode, Verb } from '../types.ts';
import { VIEWPORT } from '../types.ts';
import { APPS, appByPackage, appByRoute } from '../appmap.ts';

export type Route =
  | 'home'
  | 'chrome'
  | 'youtube.home'
  | 'youtube.search'
  | 'youtube.upload'
  | 'youtube.player'
  | 'instagram.feed'
  | 'instagram.picker'
  | 'instagram.compose'
  | 'photos'
  | 'camera'
  | 'settings'
  | 'games'
  | 'editor';

export interface MediaPick {
  purpose: 'youtube' | 'instagram-post' | 'instagram-story' | 'share';
}

export interface PublishRecord {
  platform: string;
  title: string;
  mediaId?: string;
  caption?: string;
  visibility?: string;
  at: number;
  /** true only when a real API accepted it */
  live: boolean;
}

export interface SimState {
  route: Route;
  history: Route[];
  focus: string | null;
  texts: Record<string, string>;
  selection: string[];
  picker: MediaPick | null;
  scroll: number;
  url: string;
  page: { title: string; url: string; body: string[]; links: { label: string; url: string }[] } | null;
  ytQuery: string;
  ytResults: { id: string; title: string; channel: string; views: string }[];
  playing: string | null;
  upload: { title: string; description: string; visibility: 'Private' | 'Unlisted' | 'Public'; mediaId?: string };
  ig: { mode: 'post' | 'story'; caption: string };
  game: { board: ('' | 'X' | 'O')[]; turn: 'X' | 'O'; status: string; wins: number; losses: number };
  editor: { mediaId: string | null; start: number; end: number; aspect: '9:16' | '1:1' | '16:9'; captions: boolean; lastExport: string | null };
  files: MediaFile[];
  published: PublishRecord[];
  shots: number;
  banner: string;
  spotlight: { x: number; y: number; text: string } | null;
  /** real pages fetched by the server's browse tool, keyed by url */
  pageCache: Record<string, { title: string; url: string; body: string[]; links: { label: string; url: string }[] }>;
  awaitingConfirm: boolean;
  clock: string;
  stepCount: number;
}

const YT_CATALOG = [
  { id: 'v1', title: 'How to make a phone agent in 20 minutes', channel: 'Nick Labs', views: '412K views' },
  { id: 'v2', title: 'Hyderabad street food tour 4K', channel: 'Travel Bites', views: '1.2M views' },
  { id: 'v3', title: 'Lo-fi beats to code to', channel: 'chill.loop', views: '9.8M views' },
  { id: 'v4', title: 'Skydive vs Nick — agent hands-on', channel: 'Nick Labs', views: '88K views' },
  { id: 'v5', title: 'Candy Crush speedrun world record', channel: 'GamerX', views: '3.1M views' },
];

export function seedFiles(): MediaFile[] {
  const now = Date.now();
  return [
    { id: 'm1', name: 'IMG_2041.jpg', kind: 'photo', width: 3024, height: 4032, createdAt: now - 3600e3 },
    { id: 'm2', name: 'IMG_2042.jpg', kind: 'photo', width: 3024, height: 4032, createdAt: now - 7200e3 },
    { id: 'm3', name: 'IMG_2043.jpg', kind: 'photo', width: 4032, height: 3024, createdAt: now - 86400e3 },
    { id: 'm4', name: 'IMG_2050.jpg', kind: 'photo', width: 3024, height: 4032, createdAt: now - 90000e3 },
    { id: 'm5', name: 'VID_1180.mp4', kind: 'video', durationSec: 42, width: 1920, height: 1080, createdAt: now - 172800e3 },
    { id: 'm6', name: 'VID_1181.mp4', kind: 'video', durationSec: 97, width: 1920, height: 1080, createdAt: now - 180000e3 },
    { id: 'm7', name: 'VID_1182.mp4', kind: 'video', durationSec: 15, width: 1080, height: 1920, createdAt: now - 200000e3 },
  ];
}

export function initialState(files: MediaFile[] = seedFiles()): SimState {
  return {
    route: 'home',
    history: [],
    focus: null,
    texts: {},
    selection: [],
    picker: null,
    scroll: 0,
    url: '',
    page: null,
    ytQuery: '',
    ytResults: YT_CATALOG,
    playing: null,
    upload: { title: '', description: '', visibility: 'Private' },
    ig: { mode: 'post', caption: '' },
    game: { board: Array(9).fill(''), turn: 'X', status: 'Your move', wins: 0, losses: 0 },
    editor: { mediaId: null, start: 0, end: 0, aspect: '9:16', captions: false, lastExport: null },
    files,
    published: [],
    shots: 0,
    banner: '',
    spotlight: null,
    pageCache: {},
    awaitingConfirm: false,
    clock: new Date().toISOString().slice(11, 16),
    stepCount: 0,
  };
}

/* ------------------------------------------------------------------ layout */

const W = VIEWPORT.w;
const STATUS_H = 28;
const BAR_Y = STATUS_H;
const BAR_H = 54;
const BODY_Y = BAR_Y + BAR_H + 8;

function grid(
  x: number,
  y: number,
  cols: number,
  rows: number,
  cellW: number,
  cellH: number,
  gap: number,
): Bounds[] {
  const out: Bounds[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      out.push({ x: x + c * (cellW + gap), y: y + r * (cellH + gap), w: cellW, h: cellH });
    }
  }
  return out;
}

class Stack {
  y: number;
  constructor(public x: number, public w: number, startY = BODY_Y, public gap = 8) {
    this.y = startY;
  }
  next(h: number): Bounds {
    const b = { x: this.x, y: this.y, w: this.w, h };
    this.y += h + this.gap;
    return b;
  }
}

/* ------------------------------------------------------------------ render */

type Built = { nodes: UiNode[]; title: string };

function build(state: SimState): Built {
  let n = 0;
  const route = state.route;
  const mk = (role: NodeRole, label: string, bounds: Bounds, extra: Partial<UiNode> = {}): UiNode => ({
    id: `${route}#${n++}`,
    role,
    label,
    bounds,
    ...extra,
  });

  const nodes: UiNode[] = [];
  const statusBar = () =>
    nodes.push(
      mk('text', `${state.clock}  nickel 5G  92%`, {
        x: 12,
        y: 4,
        w: W - 24,
        h: 20,
      }),
    );
  const topBar = (title: string, actions: { label: string; onTap: string; hint?: string }[]) => {
    nodes.push(mk('header', title, { x: 16, y: BAR_Y + 14, w: 200, h: 28 }));
    actions.forEach((a, i) => {
      nodes.push(
        mk('button', a.label, { x: W - 20 - (actions.length - i) * 84, y: BAR_Y + 10, w: 76, h: 36 }, {
          clickable: true,
          onTap: a.onTap,
          hint: a.hint,
        }),
      );
    });
  };
  const bottomTabs = (items: { label: string; onTap: string; active?: boolean }[]) => {
    const cw = W / items.length;
    items.forEach((it, i) => {
      nodes.push(
        mk('tab', it.label, { x: i * cw, y: VIEWPORT.h - 56, w: cw, h: 52 }, {
          clickable: true,
          onTap: it.onTap,
          selected: it.active,
        }),
      );
    });
  };

  statusBar();

  switch (route) {
    case 'home': {
      nodes.push(mk('input', 'Search apps', { x: 20, y: BAR_Y + 6, w: W - 40, h: 44 }, { editable: true, value: state.texts.appSearch ?? '', onTap: 'home.search' }));
      const tiles = grid(20, BODY_Y + 56, 4, 2, 76, 92, 22);
      const icons = [
        ['Chrome', 'open:com.android.chrome'],
        ['YouTube', 'open:com.google.android.youtube'],
        ['Instagram', 'open:com.instagram.android'],
        ['Photos', 'open:com.google.android.apps.photos'],
        ['Camera', 'open:com.android.camera2'],
        ['Games', 'open:com.nick.games'],
        ['Settings', 'open:com.android.settings'],
        ['Editor', 'open:com.nick.editor'],
      ];
      icons.forEach(([label, onTap], i) => {
        const b = tiles[i];
        nodes.push(mk('icon', label, { x: b.x, y: b.y, w: b.w, h: b.h - 18 }, { clickable: true, onTap }));
        nodes.push(mk('text', label, { x: b.x - 6, y: b.y + b.h - 16, w: b.w + 12, h: 16 }));
      });
      const dock = grid(28, VIEWPORT.h - 130, 4, 1, 74, 62, 12);
      ['Phone', 'Messages', 'Maps', 'Mail'].forEach((label, i) => {
        nodes.push(mk('icon', label, dock[i], { clickable: true, onTap: `toast:${label} is not installed in the simulator` }));
      });
      nodes.push(
        mk('text', 'No pending notifications', { x: 20, y: BODY_Y + 250, w: W - 40, h: 40 }, { hint: 'status' }),
      );
      break;
    }

    case 'chrome': {
      topBar('Chrome', [
        { label: '⋮', onTap: 'chrome.menu' },
        { label: 'Tabs', onTap: 'toast:1 tab open' },
      ]);
      nodes.push(
        mk('input', 'Search or type URL', { x: 16, y: BAR_Y + 62, w: W - 100, h: 40 }, {
          editable: true,
          value: state.texts.url ?? state.url,
          onTap: 'chrome.focus',
        }),
      );
      nodes.push(mk('button', 'Go', { x: W - 78, y: BAR_Y + 62, w: 62, h: 40 }, { clickable: true, onTap: 'chrome.go' }));
      const s = new Stack(16, W - 32, BODY_Y + 108);
      if (!state.page) {
        nodes.push(mk('text', 'Type a URL or say "browse <site>"', s.next(28)));
        nodes.push(
          mk('button', 'Open example.com', s.next(44), { clickable: true, onTap: 'link:https://example.com' }),
        );
      } else {
        nodes.push(mk('text', state.page.url, s.next(20), { hint: 'url' }));
        nodes.push(mk('header', state.page.title, s.next(56)));
        for (const line of state.page.body.slice(0, 8)) {
          nodes.push(mk('text', line.slice(0, 220), s.next(line.length > 100 ? 58 : 30)));
        }
        for (const l of state.page.links.slice(0, 3)) {
          nodes.push(mk('button', l.label, s.next(40), { clickable: true, onTap: `link:${l.url}` }));
        }
      }
      break;
    }

    case 'youtube.home':
    case 'youtube.search': {
      topBar('YouTube', [
        { label: 'Cast', onTap: 'toast:No devices found' },
        { label: 'Search', onTap: 'yt.focus' },
      ]);
      const s = new Stack(16, W - 32, BODY_Y);
      if (route === 'youtube.search') {
        nodes.push(
          mk('input', 'Search YouTube', s.next(44), {
            editable: true,
            value: state.texts.ytq ?? state.ytQuery,
            onTap: 'yt.focus',
          }),
        );
        nodes.push(mk('button', 'Search', s.next(40), { clickable: true, onTap: 'yt.doSearch' }));
      }
      nodes.push(mk('button', 'Upload a video', s.next(44), { clickable: true, onTap: 'yt.upload' }));
      const list = state.ytResults.slice(0, 5);
      for (const v of list) {
        const b = s.next(112);
        nodes.push(mk('video', v.title, { ...b, h: 62 }, { clickable: true, onTap: `yt.play:${v.id}` }));
        nodes.push(mk('text', `${v.channel} · ${v.views}`, { x: b.x, y: b.y + 64, w: b.w, h: 22 }));
        nodes.push(mk('button', 'Save', { x: b.x + b.w - 64, y: b.y + 66, w: 60, h: 24 }, { clickable: true, onTap: `yt.save:${v.id}` }));
      }
      bottomTabs([
        { label: 'Home', onTap: 'nav:youtube.home', active: route === 'youtube.home' },
        { label: 'Shorts', onTap: 'toast:Shorts' },
        { label: 'Create', onTap: 'yt.upload' },
        { label: 'Subscriptions', onTap: 'toast:Subs' },
        { label: 'You', onTap: 'toast:You' },
      ]);
      break;
    }

    case 'youtube.player': {
      topBar('YouTube', [{ label: 'Back', onTap: 'key:back' }]);
      const video = state.ytResults.find((v) => v.id === state.playing) ?? state.ytResults[0];
      nodes.push(mk('video', video.title, { x: 0, y: BODY_Y, w: W, h: 220 }, { clickable: true, onTap: 'yt.togglePlay' }));
      nodes.push(mk('header', video.title, { x: 16, y: BODY_Y + 232, w: W - 32, h: 48 }));
      nodes.push(mk('text', `${video.channel} · ${video.views}`, { x: 16, y: BODY_Y + 282, w: W - 32, h: 24 }));
      nodes.push(mk('button', 'Like', { x: 16, y: BODY_Y + 316, w: 90, h: 40 }, { clickable: true, onTap: 'yt.like' }));
      nodes.push(mk('button', 'Share', { x: 116, y: BODY_Y + 316, w: 90, h: 40 }, { clickable: true, onTap: 'toast:Share sheet' }));
      break;
    }

    case 'youtube.upload': {
      topBar('Upload a video', [{ label: 'Back', onTap: 'key:back' }]);
      const s = new Stack(16, W - 32, BODY_Y);
      nodes.push(mk('text', 'Details', s.next(24)));
      nodes.push(
        mk('input', 'Title (required)', s.next(46), {
          editable: true,
          value: state.texts['up.title'] ?? state.upload.title,
          onTap: 'focus:up.title',
        }),
      );
      nodes.push(
        mk('input', 'Description', s.next(72), {
          editable: true,
          value: state.texts['up.desc'] ?? state.upload.description,
          onTap: 'focus:up.desc',
        }),
      );
      nodes.push(mk('button', 'Select video from Photos', s.next(44), { clickable: true, onTap: 'up.pick' }));
      if (state.upload.mediaId) {
        const f = state.files.find((x) => x.id === state.upload.mediaId);
        nodes.push(mk('text', `Selected: ${f?.name ?? state.upload.mediaId}`, s.next(24)));
      }
      nodes.push(mk('text', 'Visibility', s.next(22)));
      (['Private', 'Unlisted', 'Public'] as const).forEach((v) => {
        nodes.push(
          mk('switch', v, s.next(38), {
            clickable: true,
            onTap: `up.vis:${v}`,
            selected: state.upload.visibility === v,
          }),
        );
      });
      nodes.push(mk('button', 'Upload', s.next(48), { clickable: true, onTap: 'up.publish', hint: 'commits' }));
      break;
    }

    case 'instagram.feed': {
      topBar('Instagram', [
        { label: 'Create', onTap: 'ig.create' },
        { label: 'Search', onTap: 'toast:Explore' },
      ]);
      const s = new Stack(0, W, BODY_Y);
      const stories = grid(12, s.next(78).y, 5, 1, 66, 74, 10);
      ['Your story', 'aarav', 'meera', 'dev', 'riya'].forEach((name, i) => {
        nodes.push(mk('icon', name, stories[i], { clickable: true, onTap: `toast:${name} story` }));
      });
      const b = s.next(360);
      nodes.push(mk('image', 'Post: sunrise over Hussain Sagar', { x: 0, y: b.y, w: W, h: 240 }, { clickable: true, onTap: 'toast:Double tap to like' }));
      nodes.push(mk('text', 'riya · 2h', { x: 12, y: b.y + 246, w: W - 24, h: 20 }));
      nodes.push(mk('text', '1,204 likes', { x: 12, y: b.y + 266, w: W - 24, h: 20 }));
      nodes.push(mk('button', 'Like', { x: 12, y: b.y + 290, w: 0, h: 0 }, { clickable: true, onTap: 'toast:Liked' }));
      bottomTabs([
        { label: 'Home', onTap: 'nav:instagram.feed', active: true },
        { label: 'Search', onTap: 'toast:Explore' },
        { label: 'Create', onTap: 'ig.create' },
        { label: 'Reels', onTap: 'toast:Reels' },
        { label: 'Profile', onTap: 'toast:Profile' },
      ]);
      break;
    }

    case 'instagram.picker':
    case 'photos': {
      const isIg = route === 'instagram.picker';
      topBar(isIg ? 'New post' : 'Photos', [
        { label: state.selection.length ? `Next (${state.selection.length})` : 'Next', onTap: isIg ? 'ig.next' : 'photo.next' },
      ]);
      const s = new Stack(12, W - 24, BODY_Y);
      nodes.push(mk('text', isIg ? 'Select photos or videos' : state.selection.length ? `${state.selection.length} selected` : 'Recent', s.next(24)));
      const tiles = grid(12, s.y, 3, 3, 118, 118, 6);
      state.files.slice(0, 9).forEach((f, i) => {
        const b = tiles[i];
        if (!b) return;
        nodes.push(
          mk(f.kind === 'video' ? 'video' : 'image', f.name, b, {
            clickable: true,
            selected: state.selection.includes(f.id),
            onTap: `photo.toggle:${f.id}`,
            hint: f.durationSec ? `${f.durationSec}s` : undefined,
          }),
        );
      });
      nodes.push(
        mk('button', state.selection.length ? 'Clear selection' : 'Select all', {
          x: 12,
          y: VIEWPORT.h - 110,
          w: 160,
          h: 44,
        }, { clickable: true, onTap: 'photo.clear' }),
      );
      break;
    }

    case 'instagram.compose': {
      topBar(state.ig.mode === 'story' ? 'Add to story' : 'New post', [
        { label: 'Share', onTap: 'ig.post', hint: 'commits' },
      ]);
      const s = new Stack(12, W - 24, BODY_Y);
      const count = state.selection.length;
      nodes.push(mk('text', `${count} media selected`, s.next(22)));
      state.selection.slice(0, 3).forEach((id, i) => {
        const f = state.files.find((x) => x.id === id);
        nodes.push(mk('image', f?.name ?? id, { x: 12 + i * 124, y: s.y, w: 118, h: 118 }));
      });
      s.y += 126;
      nodes.push(
        mk('input', 'Write a caption…', s.next(96), {
          editable: true,
          value: state.texts['ig.caption'] ?? state.ig.caption,
          onTap: 'focus:ig.caption',
        }),
      );
      nodes.push(mk('switch', 'Also share to story', s.next(38), { clickable: true, onTap: 'ig.toggleStory', selected: state.ig.mode === 'story' }));
      nodes.push(mk('button', 'Add location', s.next(38), { clickable: true, onTap: 'toast:Location' }));
      break;
    }

    case 'camera': {
      topBar('Camera', [{ label: 'Flip', onTap: 'cam.flip' }]);
      nodes.push(mk('image', 'viewfinder', { x: 0, y: BODY_Y, w: W, h: 560 }, { clickable: true, onTap: 'cam.focusPeak' }));
      (['Photo', 'Video', 'Portrait'] as const).forEach((m, i) => {
        nodes.push(mk('tab', m, { x: 40 + i * 110, y: BODY_Y + 570, w: 100, h: 34 }, { clickable: true, onTap: `cam.mode:${m}`, selected: i === 0 }));
      });
      nodes.push(mk('button', 'Shutter', { x: W / 2 - 42, y: VIEWPORT.h - 170, w: 84, h: 84 }, { clickable: true, onTap: 'cam.shutter' }));
      nodes.push(mk('icon', 'Gallery', { x: 28, y: VIEWPORT.h - 140, w: 56, h: 56 }, { clickable: true, onTap: 'open:com.google.android.apps.photos' }));
      break;
    }

    case 'settings': {
      topBar('Settings', []);
      const s = new Stack(12, W - 24, BODY_Y);
      const rows: [string, string, boolean?][] = [
        ['Nick accessibility service', 'accessibility', true],
        ['Nick screen capture', 'capture', true],
        ['Nick microphone', 'mic', true],
        ['Block banking apps', 'blockBanking', true],
        ['Confirm before posting', 'confirmPost', true],
        ['Session limit', 'sessionLimit'],
        ['About Nick', 'about'],
      ];
      for (const [label, key, toggle] of rows) {
        if (toggle) {
          nodes.push(
            mk('switch', label, s.next(48), {
              clickable: true,
              onTap: `set:toggle:${key}`,
              selected: state.texts[`set.${key}`] !== 'off',
            }),
          );
        } else {
          nodes.push(mk('item', label, s.next(48), { clickable: true, onTap: `set:open:${key}` }));
        }
      }
      break;
    }

    case 'editor': {
      topBar('Editor', [{ label: 'Export', onTap: 'ed.export', hint: 'commits' }]);
      const s = new Stack(12, W - 24, BODY_Y);
      const clips = state.files.filter((f) => f.kind === 'video');
      const chosen = state.files.find((f) => f.id === state.editor.mediaId);
      if (!chosen) {
        nodes.push(mk('text', 'Choose a clip', s.next(24)));
        for (const c of clips.slice(0, 5)) {
          nodes.push(mk('button', c.name, s.next(44), { clickable: true, onTap: `ed.pick:${c.id}` }));
        }
        nodes.push(mk('text', 'No clips found', s.next(24)));
      } else {
        nodes.push(mk('video', chosen.name, { x: 12, y: s.y, w: W - 24, h: 200 }, { clickable: true, onTap: 'ed.preview' }));
        s.y += 212;
        nodes.push(mk('text', `${chosen.name} · ${chosen.durationSec ?? 0}s`, s.next(22)));
        nodes.push(mk('header', `Trim ${state.editor.start.toFixed(1)}s – ${state.editor.end.toFixed(1)}s`, s.next(30)));
        nodes.push(mk('button', 'Start +1s', s.next(38), { clickable: true, onTap: 'ed.start:+1' }));
        nodes.push(mk('button', 'Start -1s', s.next(38), { clickable: true, onTap: 'ed.start:-1' }));
        nodes.push(mk('button', 'End +1s', s.next(38), { clickable: true, onTap: 'ed.end:+1' }));
        nodes.push(mk('button', 'End -1s', s.next(38), { clickable: true, onTap: 'ed.end:-1' }));
        nodes.push(mk('text', 'Aspect ratio', s.next(22)));
        (['9:16', '1:1', '16:9'] as const).forEach((a) => {
          nodes.push(mk('switch', a, s.next(36), { clickable: true, onTap: `ed.aspect:${a}`, selected: state.editor.aspect === a }));
        });
        nodes.push(mk('switch', 'Auto captions', s.next(38), { clickable: true, onTap: 'ed.captions', selected: state.editor.captions }));
        if (state.editor.lastExport) {
          nodes.push(mk('text', `Exported: ${state.editor.lastExport}`, s.next(24)));
        }
      }
      break;
    }

    case 'games': {
      topBar('Tic Tac Toe', [{ label: 'New game', onTap: 'game.new' }]);
      const g = state.game;
      nodes.push(mk('header', g.status, { x: 16, y: BODY_Y, w: W - 32, h: 32 }));
      nodes.push(mk('text', `You ${g.wins} — ${g.losses} Bot`, { x: 16, y: BODY_Y + 34, w: W - 32, h: 22 }));
      const cells = grid(48, BODY_Y + 76, 3, 3, 96, 96, 8);
      g.board.forEach((mark, i) => {
        nodes.push(
          mk('cell', mark || `cell ${i + 1}`, cells[i], {
            clickable: true,
            onTap: `game.cell:${i}`,
            hint: mark ? 'filled' : 'empty',
          }),
        );
      });
      break;
    }
  }

  const app = appByRoute(route)?.package ?? 'com.nick.launcher';
  const titleMap: Record<string, string> = {
    home: 'Home',
    chrome: 'Chrome',
    'youtube.home': 'YouTube',
    'youtube.search': 'YouTube · Search',
    'youtube.upload': 'YouTube · Upload',
    'youtube.player': 'YouTube · Player',
    'instagram.feed': 'Instagram',
    'instagram.picker': 'Instagram · New post',
    'instagram.compose': 'Instagram · Compose',
    photos: 'Photos',
    camera: 'Camera',
    settings: 'Settings',
    games: 'Games',
  };

  return { nodes: nodes.filter((nd) => nd.bounds.w > 0 && nd.bounds.h > 0), title: titleMap[route] ?? route };
}

export function render(state: SimState): Screen {
  const { nodes, title } = build(state);
  return {
    app: appByRoute(state.route)?.package ?? 'com.nick.launcher',
    route: state.route,
    title,
    nodes,
    keyboard: state.focus !== null,
    banner: state.banner || undefined,
    spotlight: state.spotlight,
  };
}

/* ------------------------------------------------------------------ helpers */

export function resolveTarget(screen: Screen, t: Target): UiNode | null {
  if ('nodeId' in t) return screen.nodes.find((n) => n.id === t.nodeId) ?? null;
  if ('x' in t) return screen.nodes.find((n) => contains(n.bounds, t)) ?? null;
  const needle = t.label.toLowerCase();
  const hits = screen.nodes.filter(
    (n) => n.label.toLowerCase().includes(needle) && (!t.role || n.role === t.role),
  );
  // A header can share a label with the button that matters ("Upload a video"
  // header vs "Upload" button). Always prefer something you can actually touch.
  const touchable = hits.filter((n) => n.clickable || n.editable);
  const pool = touchable.length ? touchable : hits;
  return pool[t.nth ?? 0] ?? null;
}

export function contains(b: Bounds, p: { x: number; y: number }): boolean {
  return p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h;
}

export function hashScreen(s: Screen): string {
  // the spotlight counts: it is drawn on the screen and the human must see it
  const spot = s.spotlight ? `@${Math.round(s.spotlight.x)},${Math.round(s.spotlight.y)}:${s.spotlight.text}` : '';
  const key = `${s.app}|${s.route}|${s.banner ?? ''}|${spot}|${s.nodes.map((n) => `${n.role}:${n.label}${n.selected ? '*' : ''}`).join('|')}`;
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

/* ------------------------------------------------------------------ device */

const RISKY_PACKAGES = ['com.android.settings']; // demo: settings is guarded

export class SimDevice implements Device {
  private s: SimState;
  private lastHash = '';
  constructor(state: SimState = initialState()) {
    this.s = state;
  }
  get simState(): SimState {
    return this.s;
  }
  observe(): Screen {
    return render(this.s);
  }
  state(): unknown {
    return this.s;
  }

  /** called by the server's browse tool so the browser app shows real text */
  cachePage(page: { title: string; url: string; body: string[]; links: { label: string; url: string }[] }) {
    this.s.pageCache[page.url] = page;
  }

  private nav(route: Route, push = true) {
    if (push) this.s.history.push(this.s.route);
    this.s.route = route;
    this.s.focus = null;
    this.s.scroll = 0;
  }

  /**
   * Which text key does typing land in?
   *
   * A text field still has a handler ("open search", "focus the caption") and
   * that handler is what decides the key — so run it and only fall back to the
   * node id if the field really is inert.
   */
  private focusFor(node: UiNode) {
    this.s.focus = null;
    if (node.onTap) this.dispatch(node.onTap, node, this.observe());
    if (!this.s.focus) this.s.focus = node.hint ?? node.id;
  }

  private toast(msg: string) {
    this.s.banner = msg;
  }

  async execute(action: Action): Promise<Observation> {
    const before = this.observe();
    const beforeHash = hashScreen(before);
    let ok = true;
    let note = '';

    try {
      switch (action.verb) {
        case 'tap':
        case 'long_press': {
          this.s.spotlight = null;
          const node = resolveTarget(before, action.target);
          if (!node) {
            ok = false;
            note = `no control matched ${describeTarget(action.target)}`;
            break;
          }
          if (!node.clickable && !node.editable) {
            ok = false;
            note = `"${node.label}" is not interactive`;
            break;
          }
          if (node.editable) {
            this.focusFor(node);
            note = `focused "${node.label}"`;
            break;
          }
          if (RISKY_PACKAGES.includes(before.app) && /delete|uninstall|reset/i.test(node.label)) {
            ok = false;
            note = `refused: "${node.label}" is destructive`;
            break;
          }
          const r = this.dispatch(node.onTap ?? '', node, before);
          ok = r.ok;
          note = r.note;
          break;
        }
        case 'select': {
          this.s.spotlight = null;
          const node = resolveTarget(before, action.target);
          if (!node) {
            ok = false;
            note = `nothing selectable matched ${describeTarget(action.target)}`;
            break;
          }
          if (!node.onTap?.startsWith('photo.toggle:')) {
            ok = false;
            note = `"${node.label}" is not a selectable media tile`;
            break;
          }
          const r = this.dispatch(node.onTap, node, before);
          ok = r.ok;
          note = r.note;
          break;
        }
        case 'type': {
          if (action.target) {
            const node = resolveTarget(before, action.target);
            if (node?.editable) this.focusFor(node);
          }
          if (!this.s.focus) {
            ok = false;
            note = 'nothing is focused — tap a text field first';
            break;
          }
          this.s.texts[this.s.focus] = (this.s.texts[this.s.focus] ?? '') + action.text;
          note = `typed into ${this.s.focus}`;
          break;
        }
        case 'clear': {
          if (action.target) {
            const node = resolveTarget(before, action.target);
            if (node?.editable) this.focusFor(node);
          }
          if (!this.s.focus) {
            ok = false;
            note = 'nothing is focused';
            break;
          }
          this.s.texts[this.s.focus] = '';
          note = 'cleared text';
          break;
        }
        case 'swipe':
        case 'scroll': {
          // A finger that moves up reveals what is below, so the direction of the
          // *content* is the opposite of the direction of the finger — the same rule
          // the real phone applies, so a demo and a device behave alike.
          const dir =
            action.verb === 'scroll'
              ? action.direction
              : (() => {
                  const dx = action.to.x - action.from.x;
                  const dy = action.to.y - action.from.y;
                  if (Math.abs(dy) >= Math.abs(dx)) return dy < 0 ? ('down' as const) : ('up' as const);
                  return dx < 0 ? ('right' as const) : ('left' as const);
                })();
          const amt = (action.verb === 'scroll' ? (action.amount ?? 300) : 300) / 300;
          this.s.scroll = Math.max(0, this.s.scroll + (dir === 'down' || dir === 'up' ? amt : 0));
          note = `scrolled ${dir}`;
          break;
        }
        case 'key': {
          if (action.key === 'back') {
            const prev = this.s.history.pop();
            if (prev) {
              this.s.route = prev;
              this.s.focus = null;
              note = `back to ${prev}`;
            } else {
              note = 'already at the top';
            }
          } else if (action.key === 'home') {
            this.nav('home');
            this.s.history = [];
            note = 'went home';
          } else if (action.key === 'refs' as never) {
            note = 'no-op';
          } else if (action.key === 'recents') {
            this.nav('home');
            note = 'recents';
          } else if (action.key === 'enter') {
            const r = this.dispatch(this.s.route === 'youtube.search' ? 'yt.doSearch' : 'chrome.go', null, before);
            ok = r.ok;
            note = r.note;
          }
          break;
        }
        case 'open_app': {
          const app = APPS.find((a) => a.package === action.app) ?? appByPackage(action.app);
          if (!app) {
            ok = false;
            note = `${action.app} is not installed`;
            break;
          }
          this.nav(app.route as Route);
          note = `opened ${app.label}`;
          break;
        }
        case 'deep_link': {
          const r = this.deepLink(action.url);
          ok = r.ok;
          note = r.note;
          break;
        }
        case 'wait': {
          const ms = Math.min(Math.max(action.ms, 0), 2000);
          await new Promise((res) => setTimeout(res, ms));
          note = `waited ${ms}ms`;
          break;
        }
        case 'call': {
          // a simulator has no radio; the phone answers this one for real
          note = `would dial ${action.number} on a phone`;
          ok = false;
          break;
        }
        case 'camera': {
          // the simulator has no lens; a phone answers this with a real frame
          note = 'no camera on the simulator — this one answers on a phone';
          break;
        }
        case 'screenshot':
        case 'look':
        case 'spotlight': {
          if (action.verb === 'spotlight') {
            const t = action.target;
            const node = t ? resolveTarget(before, t) : null;
            if (t && 'x' in t) {
              this.s.spotlight = { x: t.x, y: t.y, text: action.text ?? '' };
              note = 'spotlighted a point';
              break;
            }
            this.s.spotlight = {
              x: node ? node.bounds.x + node.bounds.w / 2 : W / 2,
              y: node ? node.bounds.y + node.bounds.h / 2 : 200,
              text: action.text ?? node?.label ?? '',
            };
            note = `spotlighted ${node?.label ?? 'screen'}`;
          } else {
            note = 'captured screen';
          }
          break;
        }
        case 'confirm':
        case 'cancel':
        case 'hangup':
        case 'say':
        case 'tool': {
          note = `${action.verb} handled by the agent runtime`;
          break;
        }
        default: {
          ok = false;
          note = `unsupported verb`;
        }
      }
    } catch (err) {
      ok = false;
      note = `device error: ${(err as Error).message}`;
    }

    this.s.stepCount++;
    const after = this.observe();
    const afterHash = hashScreen(after);
    return {
      ok,
      note,
      screen: after,
      screenHash: afterHash,
      changed: beforeHash !== afterHash,
    };
  }

  private dispatch(onTap: string, node: UiNode | null, before: Screen): { ok: boolean; note: string } {
    const [verb, ...rest] = onTap.split(':');
    const arg = rest.join(':');
    switch (verb) {
      case 'open': {
        const app = appByPackage(arg);
        if (!app) return { ok: false, note: `${arg} not installed` };
        this.nav(app.route as Route);
        return { ok: true, note: `opened ${app.label}` };
      }
      case 'nav':
        this.nav(arg as Route);
        return { ok: true, note: `navigated to ${arg}` };
      case 'toast':
        this.toast(arg);
        return { ok: true, note: arg };
      case 'focus':
        this.s.focus = arg;
        return { ok: true, note: `focused ${arg}` };
      case 'home.search':
        this.s.focus = 'appSearch';
        return { ok: true, note: 'focused app search' };
      case 'chrome.focus':
        this.s.focus = 'url';
        return { ok: true, note: 'focused the address bar' };
      case 'chrome.go': {
        const typed = (this.s.texts.url ?? '').trim();
        if (!typed) return { ok: false, note: 'address bar is empty' };
        this.s.url = typed;
        this.s.page = this.localPage(typed);
        return { ok: true, note: `loaded ${typed}` };
      }
      case 'chrome.menu':
        this.toast('Menu');
        return { ok: true, note: 'opened menu' };
      case 'link': {
        this.s.url = arg;
        this.s.page = this.localPage(arg);
        return { ok: true, note: `loaded ${arg}` };
      }
      case 'yt.focus':
        this.nav('youtube.search');
        this.s.focus = 'ytq';
        return { ok: true, note: 'opened YouTube search' };
      case 'yt.doSearch': {
        const q = (this.s.texts.ytq ?? '').trim();
        if (!q) return { ok: false, note: 'search box is empty' };
        this.s.ytQuery = q;
        const hits = YT_CATALOG.filter((v) => v.title.toLowerCase().includes(q.toLowerCase()));
        this.s.ytResults = hits.length ? hits : YT_CATALOG;
        return { ok: true, note: `searched YouTube for "${q}" (${this.s.ytResults.length} results)` };
      }
      case 'yt.upload':
        this.nav('youtube.upload');
        return { ok: true, note: 'opened the upload flow' };
      case 'yt.play':
        this.s.playing = arg;
        this.nav('youtube.player');
        return { ok: true, note: `playing ${arg}` };
      case 'yt.togglePlay':
        this.toast('Paused');
        return { ok: true, note: 'toggled playback' };
      case 'yt.like':
        this.toast('Liked');
        return { ok: true, note: 'liked' };
      case 'yt.save':
        this.toast('Saved to Watch later');
        return { ok: true, note: 'saved' };
      case 'up.pick':
        this.s.picker = { purpose: 'youtube' };
        this.nav('photos');
        return { ok: true, note: 'opened the media picker' };
      case 'up.vis':
        this.s.upload.visibility = arg as 'Private' | 'Unlisted' | 'Public';
        return { ok: true, note: `visibility ${arg}` };
      case 'up.publish': {
        const title = this.s.texts['up.title'] ?? this.s.upload.title;
        if (!title) return { ok: false, note: 'a title is required before uploading' };
        if (!this.s.upload.mediaId) return { ok: false, note: 'no video selected' };
        this.s.upload.title = title;
        this.s.upload.description = this.s.texts['up.desc'] ?? this.s.upload.description;
        this.s.published.push({
          platform: 'youtube',
          title,
          mediaId: this.s.upload.mediaId,
          visibility: this.s.upload.visibility,
          at: Date.now(),
          live: false,
        });
        this.toast(`Upload queued: ${title} (${this.s.upload.visibility})`);
        this.nav('youtube.home');
        return { ok: true, note: `uploaded "${title}" to YouTube` };
      }
      case 'photo.toggle': {
        const i = this.s.selection.indexOf(arg);
        if (i >= 0) this.s.selection.splice(i, 1);
        else this.s.selection.push(arg);
        const f = this.s.files.find((x) => x.id === arg);
        return { ok: true, note: `${i >= 0 ? 'deselected' : 'selected'} ${f?.name ?? arg} (${this.s.selection.length} total)` };
      }
      case 'photo.clear':
        this.s.selection = [];
        return { ok: true, note: 'selection cleared' };
      case 'photo.next': {
        if (!this.s.selection.length) return { ok: false, note: 'nothing selected' };
        const purpose = this.s.picker?.purpose;
        if (purpose === 'youtube') {
          const first = this.s.files.find((f) => f.id === this.s.selection[0]);
          if (first?.kind !== 'video') return { ok: false, note: 'YouTube needs a video file' };
          this.s.upload.mediaId = first.id;
          this.nav('youtube.upload');
          return { ok: true, note: `attached ${first.name}` };
        }
        this.nav('instagram.compose');
        return { ok: true, note: `carried ${this.s.selection.length} into the composer` };
      }
      case 'ig.create':
        this.s.picker = { purpose: 'instagram-post' };
        this.s.selection = [];
        this.nav('instagram.picker');
        return { ok: true, note: 'opened the post picker' };
      case 'ig.next': {
        if (!this.s.selection.length) return { ok: false, note: 'select at least one item' };
        this.nav('instagram.compose');
        return { ok: true, note: `carried ${this.s.selection.length} into the composer` };
      }
      case 'ig.toggleStory':
        this.s.ig.mode = this.s.ig.mode === 'story' ? 'post' : 'story';
        return { ok: true, note: `mode ${this.s.ig.mode}` };
      case 'ig.post': {
        const caption = this.s.texts['ig.caption'] ?? this.s.ig.caption;
        this.s.ig.caption = caption;
        this.s.published.push({
          platform: this.s.ig.mode === 'story' ? 'instagram-story' : 'instagram',
          title: caption.slice(0, 60) || '(no caption)',
          caption,
          mediaId: this.s.selection[0],
          at: Date.now(),
          live: false,
        });
        this.toast(`Posted ${this.s.selection.length} item(s) to Instagram`);
        this.nav('instagram.feed');
        this.s.selection = [];
        return { ok: true, note: 'posted to Instagram' };
      }
      case 'cam.shutter': {
        this.s.shots++;
        const id = `shot${this.s.shots}`;
        this.s.files.unshift({
          id,
          name: `IMG_${2100 + this.s.shots}.jpg`,
          kind: 'photo',
          width: 3024,
          height: 4032,
          createdAt: Date.now(),
        });
        this.toast('Photo saved to Photos');
        return { ok: true, note: 'captured a photo' };
      }
      case 'cam.flip':
        this.toast('Front camera');
        return { ok: true, note: 'flipped camera' };
      case 'cam.mode':
        return { ok: true, note: `mode ${arg}` };
      case 'cam.focusPeak':
        return { ok: true, note: 'focus locked' };
      case 'set':
        this.toast(`${arg} toggled`);
        return { ok: true, note: `${arg} toggled` };
      case 'ed.pick': {
        const f = this.s.files.find((x) => x.id === arg);
        if (!f || f.kind !== 'video') return { ok: false, note: 'that is not a video file' };
        this.s.editor = { ...this.s.editor, mediaId: f.id, start: 0, end: f.durationSec ?? 10, lastExport: null };
        return { ok: true, note: `editing ${f.name}` };
      }
      case 'ed.start':
      case 'ed.end': {
        if (!this.s.editor.mediaId) return { ok: false, note: 'choose a clip first' };
        const delta = Number(arg.replace('+', '')) || 0;
        const key = verb === 'ed.start' ? 'start' : 'end';
        const f = this.s.files.find((x) => x.id === this.s.editor.mediaId);
        const dur = f?.durationSec ?? 30;
        this.s.editor[key] = Math.max(0, Math.min(key === 'start' ? this.s.editor.end - 1 : dur, this.s.editor[key] + delta));
        return { ok: true, note: `${key} ${this.s.editor[key].toFixed(1)}s` };
      }
      case 'ed.aspect':
        this.s.editor.aspect = arg as '9:16' | '1:1' | '16:9';
        return { ok: true, note: `aspect ${arg}` };
      case 'ed.captions':
        this.s.editor.captions = !this.s.editor.captions;
        return { ok: true, note: `captions ${this.s.editor.captions ? 'on' : 'off'}` };
      case 'ed.preview':
        return { ok: true, note: 'previewing' };
      case 'ed.export': {
        const e = this.s.editor;
        if (!e.mediaId) return { ok: false, note: 'choose a clip first' };
        const f = this.s.files.find((x) => x.id === e.mediaId);
        const label = `${f?.name ?? e.mediaId} ${e.aspect} ${e.start.toFixed(1)}-${e.end.toFixed(1)}s${e.captions ? ' +captions' : ''}`;
        e.lastExport = label;
        this.toast(`Exporting ${label}`);
        return { ok: true, note: `export queued: ${label}` };
      }
      default:
        break;
    }
    return this.dispatchFallback(verb, arg);
  }

  /** Handlers split out for size; `verb` is the part before the first colon. */
  private dispatchFallback(verb: string, arg: string): { ok: boolean; note: string } {
    switch (verb) {
      case 'game.new':
        this.s.game.board = Array(9).fill('');
        this.s.game.turn = 'X';
        this.s.game.status = 'Your move';
        return { ok: true, note: 'new game' };
      case 'game.cell': {
        const i = Number(arg);
        const g = this.s.game;
        if (!Number.isInteger(i) || i < 0 || i > 8) return { ok: false, note: 'bad cell' };
        if (g.board[i]) return { ok: false, note: `cell ${i + 1} is taken` };
        if (g.turn !== 'X') return { ok: false, note: 'wait for the bot' };
        g.board[i] = 'X';
        const winner = winnerOf(g.board);
        if (winner) {
          g.status = winner === 'X' ? 'You win' : 'Bot wins';
          if (winner === 'X') g.wins++;
          else g.losses++;
          return { ok: true, note: `played cell ${i + 1} — ${g.status}` };
        }
        if (g.board.every(Boolean)) {
          g.status = 'Draw';
          return { ok: true, note: 'played — draw' };
        }
        const bot = bestMove(g.board);
        g.board[bot] = 'O';
        const w2 = winnerOf(g.board);
        if (w2) {
          g.status = w2 === 'O' ? 'Bot wins' : 'You win';
          if (w2 === 'O') g.losses++;
          else g.wins++;
        } else if (g.board.every(Boolean)) {
          g.status = 'Draw';
        } else {
          g.status = 'Your move';
        }
        return { ok: true, note: `played cell ${i + 1}, bot took ${bot + 1} — ${g.status}` };
      }
      default:
        return { ok: false, note: `no handler for "${verb}"` };
    }
  }

  private localPage(url: string) {
    const cached = this.s.pageCache[url];
    if (cached) return cached;
    const clean = url.replace(/^https?:\/\//, '');
    return {
      title: clean.split('/')[0],
      url,
      body: [
        `This is the simulator's built-in browser. It rendered ${clean} from a stub,`,
        'because a real page fetch happens on the server through the browse tool.',
        'Ask the agent to "browse <url>" and the server fetches it for real, then',
        'feeds the readable text back into this screen.',
      ],
      links: [{ label: `Search the web for ${clean}`, url: `https://www.google.com/search?q=${encodeURIComponent(clean)}` }],
    };
  }

  private deepLink(url: string): { ok: boolean; note: string } {
    if (/^youtube:\/\/results\?search_query=/.test(url)) {
      const q = decodeURIComponent(url.split('search_query=')[1] ?? '');
      this.nav('youtube.search');
      this.s.texts.ytq = q;
      this.s.ytQuery = q;
      const hits = YT_CATALOG.filter((v) => v.title.toLowerCase().includes(q.toLowerCase()));
      this.s.ytResults = hits.length ? hits : YT_CATALOG;
      return { ok: true, note: `deep link → YouTube results for "${q}"` };
    }
    if (/^youtube:\/\/upload$/.test(url)) {
      this.nav('youtube.upload');
      return { ok: true, note: 'deep link → upload flow' };
    }
    if (/^instagram:\/\/camera$/.test(url)) {
      this.s.picker = { purpose: 'instagram-post' };
      this.nav('instagram.picker');
      return { ok: true, note: 'deep link → Instagram picker' };
    }
    if (/^instagram:\/\/library/.test(url)) {
      const asset = new URLSearchParams(url.split('?')[1] ?? '').get('AssetPath');
      if (asset) this.s.selection = [asset.split('/').pop() ?? asset];
      this.nav('instagram.compose');
      return { ok: true, note: 'deep link → Instagram compose with asset' };
    }
    if (/^(https?:\/\/|www\.)/.test(url)) {
      this.nav('chrome');
      this.s.url = url;
      this.s.page = this.localPage(url);
      return { ok: true, note: `deep link → Chrome at ${url}` };
    }
    if (/^android\.settings/.test(url)) {
      this.nav('settings');
      return { ok: true, note: 'deep link → Settings' };
    }
    return { ok: false, note: `no app registered for ${url}` };
  }
}

function describeTarget(t: Target): string {
  if ('nodeId' in t) return `node ${t.nodeId}`;
  if ('label' in t) return `label "${t.label}"`;
  return `(${t.x},${t.y})`;
}

const LINES = [
  [0, 1, 2],
  [3, 4, 5],
  [6, 7, 8],
  [0, 3, 6],
  [1, 4, 7],
  [2, 5, 8],
  [0, 4, 8],
  [2, 4, 6],
];

export function winnerOf(b: ('' | 'X' | 'O')[]): 'X' | 'O' | null {
  for (const [a, c, d] of LINES) {
    if (b[a] && b[a] === b[c] && b[a] === b[d]) return b[a] as 'X' | 'O';
  }
  return null;
}

/** Bot: win if it can, block if it must, else centre > corner > edge. */
export function bestMove(b: ('' | 'X' | 'O')[]): number {
  const empty = b.map((v, i) => (v ? -1 : i)).filter((i) => i >= 0);
  for (const mark of ['O', 'X'] as const) {
    for (const i of empty) {
      const copy = [...b];
      copy[i] = mark;
      if (winnerOf(copy) === mark) return i;
    }
  }
  for (const pref of [4, 0, 2, 6, 8, 1, 3, 5, 7]) {
    if (empty.includes(pref)) return pref;
  }
  return empty[0] ?? 0;
}

export const VERB_LIST: Verb[] = [
  'tap',
  'long_press',
  'type',
  'clear',
  'swipe',
  'scroll',
  'key',
  'open_app',
  'deep_link',
  'call',
  'select',
  'wait',
  'screenshot',
  'look',
  'spotlight',
  'confirm',
  'cancel',
  'hangup',
  'say',
  'tool',
];
