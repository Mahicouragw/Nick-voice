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
import { CachedPlanner, trajectoryFrom, type Trajectory } from '../shared/agent/trajectory.ts';
import { APPS } from '../shared/appmap.ts';
import { screenDigest } from '../shared/text.ts';
import {
  allProviders,
  availableModels,
  chatAny,
  chatWith,
  describeAny,
  detectProvider,
  modelFor,
  preferredModel,
  transcribeAny,
  useModel,
  workingModel,
  workingProviderId,
} from './llm.ts';
import { PROVIDERS, clearKey, loadKeys, mask, mergeEnv, saveKey, testKey } from './keys.ts';
import { runTool } from './tools.ts';
import { makeStore, type PublishedRow } from './store.ts';
import { sftExamples, stats, toJsonl, toPlain } from './training.ts';
import { createBridgeHub, type BridgeDevice } from './bridge.ts';
import { forUser, forUserError } from '../shared/userText.ts';
import { LIMITS } from '../shared/limits.ts';
import { QUOTA, freshLedger, quotaSentence, spend, standing, type Ledger } from '../shared/quota.ts';
import { LANG_TAG, languageRequest, replyLanguage, speechLanguage, type Lang } from '../shared/lang.ts';
import { bridgeToken } from './tokens.ts';
import type { AgentEvent, MediaFile } from '../shared/types.ts';

const PORT = Number(process.env.PORT ?? 5173);
const app = express();
const server = createServer(app);
app.set('trust proxy', true);
app.use(express.json({ limit: '12mb' }));

let store = makeStore();
/** keys from .env plus anything pasted into Settings (app wins) */
let keyBag = await loadKeys();
const providerEnv = () => mergeEnv(keyBag);
const currentProvider = () => detectProvider(providerEnv());
/** every provider with a key, in preference order — the run falls through them */
const configuredProviders = () => allProviders(providerEnv());
/**
 * A phone that connects with the owner token attaches to whoever is using the
 * app. Tracking the last active session is what makes the device URL stable:
 * it no longer contains a per-browser id, so it can be baked into the APK.
 */
let liveSession: string | null = null;

/** when this process started — a deploy that "did not work" is often an old boot */
const bootedAt = new Date().toISOString();

/**
 * Why the last model call failed, as a category rather than a sentence.
 *
 * "online" only means a key exists. A key that is rejected, out of quota, or pointed
 * at a retired model is present and useless, and that is exactly the state a person
 * cannot see — so it is recorded here and shown on the diagnostics screen.
 */
let lastModelError: 'auth' | 'quota' | 'model' | 'offline' | null = null;

/**
 * Who answered the last instruction: a recipe or the model.
 *
 * "It only matches recipes" is a claim about the inside of a process, so the process
 * says which one ran, with the words that were heard. It goes to the diagnostics
 * screen and nowhere else — a person using the phone never meets it.
 */
let lastPlan: { goal: string; answeredBy: 'recipe' | 'model' | 'fallback'; planner: string } | null = null;

/** the last time a run crashed, in the server's own words — diagnostics only */
let lastCrash: string | null = null;

/**
 * Why a provider did not answer, in the four shapes a person can act on.
 *
 * `offline` is the new one and it was the missing one: an unreachable host (an Ollama URL
 * that was never set up, a network that was down) reported `model`, so the phone told the
 * user to go and fix a model name that was never the problem — for three providers at once.
 */
function classifyModelError(message: string): 'auth' | 'quota' | 'model' | 'offline' {
  const m = message.toLowerCase();
  if (/(enotfound|econnrefused|econnreset|eai_again|fetch failed|getaddrinfo|socket|unreachable|network)/.test(m)) {
    return 'offline';
  }
  if (m.includes('401') || m.includes('403') || m.includes('unauthorized') || m.includes('invalid api key') || m.includes('api key not valid')) return 'auth';
  if (m.includes('429') || m.includes('quota') || m.includes('rate limit')) return 'quota';
  if (/(timed out|timeout|503|502|504)/.test(m)) return 'offline';
  return 'model';
}

const bridge = await bridgeToken();
// an empty token means the bridge is open, which is the default on purpose
const hub = createBridgeHub(bridge.token || undefined, { activeSession: () => liveSession });

/** When the phone arrives, it becomes the device — no button to remember. */
hub.onAttach((sessionId, device) => {
  const s = sessions.get(sessionId) ?? (liveSession ? sessions.get(liveSession) : undefined);
  if (s) {
    s.device = device;
    s.phone = device.label;
    return;
  }
  // no browser yet: the phone's own session is real, so its voice commands have
  // somewhere to run instead of being answered by a simulator
  const created = newSession(sessionId);
  created.device = device;
  created.phone = device.label;
  liveSession = created.id;
});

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
  /** everything said in this session, so follow-ups have context */
  turns: { role: 'user' | 'agent'; text: string; at: number }[];
  /** set when a real phone is driving this session */
  phone?: string;
  /** model-driven runs today — the shared key has a finite free quota */
  modelRuns: number;
  day: string;
}

/**
 * A safety valve, not a session limit.
 *
 * This used to be 200, and when it ran out the assistant silently lost its brain: every
 * sentence that was not a recipe got "I didn't catch that", for the rest of the day, with
 * nothing anywhere saying why. A day of testing reached it. It is now a number only a
 * runaway loop can reach, it is adjustable, and when it *is* reached the reason lives in
 * /api/health and on the diagnostics screen instead of hiding in the silence.
 */
// Older deployments still had the retired 200 in Render's environment. A low value
// made the assistant lose its brain before lunch, so 5000 is the floor and the env var
// can only raise it: NICK_DAILY_MODEL_RUNS=10000 in Render → Environment.
const DAILY_MODEL_RUNS = Math.max(5000, Math.floor(Number(process.env.NICK_DAILY_MODEL_RUNS ?? 5000) || 5000));

function today(): string {
  return new Date().toISOString().slice(0, 10);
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

function newSession(sid: string): Session {
  const sim = new SimDevice(initialState());
  const s: Session = {
    id: sid,
    device: sim,
    sim,
    memory: [],
    running: false,
    confirms: new Map(),
    published: [],
    memories: [],
    settings: { ...DEFAULT_SETTINGS },
    turns: [],
    modelRuns: 0,
    day: today(),
  };
  sessions.set(sid, s);
  return s;
}

function sessionFor(req: express.Request, res: express.Response): Session {
  let sid = cookieOf(req.headers.cookie, 'nick_sid');
  if (!sid || !sessions.has(sid)) {
    sid = sid && sessions.has(sid) ? sid : randomUUID().slice(0, 12);
    newSession(sid);
    res.setHeader('set-cookie', `nick_sid=${sid}; Path=/; Max-Age=31536000; SameSite=Lax`);
  }
  const s = sessions.get(sid)!;
  liveSession = s.id;
  return s;
}

/**
 * The phone names its own session.
 *
 * A phone that talks to us is not a browser with a cookie — it is the device
 * attached to a session at the other end of a WebSocket. Without this, every
 * voice command from the app made a *new* session with the simulator in it, and
 * the agent would cheerfully act on a fake phone. The bridge sends its session id
 * in the welcome frame, and the app echoes it back in this header.
 */
function sessionFromHeader(req: express.Request): Session | null {
  const id = String(req.headers['x-nick-session'] ?? '').trim();
  if (!id || id.length > 64) return null;

  const existing = sessions.get(id);
  if (existing) {
    liveSession = existing.id;
    return existing;
  }
  const device = hub.deviceFor(id);
  if (!device) return null; // unknown id and no phone on it: fall through to a cookie session
  const s = newSession(id);
  s.device = device;
  s.phone = device.label;
  liveSession = s.id;
  return s;
}

const mediaOf = (s: Session): MediaFile[] => {
  const d = s.device as any;
  if (d.simState) return d.simState.files;
  if (d.files) return d.files;
  return s.sim.simState.files;
};

const isBridge = (s: Session) => !(s.device as any).simState;

function bootstrap(s: Session) {
  const provider = currentProvider();
  return {
    session: s.id,
    planner: provider ? `recipes + ${provider.label} (${modelFor(provider)})` : 'recipes only (offline, no key)',
    keys: PROVIDERS.map((p) => {
      const env = providerEnv();
      const raw = keyBag[p.id] ?? (p.id === 'ollama' ? env.OLLAMA_BASE_URL : env[p.envVar]);
      return {
        id: p.id,
        label: p.label,
        envVar: p.envVar,
        signup: p.signup,
        free: p.free,
        vision: p.vision,
        prefixHint: p.prefixHint,
        set: !!raw,
        masked: mask(raw),
        fromEnv: !keyBag[p.id] && !!raw,
      };
    }),
    providers: configuredProviders().map((p) => ({ id: p.id, label: p.label, model: modelFor(p), vision: p.vision })),
    answeredBy: workingProviderId(),
    provider: provider
      ? {
          id: provider.id,
          label: provider.label,
          // `configured` is what the env var says; `model` is what will be called.
          // Google retires model names for new keys, and the app fixes that itself.
          model: modelFor(provider),
          configured: provider.model,
          signup: provider.signup,
          free: provider.free,
          vision: provider.vision,
        }
      : null,
    store: store.kind,
    device: isBridge(s) ? { mode: 'bridge', label: (s.device as BridgeDevice).label } : { mode: 'sim', label: 'Android simulator' },
    // always a stable URL now: the phone authenticates with the token, so the
    // string no longer contains a per-browser session id
    bridgePath: bridge.token ? `/bridge?token=${ownerOpen ? bridge.token : '<bridge-token>'}` : '/bridge',
    bridge: {
      connected: hub.count(),
      label: hub.label(),
      requiresToken: !!bridge.token,
      tokenSource: bridge.source,
      token: ownerOpen ? bridge.token || null : null,
    },
    quota: { modelRuns: s.modelRuns, cap: DAILY_MODEL_RUNS },
    owner: { locked: !ownerOpen },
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
    conversation: s.turns.map((t) => ({ role: t.role, text: t.text, at: t.at })),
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

/**
 * Health is also the answer to "I pasted the key and it still says no key".
 *
 * It says whether a model is configured, which providers the server can see, and
 * which commit it was built from — three facts that decide that question. No key
 * values, ever: only which slots are filled.
 */
/**
 * Which key actually answers.
 *
 * `model: online` only says a key exists. This says each one works, in milliseconds,
 * on which model, or exactly why not — because "I pasted four keys and it still says
 * no" has a different answer for every one of them: a key that was truncated when it
 * was pasted, a key for a different service, an exhausted free quota, a model that
 * this key does not offer.
 *
 * Four tiny calls, cached, and at most one run in flight: nothing here can be used to
 * spend somebody's quota by asking repeatedly.
 */
let checkCache: { at: number; body: unknown } | null = null;
let checkBusy = false;

app.get('/api/model/check', async (_req, res) => {
  const now = Date.now();
  if (checkCache && now - checkCache.at < 300_000) return res.json(checkCache.body);
  if (checkBusy) return res.json({ busy: true, note: 'already checking — ask again in a few seconds' });

  const providers = configuredProviders();
  if (!providers.length) return res.json({ configured: false, results: [], note: 'no key reached this server' });

  checkBusy = true;
  try {
    const results = await Promise.all(
      providers.map(async (cfg) => {
        const started = Date.now();
        /**
         * Find a model this key can use *before* testing the key.
         *
         * A brand-new key with an old model name answers 404, and 404 is indistinguishable
         * from a retired key — which is why every provider said "retired" at once. Listing
         * what the key offers and choosing from that is the difference between "your key is
         * dead" and "your key is fine, the name was old".
         */
        try {
          const offered = await availableModels(cfg);
          const current = workingModel.get(cfg.id) ?? modelFor(cfg);
          const usable = offered.some((m) => m === current || `models/${m}` === current);
          if (offered.length && !usable) {
            const better = preferredModel(offered, cfg.model, cfg.id);
            if (better) useModel(cfg, better);
          }
        } catch {
          // listing is a convenience, never a requirement
        }
        try {
          const text = await chatWith(cfg, [{ role: 'user', content: 'Reply with the single word: ok' }], {
            maxTokens: 5,
            temperature: 0,
            timeoutMs: 15_000,
          });
          return { id: cfg.id, label: cfg.label, status: 'ok' as const, ms: Date.now() - started, model: workingModel.get(cfg.id) ?? modelFor(cfg), said: text.slice(0, 20) };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return { id: cfg.id, label: cfg.label, status: classifyModelError(message), ms: Date.now() - started, note: forUserError(message) };
        }
      }),
    );
    const body = { configured: true, at: new Date().toISOString(), working: results.filter((r) => r.status === 'ok').map((r) => r.id), results };
    checkCache = { at: now, body };
    res.json(body);
  } finally {
    checkBusy = false;
  }
});

/**
 * What the phone should know about the brain, in one object.
 *
 * "It only does the recipes" has exactly three causes — no key, a key the provider refuses,
 * or a budget that ran out — and until this existed, all three looked identical from the
 * phone: a polite apology. Now one line names the cause.
 */
function aiStatus() {
  const provider = currentProvider();
  return {
    configured: !!provider,
    provider: provider?.id ?? null,
    model: provider ? modelFor(provider) : null,
    lastError: lastModelError,
    budget: { used: (liveSession ? sessions.get(liveSession)?.modelRuns : 0) ?? 0, cap: DAILY_MODEL_RUNS },
    hint: !provider
      ? 'no AI key on the server: set GEMINI_API_KEY (free, aistudio.google.com) in Render then Environment'
      : lastModelError === 'auth'
        ? 'the provider refused the key - replace it in Render then Environment'
        : lastModelError === 'quota'
          ? 'the key is out of quota for now'
          : lastModelError === 'model'
            ? 'that model name is not available to this key; the server is choosing another'
            : null,
  };
}

/**
 * Choose a model each key can actually use, now.
 *
 * The phone's "Find a working model" button calls this, so a person never has to know a
 * model name, edit an environment variable, or read a 404. It only ever *names* models; no
 * key material leaves the server.
 */
/**
 * Pick a model for every configured key at boot.
 *
 * A 404 costs a request, a wrong conclusion and a scared user: the phone shows "retired"
 * for a key that is perfectly good. Asking each provider what it offers, once, before
 * anything is tried, means the first real command already uses a name that exists.
 */
async function refreshModels(): Promise<void> {
  const providers = configuredProviders();
  await Promise.all(
    providers.map(async (cfg) => {
      try {
        const offered = await availableModels(cfg);
        if (!offered.length) return;
        const current = workingModel.get(cfg.id) ?? modelFor(cfg);
        if (offered.some((m) => m === current || `models/${m}` === current)) return;
        const better = preferredModel(offered, cfg.model, cfg.id);
        if (better) {
          useModel(cfg, better);
          console.log(`  model: ${cfg.id} → ${better} (of ${offered.length} offered)`);
        }
      } catch {
        // a provider that will not list is not an error here
      }
    }),
  ).catch(() => {});
}
setTimeout(() => void refreshModels(), 1_500);

app.all('/api/model/refresh', async (_req, res) => {
  const providers = configuredProviders();
  if (!providers.length) {
    return res.json({ ok: false, note: 'no key reached this server', results: [] });
  }
  const results = await Promise.all(
    providers.map(async (cfg) => {
      try {
        const offered = await availableModels(cfg);
        if (!offered.length) return { id: cfg.id, ok: false, note: 'this key listed no models' };
        const better = preferredModel(offered, cfg.model, cfg.id);
        if (!better) return { id: cfg.id, ok: false, note: `no usable model among ${offered.length} offered` };
        useModel(cfg, better);
        return { id: cfg.id, ok: true, model: better, offered: offered.length };
      } catch (err) {
        return { id: cfg.id, ok: false, note: err instanceof Error ? err.message : String(err) };
      }
    }),
  );
  checkCache = null; // the next check must see the new choice
  res.json({ ok: results.some((r) => r.ok), results });
});

app.get('/api/health', (_req, res) =>
  res.json({
    ok: true,
    uptime: Math.round(process.uptime()),
    model: currentProvider() ? 'online' : 'basic',
    ai: aiStatus(),
    modelError: lastModelError,
    lastPlan,
    lastCrash,
    providers: allProviders(providerEnv()).map((p) => p.id),
    commit: (process.env.RENDER_GIT_COMMIT || process.env.GIT_COMMIT || process.env.SOURCE_VERSION || '').slice(0, 7) || null,
    startedAt: bootedAt,
  }),
);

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

/**
 * One free tier, many phones.
 *
 * Every run costs the operator a request on a key they are paying for. A shared
 * link is a shared link: without a ceiling, one person scripting the endpoint can
 * exhaust the day for everyone. This is a per-address ceiling, small and in memory
 * — it resets when the process does, which is fine for the thing it protects.
 */
const hits = new Map<string, { n: number; until: number }>();

function limited(req: express.Request, limit: number, windowMs: number): boolean {
  const ip = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.ip || 'unknown';
  const now = Date.now();
  const entry = hits.get(ip);
  if (!entry || entry.until < now) {
    hits.set(ip, { n: 1, until: now + windowMs });
    // keep the map from growing without bound on a busy day
    if (hits.size > 5_000) for (const [k, v] of hits) if (v.until < now) hits.delete(k);
    return false;
  }
  entry.n += 1;
  return entry.n > limit;
}

/** How many runs may be in flight at once, across everybody. */
let runningNow = 0;
const MAX_PARALLEL_RUNS = LIMITS.parallelRuns;

/* --------------------------------------------------------------------- run */

/**
 * The free allowance, per address.
 *
 * Five hours a week, five minutes per session, resetting a week after the week began — the
 * shape asked for. It is deliberately generous: a person can talk for an hour a day and never
 * meet it. What it prevents is one address running a phone farm all night, which is the only
 * thing an unlimited free assistant actually costs.
 *
 * In memory on purpose: a restart gives everyone their time back, which is the same choice the
 * run limiter makes and the safer one for a free service.
 */
const ledgers = new Map<string, Ledger>();

/**
 * The language each conversation is being held in.
 *
 * Kept on the server because the *answer* is written here: the phone's system language used
 * to decide how a sentence was pronounced, which is how a Telugu question came back in
 * English. A conversation keeps its language until the person changes it — by asking for one
 * ("speak in English", "తెలుగులో మాట్లాడు") or by plainly speaking another one.
 */
const conversationLang = new Map<string, Lang>();

function languageOf(sessionId: string, goal: string): Lang {
  const asked = languageRequest(goal);
  if (asked) {
    conversationLang.set(sessionId, asked);
    return asked;
  }
  const remembered = conversationLang.get(sessionId) ?? null;
  const heard = replyLanguage(goal, remembered);
  if (heard !== 'en') conversationLang.set(sessionId, heard);
  return heard;
}

function ledgerFor(req: express.Request): Ledger {
  const who = clientOf(req);
  const existing = ledgers.get(who) ?? freshLedger(Date.now());
  const rolled = standing(existing, Date.now());
  const current = rolled.canStart ? existing : existing;
  ledgers.set(who, current);
  return current;
}

function clientOf(req: express.Request): string {
  const fwd = String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim();
  return fwd || req.ip || 'unknown';
}

/** What is left, in the words the phone can read out. */
app.get('/api/usage', (req, res) => {
  const st = standing(ledgerFor(req), Date.now());
  res.json({
    ok: true,
    remainingSeconds: st.remainingSeconds,
    sessionSeconds: st.sessionSeconds,
    resetInMs: st.resetInMs,
    canStart: st.canStart,
    sentence: quotaSentence(st),
    weeklySeconds: QUOTA.weeklySeconds,
  });
});

app.post('/api/run', async (req, res) => {
  const s = sessionFromHeader(req) ?? sessionFor(req, res);
  const goal = String((req.body as { goal?: string })?.goal ?? '').trim();
  if (!goal) {
    res.status(400).json({ error: 'goal is required' });
    return;
  }
  if (s.running) {
    res.status(429).json({ error: 'a run is already in progress — stop it first' });
    return;
  }
  if (runningNow >= MAX_PARALLEL_RUNS) {
    res.status(429).json({ error: 'Nick is busy on this server right now — try again in a moment' });
    return;
  }
  if (limited(req, LIMITS.runsPerWindow, LIMITS.windowMs)) {
    res.status(429).json({ error: 'too many requests from this address — wait a minute and try again' });
    return;
  }
  const ledger = ledgerFor(req);
  const standingNow = standing(ledger, Date.now());
  if (!standingNow.canStart) {
    // the sentence is the same one Settings shows: what is left, and when it comes back
    res.status(402).json({ error: quotaSentence(standingNow), usage: standingNow });
    return;
  }
  runningNow += 1;
  const sessionStarted = Date.now();

  res.status(200);
  res.setHeader('content-type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('cache-control', 'no-cache, no-transform');
  res.setHeader('x-accel-buffering', 'no');
  res.flushHeaders?.();

  /**
   * Everything written here goes to a screen and often to a speaker. The technical
   * truth (which provider failed, what the key said) is logged on the server and
   * never sent: a person asked for a song, not for a diagnosis of the deployment.
   */
  /** the language this conversation is in, from the sentence that started it */
  const heardLang = languageOf(s.id, goal);

  const clean = (e: AgentEvent | { type: string; [k: string]: unknown }) => {
    const type = String((e as { type?: unknown }).type ?? '');
    const text = (e as { text?: unknown }).text;
    if (typeof text !== 'string') return e;
    /**
     * Every sentence that will be spoken carries the language it must be spoken in.
     *
     * The phone no longer guesses: the tag travels with the text, so the speech engine is
     * chosen by the letters of the answer and the person's own language, never by the
     * language of the tablet's menus.
     */
    if ((type === 'assistant' || type === 'say') && text.trim()) {
      return { ...e, lang: LANG_TAG[speechLanguage(forUser(text, ''))] };
    }
    if (type === 'error') return { ...e, text: forUserError(text) };
    if (type === 'assistant' || type === 'say') return { ...e, text: forUser(text, 'One moment — I could not finish that.') };
    if (type === 'thought') return { ...e, text: forUser(text, '') };
    return e;
  };

  const write = (e: AgentEvent | { type: string; [k: string]: unknown }) => {
    if (res.writableEnded) return;
    const safe = clean(e);
    if (typeof (safe as { text?: unknown }).text === 'string' && (safe as { text: string }).text === '') return;
    res.write(`${JSON.stringify(safe)}\n`);
  };

  // one phone, and the person is talking to it: if this session has no phone but
  // exactly one is attached anywhere, that phone is the one being talked to
  if (!isBridge(s)) {
    const attached = hub.deviceFor(s.id) ?? (hub.count() === 1 ? hub.first() : null);
    if (attached) {
      s.device = attached;
      s.phone = attached.label;
    }
  }

  s.running = true;
  s.abort = new AbortController();
  const startedAt = new Date();
  const configured = currentProvider();
  // the owner pays for everyone, so a shared key gets a daily budget; past it we
  // quietly fall back to recipes rather than sending someone an error mid-task
  if (s.day !== today()) {
    s.day = today();
    s.modelRuns = 0;
  }
  const budgetLeft = s.modelRuns < DAILY_MODEL_RUNS;
  const providers = configured && budgetLeft ? configuredProviders() : [];
  const provider = providers[0];
  if (configured && !provider) {
    write({
      type: 'thought',
      at: Date.now(),
      text: `the AI has used its ${DAILY_MODEL_RUNS} runs for today — recipes still work, and it resets at midnight`,
    });
  }
  if (!configured) {
    // The reason a sentence was not understood is often nothing to do with the sentence:
    // there is no brain on the server. Say it in the log (not out loud) so the operator can
    // see it, and put it on the diagnostics screen through /api/health.
    write({ type: 'thought', at: Date.now(), text: aiStatus().hint ?? 'no AI provider configured' });
  }
  const model = providers.length
    ? new LlmPlanner(
        (messages, opts) =>
          chatAny(providers, messages, opts)
            .then((r) => {
              lastModelError = null;
              return r.text;
            })
            .catch((err: unknown) => {
              lastModelError = classifyModelError(err instanceof Error ? err.message : String(err));
              throw err;
            }),
        // the label advances when a fallback answers, so the trace shows who did
        providers.map((p) => p.id).join(' → '),
      )
    : undefined;
  const inner = new HybridPlanner(new OfflinePlanner(), model);

  /**
   * Replay before you reason. A goal we have already achieved from this exact
   * route, whose first target is still on screen, costs nothing — no model call,
   * no quota, and it works offline. If any replayed step fails, the path is
   * retired so next time we plan properly.
   */
  const known = await store.recipes().catch(() => [] as Trajectory[]);
  const cached = new CachedPlanner(inner, {
    all: () => known,
    get: (id) => known.find((t) => t.id === id),
  });
  const planner = cached;
  const startScreen = s.device.observe();

  write({
    type: 'meta',
    at: Date.now(),
    data: {
      planner: planner.name,
      model: provider?.model ?? null,
      mode: s.settings.mode,
      speed: s.settings.speed,
      lang: LANG_TAG[heardLang],
    },
  });
  write({ type: 'screen', at: Date.now(), screen: s.device.observe() });

  if (provider) s.modelRuns++;
  s.turns.push({ role: 'user', text: goal, at: Date.now() });
  s.turns = s.turns.slice(-40);

  const runner = new AgentRunner({
    device: s.device,
    planner,
    memory: s.memory,
    lang: heardLang,
    conversation: s.turns.map((t) => ({ role: t.role, text: t.text })).slice(-12),
    media: () => mediaOf(s),
    mode: s.settings.mode,
    speed: s.settings.speed,
    instructions: s.settings.instructions,
    safety: {
      ...DEFAULT_SAFETY,
      confirmCommits: s.settings.confirmCommits,
      // a session is five minutes, as the free allowance says: the time guard is the
      // allowance's own number rather than a separate mystery rule
      sessionLimitSec: Math.max(60, standingNow.sessionSeconds),
    },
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
    lastPlan = { goal: goal.slice(0, 120), answeredBy: inner.lastSource, planner: planner.name };
    const lastSaid = result.said.filter(Boolean).join(' ');
    if (lastSaid) {
      s.turns.push({ role: 'agent', text: `(${goal}) ${lastSaid}`.slice(0, 500), at: Date.now() });
    }
  } catch (err) {
    // the crash itself is for the log; the person gets a sentence
    console.error('  run crashed:', err);
    lastCrash = `${new Date().toISOString()} · ${(err instanceof Error ? err.message : String(err)).slice(0, 180)}`;
    write({ type: 'error', at: Date.now(), text: 'Something went wrong in the middle of that. Ask again and I will retry.' });
    result = { ok: false, said: [], steps: 0, stopped: 'crash', audit: [] };
  } finally {
    runningNow = Math.max(0, runningNow - 1);
    s.running = false;
    s.abort = undefined;
    /**
     * What the session actually used comes off the week — the returned time, not the wall
     * clock, and never more than one session's worth even if the phone stayed connected.
     */
    const spoken = (Date.now() - sessionStarted) / 1000;
    ledgers.set(clientOf(req), spend(ledger, spoken, Date.now()));
    const after = standing(ledgers.get(clientOf(req))!, Date.now());
    write({ type: 'usage', at: Date.now(), data: after, text: quotaSentence(after) });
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

  // ---- trajectories: credit what was replayed, learn what was new ----------
  const replayed = cached.replayed;
  if (replayed) {
    await store.bumpRecipe(replayed.id, result.ok).catch(() => {});
  } else if (provider && result.ok && result.applied?.length && s.settings.mode === 'do') {
    // only worth caching what cost us a model call; a recipe is already free
    const learned = trajectoryFrom(goal, startScreen, result.applied);
    if (learned) await store.saveRecipe(learned).catch(() => {});
  }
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
  const s = sessionFromHeader(req) ?? sessionFor(req, res);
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
  const s = sessionFromHeader(req) ?? sessionFor(req, res);
  s.abort?.abort();
  for (const [, resolve] of s.confirms) resolve(false);
  s.confirms.clear();
  res.json({ ok: true, running: s.running });
});

/* ------------------------------------------------------------------- vision */

/* -------------------------------------------------------------- bridge token */

/**
 * The one value a user has to paste, and only into a build form. Owner-gated,
 * because whoever has it can pair a device to this server.
 */
app.get('/api/bridge/token', (req, res) => {
  if (!requireOwner(req, res)) return;
  res.json({
    token: bridge.token,
    open: !bridge.token,
    source: bridge.source,
    serverUrl: `${req.protocol}://${req.get('host')}`,
    path: bridge.token ? `/bridge?token=${bridge.token}` : '/bridge',
    workflow: 'https://github.com/Mahicouragw/Nick-voice/actions/workflows/android-apk.yml',
  });
});

/**
 * The bridge over plain HTTP.
 *
 * Same JSON as the socket, in a POST body: the phone says what it has to say and
 * waits up to a second for what the server has to say. This exists because a
 * socket that never opens looks identical to a server that is not there, and one
 * of those two is a lie. The app prefers the socket and falls back here, so
 * "connecting forever" stops being a possible state.
 */
app.post('/api/bridge/http', async (req, res) => {
  const body = (req.body ?? {}) as { session?: string; in?: unknown; wait?: number; token?: string };
  const presented = String(body.token ?? req.get('x-nick-token') ?? '');
  if (bridge.token && presented !== bridge.token) {
    res.status(401).json({ ok: false, error: 'the bridge is locked — this build needs its token' });
    return;
  }
  const sessionId = String(body.session ?? '') || liveSession || 'bridge';
  const incoming = Array.isArray(body.in) ? body.in : [];
  if (incoming.length) hub.http.push(sessionId, incoming);
  // a phone with something to send must not wait for the server's turn
  const wait = incoming.length ? 0 : Math.min(Math.max(Number(body.wait) || 15_000, 0), 25_000);
  const out = await hub.http.pull(sessionId, wait);
  res.json({ ok: true, session: sessionId, device: hub.deviceFor(sessionId)?.label ?? null, out });
});

/* ------------------------------------------------------------------- owner */

/**
 * One server, many people.
 *
 * The owner configures one key (GEMINI_API_KEY in the environment, or pasted
 * once here) and *every* session uses it — no user ever handles a key. That is
 * the only model that makes sense for "my key, everyone uses it". What it needs
 * is a lock: NICK_OWNER_TOKEN, after which changing keys or pointing the
 * database somewhere else requires the token. Reading status stays open, because
 * the UI has to be able to say what is configured.
 */
const OWNER_TOKEN = process.env.NICK_OWNER_TOKEN ?? '';
const ownerOpen = !OWNER_TOKEN;

function isOwner(req: express.Request): boolean {
  if (ownerOpen) return true;
  const header = String(req.headers['x-nick-owner'] ?? '');
  const query = String((req.query as Record<string, unknown>)?.owner ?? '');
  return header === OWNER_TOKEN || query === OWNER_TOKEN;
}

function requireOwner(req: express.Request, res: express.Response): boolean {
  if (isOwner(req)) return true;
  res.status(401).json({ error: 'owner only', hint: 'This server has NICK_OWNER_TOKEN set. Enter it in Settings → Setup.' });
  return false;
}

/* -------------------------------------------------------------- trajectories */

/**
 * The learned paths, and the honest answer to "can we train our own model".
 * `stats` exists so the app can say "not yet, keep using it" instead of
 * pretending 12 examples are a dataset.
 */
app.get('/api/trajectories', async (_req, res) => {
  const rows = await store.recipes().catch(() => []);
  res.json({ count: rows.length, rows, stats: stats(rows) });
});

app.get('/api/training/export', async (req, res) => {
  const rows = await store.recipes().catch(() => []);
  const format = String(req.query.format ?? 'jsonl');
  const examples = sftExamples(rows);
  if (!examples.length) {
    return res.status(409).json({ error: 'nothing learned yet — a trajectory is saved after a model-driven run succeeds' });
  }
  const body = format === 'plain' ? toPlain(examples) : toJsonl(examples);
  res.setHeader('content-type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('content-disposition', `attachment; filename="nick-sft-${format}.jsonl"`);
  res.send(body);
});

/* ----------------------------------------------------------------- storage */

app.get('/api/storage', (_req, res) => {
  const env = providerEnv();
  const url = env.SUPABASE_URL ? String(env.SUPABASE_URL) : null;
  res.json({
    kind: store.kind,
    url: url ?? null,
    keySet: !!(env.SUPABASE_SERVICE_KEY || env.SUPABASE_ANON_KEY),
    keyMasked: mask(env.SUPABASE_SERVICE_KEY || env.SUPABASE_ANON_KEY),
    tables: ['nick_sessions', 'nick_runs', 'nick_actions', 'nick_memories', 'nick_publishes', 'nick_recipes', 'nick_settings', 'nick_today'],
  });
});

/**
 * Point the store at a Supabase project without editing files. The key is
 * checked with one round-trip before it is stored, and the store is rebuilt so
 * the change takes effect on the next command.
 */
app.post('/api/storage', async (req, res) => {
  if (!requireOwner(req, res)) return;
  const { url, key } = (req.body ?? {}) as { url?: string; key?: string };
  const cleanUrl = String(url ?? '').trim().replace(/\/+$/, '');
  const cleanKey = String(key ?? '').trim();
  if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(cleanUrl)) {
    return res.status(400).json({ error: 'that does not look like a Supabase project URL (https://<ref>.supabase.co)' });
  }
  if (!cleanKey) return res.status(400).json({ error: 'key is empty' });
  try {
    const probe = await fetch(`${cleanUrl}/rest/v1/nick_sessions?select=id&limit=1`, {
      headers: { apikey: cleanKey, authorization: `Bearer ${cleanKey}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!probe.ok) {
      return res.status(400).json({ error: `Supabase answered ${probe.status}. Check the key, and that nick_* tables exist (run supabase/migrations).` });
    }
  } catch (err) {
    return res.status(400).json({ error: `could not reach that project: ${(err as Error).message}` });
  }
  await saveKey('supabase_url', cleanUrl);
  await saveKey('supabase_key', cleanKey);
  keyBag = await loadKeys();
  store = makeStore();
  res.json({ ok: true, kind: store.kind });
});

/* -------------------------------------------------------------- model keys */

app.get('/api/keys', (req, res) => {
  // which providers exist and which are set is a map of what to attack
  if (!requireOwner(req, res)) return;
  const provider = currentProvider();
  res.json({
    active: provider ? { id: provider.id, label: provider.label, model: provider.model, vision: provider.vision } : null,
    providers: PROVIDERS.map((p) => {
      const env = providerEnv();
      const raw = keyBag[p.id] ?? (p.id === 'ollama' ? env.OLLAMA_BASE_URL : env[p.envVar]);
      return { ...p, set: !!raw, masked: mask(raw), fromEnv: !keyBag[p.id] && !!raw };
    }),
  });
});

/**
 * Save a key. Tested first — a stored-but-invalid key would silently replace the
 * recipes that currently work.
 */
/**
 * Which model will actually be called, and what this key can call instead.
 *
 * Google retires model names for new keys ("not available to new users"), and
 * the env var then points at a name the account cannot reach. Rather than send
 * someone into Render to edit an environment variable, the app can ask the key
 * what it offers and pin one of those.
 */
app.get('/api/model', async (_req, res) => {
  const provider = currentProvider();
  if (!provider) {
    res.json({ configured: null, using: null, available: [], note: 'no model key configured — recipes only' });
    return;
  }
  const available = await availableModels(provider);
  res.json({
    id: provider.id,
    label: provider.label,
    configured: provider.model,
    using: modelFor(provider),
    available,
  });
});

app.post('/api/model', (req, res) => {
  if (!requireOwner(req, res)) return;
  const provider = currentProvider();
  if (!provider) {
    res.status(400).json({ error: 'no model is connected on this server' });
    return;
  }
  const model = String((req.body as { model?: string })?.model ?? '').trim();
  if (!model) {
    res.status(400).json({ error: 'model required' });
    return;
  }
  const using = useModel(provider, model);
  console.log(`  model: pinned to "${using}" from the app`);
  res.json({ ok: true, using });
});

app.post('/api/keys', async (req, res) => {
  if (!requireOwner(req, res)) return;
  const { id, key } = (req.body ?? {}) as { id?: string; key?: string };
  if (!id || !PROVIDERS.some((p) => p.id === id)) return res.status(400).json({ error: 'unknown provider id' });
  const value = String(key ?? '').trim();
  if (!value) return res.status(400).json({ error: 'key is empty' });
  const test = await testKey(id, value);
  if (!test.ok) return res.status(400).json({ error: test.note, ok: false });
  await saveKey(id, value);
  keyBag = await loadKeys();
  const provider = currentProvider();
  res.json({
    ok: true,
    note: test.note,
    model: test.model ?? null,
    active: provider ? { id: provider.id, label: provider.label, model: provider.model, vision: provider.vision } : null,
  });
});

app.delete('/api/keys/:id', async (req, res) => {
  if (!requireOwner(req, res)) return;
  await clearKey(req.params.id);
  keyBag = await loadKeys();
  res.json({ ok: true });
});

/**
 * Online wake word: one short WAV clip in, one transcript out.
 *
 * The Android app records with AudioRecord (no system chime) and posts a clip only when
 * somebody speaks. This route asks a speech-to-text provider for the words. Groq's
 * whisper-large-v3-turbo is free and fast; it is required only for wake detection, never
 * for a command capture, which still uses the phone's own recogniser.
 */
app.post(
  '/api/transcribe',
  express.raw({ type: ['audio/wav', 'audio/x-wav', 'application/octet-stream'], limit: '2mb' }),
  async (req, res) => {
    const audio = req.body as Buffer;
    if (!audio || !audio.length) return res.status(400).json({ error: 'audio required' });
    const providers = configuredProviders();
    // The name the phone is listening for. It biases the transcription toward that
    // spelling, so a short word said quietly on an Indian phone is not written as
    // some other English word that merely sounds like it.
    const wake = String((req.query as any)?.wake ?? '').trim().slice(0, 40);
    // The language the person is speaking (te-IN, hi-IN, ...). Without it Whisper
    // guessed from the accent and wrote Telugu as English or Hindi.
    const lang = String((req.query as any)?.lang ?? '').trim().slice(0, 16);
    try {
      const { text, provider } = await transcribeAny(providers, new Uint8Array(audio), 'audio/wav', wake, lang);
      res.json({ text, provider: provider.id });
    } catch (err) {
      res.status(503).json({ error: (err as Error).message });
    }
  },
);

app.post('/api/vision', async (req, res) => {
  const { image, prompt } = req.body as { image?: string; prompt?: string };
  if (!image) return res.status(400).json({ error: 'image (data URL) required' });

  const providers = configuredProviders();
  if (!providers.length) {
    return res.status(400).json({
      error:
        'I cannot see pictures right now — tell me in words what is on the screen instead.',
    });
  }

  try {
    const { text, provider } = await describeAny(
      providers,
      image,
      prompt ||
        "You are Nick, watching through the user's phone camera. Describe what you see in under 60 words, then note anything worth telling them.",
    );
    res.json({ text, model: modelFor(provider), provider: provider.label });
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
  const live = currentProvider();
  const p = live ? `${live.label} · ${live.model}` : 'none (recipes only — paste a free key in Settings)';
  console.log(`Nick listening on http://0.0.0.0:${PORT}`);
  console.log(`  model: ${p}`);
  console.log(`  store: ${store.kind}`);
  // Printed on purpose: the host's log is the one place an owner can always read
  // it, even if the web UI is stale or the server is owner-locked.
  console.log(
    bridge.token
      ? `  bridge: locked (token from ${bridge.source})`
      : '  bridge: open — no token needed, the device URL is just wss://<this-host>/bridge',
  );
});
