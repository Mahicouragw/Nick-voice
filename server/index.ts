/**
 * Nick — server.
 *
 * One port. In development Vite runs as middleware inside Express, so the
 * preview URL, the API and HMR all share an origin (no proxy, no CORS games).
 *
 *   POST /api/run      → NDJSON stream of agent events (the whole loop)
 *   POST /api/confirm  → human yes/no for a commit action
 *   POST /api/stop     → kill switch
 *   POST /api/vision   → "what do you see?" on a camera frame
 *   GET  /api/bootstrap
 */
import express from 'express';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { SimDevice, initialState } from '../shared/device/simulator.ts';
import { AgentRunner, type ActionSpeed, type AgentMode } from '../shared/agent/runner.ts';
import { HybridPlanner, LlmPlanner, OfflinePlanner } from '../shared/agent/planner.ts';
import { DEFAULT_SAFETY } from '../shared/agent/safety.ts';
import { RECIPES } from '../shared/agent/recipes.ts';
import { APPS } from '../shared/appmap.ts';
import { screenDigest } from '../shared/text.ts';
import { chatWith, describeImage, detectProvider } from './llm.ts';
import { runTool } from './tools.ts';
import { makeStore, type PublishedRow } from './store.ts';
import { createBridgeHub, type BridgeDevice } from './bridge.ts';
import type { AgentEvent, MediaFile } from '../shared/types.ts';

const PORT = Number(process.env.PORT ?? 5173);
const app = express();
const server = createServer(app);
app.set('trust proxy', true);
app.use(express.json({ limit: '12mb' }));

const store = makeStore();
const provider = detectProvider();
const hub = createBridgeHub(process.env.NICK_BRIDGE_TOKEN);

interface Session {
  id: string;
  device: SimDevice | BridgeDevice;
  sim: SimDevice;
  memory: string[];
  running: boolean;
  abort?: AbortController;
  confirms: Map<string, (v: boolean) => void>;
  published: PublishedRow[];
  memories: string[];
  settings: Settings;
}

interface Settings {
  /** act, or point at the control and let you do it */
  mode: AgentMode;
  /** deliberate | balanced | fast — how quickly taps land */
  speed: ActionSpeed;
  /** custom instructions, the same idea as Skydive's, injected before planning */
  instructions: string;
  /** require a human yes before a post/send/pay */
  confirmCommits: boolean;
}

const DEFAULT_SETTINGS: Settings = {
  mode: 'do',
  speed: 'balanced',
  instructions: '',
  confirmCommits: true,
};

const sessions = new Map<string, Session>();

function cookieOf(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

function sessionFor(req: express.Request, res: express.Response): Session {
  let sid = cookieOf(req.headers.cookie, 'nick_sid');
  if (!sid || !sessions.has(sid)) {
    sid = sid && sessions.has(sid) ? sid : randomUUID().slice(0, 12);
    const sim = new SimDevice(initialState());
    sessions.set(sid, {
      id: sid,
      device: sim,
      sim,
      memory: [],
      running: false,
      confirms: new Map(),
      published: [],
      memories: [],
      settings: { ...DEFAULT_SETTINGS },
    });
    res.setHeader('set-cookie', `nick_sid=${sid}; Path=/; Max-Age=31536000; SameSite=Lax`);
  }
  return sessions.get(sid)!;
}

const mediaOf = (s: Session): MediaFile[] => {
  const d = s.device as any;
  if (d.simState) return d.simState.files;
  if (d.files) return d.files;
  return s.sim.simState.files;
};

const isBridge = (s: Session) => !(s.device as any).simState;

function bootstrap(s: Session) {
  return {
    session: s.id,
    planner: provider ? `recipes + ${provider.label} (${provider.model})` : 'recipes only (offline, no key)',
    provider: provider
      ? { id: provider.id, label: provider.label, model: provider.model, signup: provider.signup, free: provider.free, vision: provider.vision }
      : null,
    store: store.kind,
    device: isBridge(s) ? { mode: 'bridge', label: (s.device as BridgeDevice).label } : { mode: 'sim', label: 'Android simulator' },
    bridgePath: `/bridge?session=${s.id}`,
    screen: s.device.observe(),
    digest: screenDigest(s.device.observe()),
    media: mediaOf(s),
    memory: s.memory.slice(-20),
    published: s.published.slice(-10),
    recipes: RECIPES.map((r) => ({ id: r.id, title: r.title })),
    apps: APPS.map((a) => ({ label: a.label, package: a.package, keys: a.keys })),
    settings: s.settings,
    safety: {
      confirmCommits: s.settings.confirmCommits,
      maxSteps: DEFAULT_SAFETY.maxSteps,
      denied: DEFAULT_SAFETY.deniedPackages.length,
      sessionLimitSec: DEFAULT_SAFETY.sessionLimitSec,
    },
    examples: [
      'post the latest photo to Instagram with the caption "hyderabad nights"',
      'upload VID_1180 to YouTube titled Weekend in Goa, unlisted',
      'play lo-fi beats on YouTube',
      'take a selfie',
      'browse news.ycombinator.com',
      'play tic tac toe',
      'open Settings',
    ],
  };
}

/* ---------------------------------------------------------------- bootstrap */

app.get('/api/bootstrap', (req, res) => {
  res.json(bootstrap(sessionFor(req, res)));
});

app.get('/api/health', (_req, res) => res.json({ ok: true, uptime: process.uptime() }));

app.get('/api/screen', (req, res) => {
  const s = sessionFor(req, res);
  res.json({ screen: s.device.observe(), digest: screenDigest(s.device.observe()) });
});

app.post('/api/reset', (req, res) => {
  const s = sessionFor(req, res);
  s.sim = new SimDevice(initialState());
  if (!isBridge(s)) s.device = s.sim;
  s.memory = [];
  s.published = [];
  res.json({ ok: true, screen: s.device.observe() });
});

/**
 * A connected phone takes over the session. `?mode=sim` puts the simulator back.
 * The agent code above this line doesn't know or care which one it is driving.
 */
app.post('/api/device', (req, res) => {
  const s = sessionFor(req, res);
  const mode = String((req.body as { mode?: string })?.mode ?? 'sim');
  if (mode === 'sim') {
    s.device = s.sim;
    return res.json({ ok: true, mode: 'sim', screen: s.device.observe() });
  }
  const bridge = hub.deviceFor(s.id);
  if (!bridge) {
    return res.status(404).json({
      error: 'no phone connected',
      hint: `start the bridge with session=${s.id}, or open /bridge in the app`,
      session: s.id,
    });
  }
  s.device = bridge;
  res.json({ ok: true, mode: 'bridge', screen: bridge.observe(), device: bridge.label });
});

/* --------------------------------------------------------------------- run */

app.post('/api/run', async (req, res) => {
  const s = sessionFor(req, res);
  const goal = String((req.body as { goal?: string })?.goal ?? '').trim();
  if (!goal) {
    res.status(400).json({ error: 'goal is required' });
    return;
  }
  if (s.running) {
    res.status(429).json({ error: 'a run is already in progress — stop it first' });
    return;
  }

  res.status(200);
  res.setHeader('content-type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('cache-control', 'no-cache, no-transform');
  res.setHeader('x-accel-buffering', 'no');
  res.flushHeaders?.();

  const write = (e: AgentEvent | { type: string; [k: string]: unknown }) => {
    if (res.writableEnded) return;
    res.write(`${JSON.stringify(e)}\n`);
  };

  s.running = true;
  s.abort = new AbortController();
  const startedAt = new Date();
  const model = provider
    ? new LlmPlanner((messages, opts) => chatWith(provider, messages, opts), provider.label)
    : undefined;
  const planner = new HybridPlanner(new OfflinePlanner(), model);

  write({
    type: 'meta',
    at: Date.now(),
    data: { planner: planner.name, model: provider?.model ?? null, mode: s.settings.mode, speed: s.settings.speed },
  });
  write({ type: 'screen', at: Date.now(), screen: s.device.observe() });

  const runner = new AgentRunner({
    device: s.device,
    planner,
    memory: s.memory,
    media: () => mediaOf(s),
    mode: s.settings.mode,
    speed: s.settings.speed,
    instructions: s.settings.instructions,
    safety: { ...DEFAULT_SAFETY, confirmCommits: s.settings.confirmCommits },
    signal: s.abort.signal,
    onEvent: (e) => write(e),
    approve: (pending) =>
      new Promise<boolean>((resolve) => {
        s.confirms.set(pending.id, resolve);
        setTimeout(() => {
          if (s.confirms.delete(pending.id)) resolve(false);
        }, 120_000);
      }),
    tools: async (name, args, screen) =>
      runTool(name, args, screen, {
        memory: s.memory,
        media: mediaOf(s),
        cachePage: (page) => {
          // only the simulator renders pages; a real phone opens the URL itself
          (s.device as SimDevice).cachePage?.(page);
        },
        publish: async (rec) => {
          const row: PublishedRow = {
            session_id: s.id,
            platform: rec.platform,
            title: rec.title,
            live: rec.live,
            detail: rec.detail,
            at: new Date().toISOString(),
          };
          s.published.push(row);
          await store.logPublish(row).catch(() => {});
        },
      }),
  });

  let result;
  try {
    result = await runner.run(goal);
  } catch (err) {
    write({ type: 'error', at: Date.now(), text: `run crashed: ${(err as Error).message}` });
    result = { ok: false, said: [], steps: 0, stopped: 'crash', audit: [] };
  } finally {
    s.running = false;
    s.abort = undefined;
  }

  await store
    .logRun({
      session_id: s.id,
      goal,
      ok: result.ok,
      steps: result.steps,
      stopped: result.stopped ?? null,
      planner: planner.name,
      started_at: startedAt.toISOString(),
      finished_at: new Date().toISOString(),
    })
    .catch(() => {});
  await store.logActions(s.id, result.audit).catch(() => {});
  for (const m of s.memory.slice(-5)) await store.remember(s.id, m).catch(() => {});

  write({
    type: 'summary',
    at: Date.now(),
    data: {
      ok: result.ok,
      steps: result.steps,
      stopped: result.stopped ?? null,
      said: result.said,
      audit: result.audit,
      media: mediaOf(s),
      published: s.published.slice(-10),
      devicePublished: (s.device as any).simState?.published?.slice(-10) ?? [],
    },
  });
  res.end();
});

app.post('/api/confirm', (req, res) => {
  const s = sessionFor(req, res);
  const { id, approve } = req.body as { id?: string; approve?: boolean };
  if (!id) return res.status(400).json({ error: 'id required' });
  const resolve = s.confirms.get(id);
  if (!resolve) return res.status(404).json({ error: 'no pending confirmation' });
  s.confirms.delete(id);
  resolve(!!approve);
  res.json({ ok: true });
});

app.post('/api/settings', (req, res) => {
  const s = sessionFor(req, res);
  const body = (req.body ?? {}) as Partial<Settings>;
  if (body.mode === 'do' || body.mode === 'guide') s.settings.mode = body.mode;
  if (body.speed === 'deliberate' || body.speed === 'balanced' || body.speed === 'fast') s.settings.speed = body.speed;
  if (typeof body.instructions === 'string') s.settings.instructions = body.instructions.slice(0, 2000);
  if (typeof body.confirmCommits === 'boolean') s.settings.confirmCommits = body.confirmCommits;
  res.json({ ok: true, settings: s.settings });
});

app.post('/api/stop', (req, res) => {
  const s = sessionFor(req, res);
  s.abort?.abort();
  for (const [, resolve] of s.confirms) resolve(false);
  s.confirms.clear();
  res.json({ ok: true, running: s.running });
});

/* ------------------------------------------------------------------- vision */

app.post('/api/vision', async (req, res) => {
  const { image, prompt } = req.body as { image?: string; prompt?: string };
  if (!image) return res.status(400).json({ error: 'image (data URL) required' });
  if (!provider) {
    return res.status(400).json({
      error:
        'No model key configured. Add a free GEMINI_API_KEY (aistudio.google.com/apikey) to .env and restart — looking at camera frames needs a vision model.',
    });
  }
  if (!provider.vision) {
    return res.status(400).json({ error: `${provider.label} has no vision on ${provider.model}. Add a Gemini key for this.` });
  }
  try {
    const text = await describeImage(
      provider,
      image,
      prompt || 'You are Nick, watching through the user\'s phone camera. Describe what you see in under 60 words, then note anything worth telling them.',
    );
    res.json({ text, model: provider.model });
  } catch (err) {
    res.status(502).json({ error: (err as Error).message });
  }
});

/* -------------------------------------------------------------------- front */

const isProd = process.env.NODE_ENV === 'production';
if (isProd) {
  app.use(express.static('dist'));
  app.get('*', (_req, res) => res.sendFile('index.html', { root: 'dist' }));
} else {
  const { createServer: createVite } = await import('vite');
  const vite = await createVite({
    server: { middlewareMode: true, hmr: { server }, allowedHosts: true },
    appType: 'spa',
  });
  app.use(vite.middlewares);
}

hub.attach(server);

server.listen(PORT, '0.0.0.0', () => {
  const p = provider ? `${provider.label} · ${provider.model}` : 'none (recipes only — paste a free key in Settings)';
  console.log(`Nick listening on http://0.0.0.0:${PORT}`);
  console.log(`  model: ${p}`);
  console.log(`  store: ${store.kind}`);
});
