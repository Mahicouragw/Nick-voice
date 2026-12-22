/**
 * The App Map: the answer to "if there are multiple media/apps, how does it
 * control them?"
 *
 * A phone can only show ONE app at a time. So an agent never controls several
 * apps at once — it controls WHICH app is in front, then acts on the front
 * screen. The App Map makes "which app" a resolved, deterministic decision
 * instead of a hunt for an icon on the launcher.
 *
 * Resolution ladder, cheapest first:
 *   1. deep link / intent  — jumps straight to the right screen inside the app
 *   2. accessibility match — finds the control by label on the current screen
 *   3. vision grounding    — a model looks at the pixels (slow, last resort)
 *   4. hand off to human   — asks the user, never guesses on a risky screen
 */

export interface AppEntry {
  /** what the user calls it */
  keys: string[];
  label: string;
  package: string;
  /** simulator route id */
  route: string;
  /** launch bytes the real Android bridge uses (ACTION_MAIN or VIEW) */
  launch: { intent: 'main' | 'view'; data?: string };
  /** deep links the agent prefers over tapping through the UI */
  deepLinks: { pattern: string; describe: string }[];
  /** verbs the agent is allowed to use in this app */
  capabilities: string[];
  /** app-specific selectors for surfaces that are hard to read */
  skills?: Record<string, string>;
}

export const APPS: AppEntry[] = [
  {
    keys: ['chrome', 'browser', 'web', 'google', 'internet', 'search'],
    label: 'Chrome',
    package: 'com.android.chrome',
    route: 'chrome',
    launch: { intent: 'main' },
    deepLinks: [
      { pattern: 'https://*', describe: 'open a URL directly in a tab' },
      { pattern: 'https://www.google.com/search?q=*', describe: 'run a web search' },
    ],
    capabilities: ['tap', 'type', 'scroll', 'deep_link'],
  },
  {
    keys: ['youtube', 'yt', 'video', 'watch'],
    label: 'YouTube',
    package: 'com.google.android.youtube',
    route: 'youtube.home',
    launch: { intent: 'main' },
    deepLinks: [
      { pattern: 'youtube://results?search_query=*', describe: 'search results' },
      { pattern: 'https://youtu.be/*', describe: 'one video' },
      { pattern: 'youtube://upload', describe: 'upload flow' },
    ],
    capabilities: ['tap', 'type', 'scroll', 'upload_video', 'play'],
    skills: {
      uploadEntry: 'tap label "Create" -> "Upload a video"',
      visibility: 'radio: Private | Unlisted | Public',
    },
  },
  {
    keys: ['instagram', 'insta', 'ig', 'story', 'reel', 'post'],
    label: 'Instagram',
    package: 'com.instagram.android',
    route: 'instagram.feed',
    launch: { intent: 'main' },
    deepLinks: [
      { pattern: 'instagram://camera', describe: 'open the camera composer' },
      { pattern: 'instagram://library?AssetPath=*', describe: 'share one asset' },
    ],
    capabilities: ['tap', 'type', 'scroll', 'multi_select', 'post'],
    skills: {
      picker: 'multi-select grid; use select verb on each item, then tap Next',
    },
  },
  {
    keys: ['photos', 'gallery', 'pictures', 'images', 'camera roll', 'album'],
    label: 'Photos',
    package: 'com.google.android.apps.photos',
    route: 'photos',
    launch: { intent: 'main' },
    deepLinks: [],
    capabilities: ['tap', 'select', 'multi_select', 'share'],
  },
  {
    keys: ['camera', 'selfie', 'take a photo', 'shoot'],
    label: 'Camera',
    package: 'com.android.camera2',
    route: 'camera',
    launch: { intent: 'main' },
    deepLinks: [{ pattern: 'android.media.action.IMAGE_CAPTURE', describe: 'system capture intent' }],
    capabilities: ['tap'],
  },
  {
    keys: ['settings', 'preferences', 'accessibility'],
    label: 'Settings',
    package: 'com.android.settings',
    route: 'settings',
    launch: { intent: 'main' },
    deepLinks: [{ pattern: 'android.settings.ACCESSIBILITY_SETTINGS', describe: 'accessibility page' }],
    capabilities: ['tap', 'type', 'scroll'],
  },
  {
    keys: ['editor', 'edit', 'video editor', 'trim', 'cut', 'reel maker'],
    label: 'Editor',
    package: 'com.nick.editor',
    route: 'editor',
    launch: { intent: 'main' },
    deepLinks: [{ pattern: 'nick://editor?clip=*', describe: 'open the editor on one clip' }],
    capabilities: ['tap', 'trim', 'aspect', 'captions', 'export'],
    skills: {
      trim: 'Start/End +/- buttons, 1s steps',
      aspect: '9:16 reels · 1:1 feed · 16:9 youtube',
    },
  },
  {
    keys: ['game', 'games', 'play', 'tic tac toe', 'tic-tac-toe'],
    label: 'Games',
    package: 'com.nick.games',
    route: 'games',
    launch: { intent: 'main' },
    deepLinks: [],
    capabilities: ['tap'],
  },
];

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();

export function resolveApp(text: string): AppEntry | null {
  const n = norm(text);
  if (!n) return null;
  let best: { app: AppEntry; score: number } | null = null;
  for (const app of APPS) {
    for (const key of app.keys) {
      const k = norm(key);
      if (!k) continue;
      if (n === k) return app;
      if (n.split(' ').includes(k) || n.includes(k)) {
        const score = k.length;
        if (!best || score > best.score) best = { app, score };
      }
    }
  }
  return best?.app ?? null;
}

export function appByPackage(pkg: string): AppEntry | null {
  return APPS.find((a) => a.package === pkg) ?? null;
}

export function appByRoute(route: string): AppEntry | null {
  const root = route.split('.')[0];
  return APPS.find((a) => a.route === route || a.route.split('.')[0] === root) ?? null;
}

export function appLabel(pkg: string): string {
  return appByPackage(pkg)?.label ?? pkg;
}
