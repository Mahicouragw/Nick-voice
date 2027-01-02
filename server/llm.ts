/**
 * Model access — deliberately provider-agnostic.
 *
 * Every provider here has a free tier. Nick works with no key at all (recipes),
 * and gets smarter the moment you paste one in Settings:
 *
 *   GEMINI_API_KEY      Google AI Studio, free tier, vision. Best default.
 *   GROQ_API_KEY        Groq free tier, very fast Llama/Qwen.
 *   OPENROUTER_API_KEY  free ":free" models, one key for many models.
 *   OLLAMA_BASE_URL     fully local, no key, no network.
 *   OPENAI_BASE_URL+OPENAI_API_KEY  anything else that speaks /chat/completions.
 */

import { LANG_NAME, langOfTag } from '../shared/lang.ts';

export interface ProviderConfig {
  id: string;
  label: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  vision: boolean;
  /**
   * Models that can *see*, tried in order when a picture has to be described.
   *
   * The chat model is chosen for speed and for text, and a text model rejects an
   * image with a 400 that says nothing useful to a person. So a picture takes its
   * own path through the same key: the first model here that accepts it is the
   * one that describes it, and it is remembered.
   */
  visionModel?: string[];
  signup: string;
  free: string;
}

type Msg = { role: 'system' | 'user' | 'assistant'; content: any };

const trim = (u: string) => u.replace(/\/+$/, '');

/**
 * Find a value under any of the names a person might have used.
 *
 * Render's environment box does not suggest names, so people type GROQ_KEY,
 * GROQ_API_TOKEN, GOOGLE_AI_KEY — all perfectly reasonable, all invisible to a
 * server that only reads GROQ_API_KEY. The value is then "pasted in Render" and the
 * app still says there is no key, which is a bug in this file, not in their evening.
 */
function pick(env: Record<string, string | undefined>, names: string[]): string | undefined {
  for (const name of names) {
    const raw = env[name];
    if (!raw) continue;
    // a value may arrive quoted, padded, or with the word "Bearer" in front
    const clean = raw.trim().replace(/^["'`]|["'`]$/g, '').replace(/^Bearer\s+/i, '').trim();
    if (clean) return clean;
  }
  return undefined;
}

/**
 * A key that arrived under the wrong name.
 *
 * The prefixes are unambiguous — gsk_ is Groq, sk-or- is OpenRouter, AIza is Google
 * — so a key pasted into the wrong box is still a key this server can use. This is
 * the difference between "I pasted everything and it still says no keys" and a
 * working assistant.
 */
const SHAPES: [RegExp, string][] = [
  [/^gsk_[A-Za-z0-9]{20,}/, 'groq'],
  [/^sk-or-v1-[A-Za-z0-9]{20,}/, 'openrouter'],
  [/^AIza[A-Za-z0-9_-]{30,}/, 'gemini'],
];

function shapeOf(value: string): string | null {
  for (const [pattern, id] of SHAPES) if (pattern.test(value)) return id;
  return null;
}

/**
 * Every provider this deployment has a key for, in the order it should be tried.
 *
 * This used to stop at the first one, which meant a single stale Gemini key hid a
 * perfectly good Groq key sitting right next to it: every run failed with a
 * Gemini error and the two other providers were never asked. One key failing is
 * not a reason to stop when the next one is already configured.
 */
export function allProviders(env: Record<string, string | undefined> = process.env): ProviderConfig[] {
  if (env.NICK_DISABLE_MODEL === '1') return [];
  const list: ProviderConfig[] = [];
  const gemini = pick(env, ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_AI_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'GEMINI_KEY', 'GOOGLE_GEMINI_API_KEY']);
  const groq = pick(env, ['GROQ_API_KEY', 'GROQ_KEY', 'GROQ_API_TOKEN', 'GROQ_TOKEN', 'GROQ_APIKEY', 'GROQ_SECRET_KEY']);
  const openrouter = pick(env, ['OPENROUTER_API_KEY', 'OPENROUTER_KEY', 'OPEN_ROUTER_API_KEY', 'OPENROUTER_API_TOKEN', 'OPENROUTER_TOKEN']);
  const ollamaBase = pick(env, ['OLLAMA_BASE_URL', 'OLLAMA_HOST', 'OLLAMA_URL', 'OLLAMA_SERVER']);

  if (gemini) {
    list.push({
      id: 'gemini',
      label: 'Google Gemini (free tier)',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      apiKey: gemini,
      model: env.GEMINI_MODEL || 'gemini-helium',
      vision: true,
      signup: 'https://aistudio.google.com/apikey',
      free: 'generous daily free quota',
    });
  }
  if (groq) {
    list.push({
      id: 'groq',
      label: 'Groq (free tier)',
      baseUrl: 'https://api.groq.com/openai/v1',
      apiKey: groq,
      model: env.GROQ_MODEL || 'openai/gpt-oss-120b',
      vision: true,
      // Llama 4 Scout and Maverick see; the 3.2 vision previews still answer on
      // keys that had them enabled before Groq retired the name, so they stay as
      // later candidates instead of being deleted wholesale
      visionModel: (env.GROQ_VISION_MODEL || '')
        .split(',')
        .map((m) => m.trim())
        .filter(Boolean)
        .concat([
          // January 2027: Qwen 3.8 accepts images on Groq and is the newest free model that sees
          'qwen/qwen3.8-27b',
          'meta-llama/llama-4-scout-17b-16e-instruct',
          'meta-llama/llama-4-maverick-17b-128e-instruct',
          'llama-3.2-11b-vision-preview',
          'llama-3.2-90b-vision-preview',
        ]),
      signup: 'https://console.groq.com/keys',
      free: 'free requests per day, very low latency, and Llama 4 sees',
    });
  }
  if (openrouter) {
    list.push({
      id: 'openrouter',
      label: 'OpenRouter (free models)',
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: openrouter,
      model: env.OPENROUTER_MODEL || 'openrouter/free',
      vision: true,
      visionModel: (env.OPENROUTER_VISION_MODEL || '')
        .split(',')
        .map((m) => m.trim())
        .filter(Boolean)
        .concat([
          // January 2027 free models that see (and the Omni also hears audio)
          'google/gemma-4-31b-it:free',
          'nvidia/nemotron-3.5-super-vl:free',
          'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
          'google/gemma-4-26b-a4b-it:free',
        ]),
      signup: 'https://openrouter.ai/keys',
      free: 'models with :free suffix cost nothing, several of them see',
    });
  }
  if (ollamaBase) {
    list.push({
      id: 'ollama',
      label: 'Ollama (on your machine)',
      baseUrl: `${trim(ollamaBase.replace(/\/v1\/?$/, ''))}/v1`,
      apiKey: env.OLLAMA_API_KEY || 'ollama',
      model: env.OLLAMA_MODEL || 'qwen2.5:7b',
      // only if this machine pulled a model with eyes; the name comes from env
      vision: !!env.OLLAMA_VISION_MODEL,
      visionModel: env.OLLAMA_VISION_MODEL ? [env.OLLAMA_VISION_MODEL] : [],
      signup: 'https://ollama.com/download',
      free: 'runs offline, nothing leaves the machine',
    });
  }
  const customBase = pick(env, ['OPENAI_BASE_URL', 'CUSTOM_BASE_URL', 'LLM_BASE_URL', 'API_BASE_URL']);
  const customKey = pick(env, ['OPENAI_API_KEY', 'CUSTOM_API_KEY', 'LLM_API_KEY']);
  if (customBase && customKey) {
    list.push({
      id: 'custom',
      label: 'Custom OpenAI-compatible endpoint',
      baseUrl: trim(customBase),
      apiKey: customKey,
      model: env.OPENAI_MODEL || 'gpt-4o-mini',
      vision: true,
      signup: '',
      free: 'depends on the endpoint',
    });
  }
  // Last resort: a key pasted under a name nobody predicted. The prefixes are
  // unambiguous, so it is still used rather than reported as missing.
  const have = new Set(list.map((p) => p.id));
  for (const [name, raw] of Object.entries(env)) {
    if (!raw || !/(KEY|TOKEN|SECRET|API)/i.test(name)) continue;
    const id = shapeOf(String(raw).trim().replace(/^["'`]|["'`]$/g, ''));
    if (!id || have.has(id)) continue;
    const template = allProviders({ ...env, [id === 'gemini' ? 'GEMINI_API_KEY' : id === 'groq' ? 'GROQ_API_KEY' : 'OPENROUTER_API_KEY']: String(raw).trim() })
      .find((p) => p.id === id);
    if (template) {
      list.push(template);
      have.add(id);
    }
  }

  // A key under the wrong name is used under the *right* one: gsk_ in the Gemini
  // box is a Groq key, and trying it against Google would only produce a 400.
  const consistent = list.filter((p) => {
    const shape = shapeOf(p.apiKey);
    return !shape || shape === p.id;
  });

  return consistent;
}

/** The first configured provider. Kept for callers that only want one. */
export function detectProvider(env: Record<string, string | undefined> = process.env): ProviderConfig | null {
  return allProviders(env)[0] ?? null;
}

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export class LlmError extends Error {}

/* ------------------------------------------------------------- model choice */

/**
 * Which model this key can actually use.
 *
 * Google retires model names for new API keys: a key created today answers
 * `404 models/gemini-2.5-flash is not available to new users — please use a
 * newer model`. The env var then points at a name the account cannot reach, and
 * every run fails with a message written for a developer, not for the person
 * holding the phone.
 *
 * So we ask the provider what it offers (`GET /models`, part of the same free
 * key), pick a flash-class model that supports vision, and remember it for the
 * life of the process. The person does not need to know a model name; if the
 * key has nothing usable we say exactly that, with the list.
 */
export const workingModel = new Map<string, string>();

/**
 * Remembered across restarts, because a server that re-learns the model on every
 * boot burns a request per run and forgets a choice the person made on purpose.
 */
const OVERRIDE_FILE = path.resolve('.data/model.json');

function readOverrides(): Record<string, string> {
  try {
    return JSON.parse(readFileSync(OVERRIDE_FILE, 'utf8')) as Record<string, string>;
  } catch {
    return {};
  }
}

for (const [id, model] of Object.entries(readOverrides())) {
  if (id && model) workingModel.set(id, String(model));
}

/** Pin a model for this provider, now and on the next boot. */
export function useModel(cfg: ProviderConfig, model: string): string {
  const clean = model.replace(/^models\//, '').trim();
  if (!clean) return modelFor(cfg);
  workingModel.set(cfg.id, clean);
  try {
    mkdirSync(path.dirname(OVERRIDE_FILE), { recursive: true });
    writeFileSync(OVERRIDE_FILE, JSON.stringify({ ...readOverrides(), [cfg.id]: clean }, null, 2));
  } catch {
    // a read-only filesystem still gets the in-memory pin
  }
  return clean;
}

/** The model this provider will use right now. */
export function modelFor(cfg: ProviderConfig): string {
  return workingModel.get(cfg.id) ?? cfg.model;
}

/** True when an error means "this model name is not usable on this key". */
export function isModelProblem(message: string): boolean {
  const m = message.toLowerCase();
  /**
   * A connection that never opened is not a model problem.
   *
   * `getaddrinfo ENOTFOUND` contains "not found", so an unreachable Ollama host was
   * reported as "the model name is out of date" — and asking a provider to list models it
   * cannot reach made it look like every key was stale at once. The transport failures come
   * first, because they poison the vocabulary of every message below them.
   */
  if (
    /(enotfound|econnrefused|econnreset|eai_again|fetch failed|network|getaddrinfo|socket|unreachable|timed out|timeout|quota|rate limit|429|503|502|504)/.test(
      m,
    )
  ) {
    return false;
  }
  return [
    'not found',
    'not supported',
    'unsupported',
    'not available',
    'no longer available',
    'unknown model',
    'invalid model',
    'does not exist',
    'model_not_found',
    'deprecated',
    'is not a valid',
  ].some((needle) => m.includes(needle));
}

/**
 * Rank what a key offers, and never pick something the person would be billed for.
 *
 * The old ranking looked for "flash", "2.5" and "2.0" — the Gemini names of 2025. By
 * December 2026 the free tier carries `gemini-4-hydrogen`, `gemini-3.8-flash`,
 * `gemini-3.5-flash-lite`; Groq carries `openai/gpt-oss-120b`, `openai/gpt-oss-20b`,
 * `qwen/qwen3.8-27b`. Every default name in this file was therefore retired, every key
 * answered 404, and the phone reported **every provider as retired at once** — a fresh,
 * valid key looked dead because the name we asked for was old.
 *
 * Two rules beyond ranking:
 *
 *  - OpenRouter: only `:free` models. A paid model in a fallback list is billed, and a
 *    "free" assistant that quietly charges is worse than one that says it cannot.
 *  - Anything that cannot chat (embeddings, TTS, Whisper, guard, moderation, image,
 *    rerank) is excluded rather than ranked low: it would fail exactly like a retired
 *    name and be reported as one.
 */
const NOT_CHAT =
  /(embed|embedding|whisper|tts|speech|audio|image|imagen|dall|moderation|guard|rerank|aqa|learnlm|live|veo|sora|clip|bge|e5-|gte-|minilm)/i;

export function preferredModel(ids: string[], wanted?: string, providerId?: string): string | null {
  const clean = [...new Set(ids.map((id) => id.replace(/^models\//, '').trim()).filter(Boolean))];
  if (!clean.length) return null;

  const onlyFree = providerId === 'openrouter';
  const pool = clean.filter((id) => {
    if (NOT_CHAT.test(id)) return false;
    if (onlyFree && !id.toLowerCase().endsWith(':free')) return false;
    return true;
  });
  // OpenRouter: if this key offers no :free model, there is no free answer — never a paid
  // one. Every other provider falls back to the least-bad chat model it can see.
  const usable = pool.length ? pool : onlyFree ? [] : clean.filter((id) => !NOT_CHAT.test(id));
  if (!usable.length) return null;

  const score = (id: string) => {
    const s = id.toLowerCase();
    let n = 10;
    if (s.endsWith(':free')) n += 30;            // OpenRouter: free before anything
    if (s.includes('flash')) n += 50;
    if (s.includes('gpt-oss')) n += 45;          // Groq's free workhorses
    if (s.includes('qwen')) n += 35;
    if (s.includes('nemotron')) n += 30;
    if (s.includes('llama')) n += 25;
    if (s.includes('gemma')) n += 25;
    if (s.includes('instruct')) n += 12;
    if (s.includes('helium')) n += 75;           // Gemini's Jan 2027 free flagship successsor
    if (s.includes('hydrogen')) n += 30;         // Gemini's 2026 free models
    if (s.includes('glm')) n += 30;
    if (s.includes('intellect') || s.includes('particle')) n += 25;
    // a newer version of the same family is the safer choice: 3.6 over 2.5
    const version = s.match(/(\d+)(?:\.(\d+))?/);
    if (version) n += Math.min(24, Number(version[1]) * 4 + Number(version[2] ?? 0));
    if (s.includes('lightning') || s.includes('turbo') || s.includes('instant')) n += 15;
    if (s.includes('lite') || s.includes('mini') || s.includes('nano')) n -= 5;
    if (/(reasoning|thinking|pro\b|preview|exp\b)/.test(s)) n -= 15;
    if (wanted && s === wanted.toLowerCase()) n += 8;
    return n;
  };

  const ranked = [...usable].sort((a, b) => score(b) - score(a) || a.localeCompare(b));
  return ranked[0] ?? null;
}

/* --------------------------------------------------------- provider fallback */

/**
 * Which provider answered last, so the next call starts there instead of paying
 * for the same failure again.
 */
let preferred: string | null = null;

export function workingProviderId(): string | null {
  return preferred;
}

function ordered(list: ProviderConfig[]): ProviderConfig[] {
  if (!preferred) return list;
  const first = list.find((p) => p.id === preferred);
  return first ? [first, ...list.filter((p) => p !== first)] : list;
}

/**
 * Ask every configured provider until one answers.
 *
 * A stale Gemini key must not hide a working Groq key, and an OpenRouter key that
 * is out of free credits must not hide Gemini. The failures are collected, so the
 * error names each provider and what it said, rather than only the first.
 */
export async function chatAny(
  providers: ProviderConfig[],
  messages: Msg[],
  opts: { json?: boolean; temperature?: number; maxTokens?: number; timeoutMs?: number } = {},
): Promise<{ text: string; provider: ProviderConfig }> {
  const list = ordered(providers);
  if (!list.length) throw new LlmError('no model key configured — recipes only');

  const failures: string[] = [];
  for (const cfg of list) {
    try {
      const text = await chatWith(cfg, messages, opts);
      preferred = cfg.id;
      return { text, provider: cfg };
    } catch (err) {
      failures.push(`${cfg.label}: ${(err as Error).message}`);
    }
  }
  throw new LlmError(failures.join(' · '));
}

/** Vision, with the same fallback — but only providers that can actually see. */
export async function describeAny(
  providers: ProviderConfig[],
  dataUrl: string,
  prompt: string,
): Promise<{ text: string; provider: ProviderConfig }> {
  const seeing = ordered(providers.filter((p) => p.vision));
  if (!seeing.length) {
    throw new LlmError(
      'Nothing configured can see a picture. A free Groq key (Llama 4), a free OpenRouter vision model, a Gemini key or a local Ollama vision model all work — Groq is the fastest of them.',
    );
  }
  const failures: string[] = [];
  for (const cfg of seeing) {
    try {
      const text = await describeImage(cfg, dataUrl, prompt);
      preferred = cfg.id;
      return { text, provider: cfg };
    } catch (err) {
      failures.push(`${cfg.label}: ${(err as Error).message}`);
    }
  }
  throw new LlmError(failures.join(' · '));
}

/** What this key may call, for the Settings list. */
export async function availableModels(cfg: ProviderConfig): Promise<string[]> {
  const ids = await listModels(cfg);
  return [...new Set(ids.map((id) => id.replace(/^models\//, '').trim()).filter(Boolean))].sort();
}

/** Ask the provider which models this key may call. Empty on any failure. */
async function listModels(cfg: ProviderConfig): Promise<string[]> {
  try {
    /**
     * Gemini is listed at its own endpoint, not the OpenAI-compatible one.
     *
     * `${baseUrl}/models` points at `/v1beta/openai/models`, which does not enumerate
     * models. So a brand-new, perfectly good Gemini key listed nothing, the server could not
     * find a replacement for a retired model name, and the phone reported the key as
     * "retired" — for every provider at once, which is what the user saw. The key was never
     * the problem; the listing was.
     */
    const res = cfg.id === 'gemini'
      ? await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(cfg.apiKey)}`,
          { signal: AbortSignal.timeout(15_000) },
        )
      : await fetch(`${cfg.baseUrl}/models`, {
          headers: { authorization: `Bearer ${cfg.apiKey}` },
          signal: AbortSignal.timeout(25_000),
        });
    if (!res.ok) return [];
    const data = (await res.json()) as any;
    const rows = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
    const ids = rows.map((r: any) => String(r?.id ?? r?.name ?? '')).filter(Boolean);
    // Google needs `generateContent`; the listing includes embedding and TTS models that
    // would 404 the same way a retired name does
    if (cfg.id === 'gemini') {
      const usable = rows
        .filter((r: any) => {
          const methods = r?.supportedGenerationMethods ?? r?.supportedActions ?? [];
          return !Array.isArray(methods) || methods.length === 0 || methods.includes('generateContent');
        })
        .map((r: any) => String(r?.name ?? r?.id ?? ''));
      return usable.filter(Boolean);
    }
    return ids;
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------------- talking */

/**
 * Gemini models to try when the configured one hangs or fails.
 *
 * `gemini-helium` defaults to HIGH thinking and can sit for 15+ seconds on a
 * free key. A voice assistant cannot wait that long, so after one short timeout
 * the server moves to a flash model that answers in about a second and remembers
 * it for the life of the process.
 */
const GEMINI_FALLBACKS = ['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3.5-flash'];

export async function chatWith(
  cfg: ProviderConfig,
  messages: Msg[],
  opts: { json?: boolean; temperature?: number; maxTokens?: number; timeoutMs?: number } = {},
): Promise<string> {
  let model = modelFor(cfg);
  const tried = new Set<string>([model]);
  let listed = false;

  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const text = await requestOnce(cfg, model, messages, opts);
      return text;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Gemini: a timeout or server error is a reason to try the next free model,
      // not a reason to fail the turn. A refused key is final.
      if (cfg.id === 'gemini') {
        if (/401|403|unauthor|invalid api key|api key not valid/i.test(message)) throw err;
        const next = GEMINI_FALLBACKS.find((m) => !tried.has(m));
        if (next) {
          tried.add(next);
          workingModel.set(cfg.id, next);
          console.log(`  model: "${model}" failed (${message.slice(0, 80)}) → trying "${next}"`);
          model = next;
          continue;
        }
      }
      if (listed || !isModelProblem(message)) throw err;
      listed = true;

      const ids = await listModels(cfg);
      const better = preferredModel(ids, cfg.model, cfg.id);
      if (!better || tried.has(better)) {
        const offered = ids.slice(0, 15).join(', ');
        throw new LlmError(
          `${cfg.label} cannot use the model "${model}" on this key` +
            (offered
              ? `. This key offers: ${offered}. Set the model in Settings → Keys, or GEMINI_MODEL in Render → Environment.`
              : '. The key could not list any model — check that the key is valid and the Generative Language API is enabled.'),
        );
      }
      workingModel.set(cfg.id, better);
      console.log(`  model: "${model}" is not available on this key → using "${better}"`);
      tried.add(better);
      model = better;
    }
  }
  throw new LlmError(`${cfg.label} could not answer`);
}

async function requestOnce(
  cfg: ProviderConfig,
  model: string,
  messages: Msg[],
  opts: { json?: boolean; temperature?: number; maxTokens?: number; timeoutMs?: number },
): Promise<string> {
  const body: Record<string, unknown> = {
    model,
    messages,
    temperature: opts.temperature ?? 0.2,
    max_tokens: opts.maxTokens ?? 1200,
  };
  // Gemini Helium defaults to HIGH thinking, which takes 15+ seconds for a one-word reply.
  // Minimal/low keeps the newest model fast enough to be a voice assistant.
  if (cfg.id === 'gemini') body.reasoning_effort = model.toLowerCase().includes('helium') ? 'minimal' : 'low';
  if (opts.json) body.response_format = { type: 'json_object' };

  // 6 seconds for Gemini: a voice reply has to come back in a few seconds, and a hanging
  // Helium is better left behind for the next flash model than waited on for 12.
  const timeoutMs = cfg.id === 'gemini' ? Math.min(opts.timeoutMs ?? 6000, 6000) : opts.timeoutMs ?? 20000;
  const call = async (payload: Record<string, unknown>) => {
    let host = cfg.baseUrl;
    try {
      host = new URL(cfg.baseUrl).host;
    } catch {
      /* keep the raw string */
    }
    let res: Response;
    try {
      res = await fetch(`${cfg.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${cfg.apiKey}`,
        },
        body: JSON.stringify(payload),
        // Twenty seconds, not forty-five: with four providers configured, a dead one at
        // the front of the chain used to cost three minutes before the working one was
        // reached. A person reads three minutes as "it does not work". Gemini gets
        // 12 seconds so a hanging Helium leaves time to try a flash model inside the
        // same check.
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const e = err as Error;
      if (e.name === 'TimeoutError') throw new LlmError(`${cfg.label} timed out after ${Math.round(timeoutMs / 1000)}s`);
      throw new LlmError(
        `could not reach ${host} from this server (${e.message}). ` +
          'A sandboxed or firewalled host cannot call model APIs — a deployed instance can.',
      );
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new LlmError(`${cfg.label} ${res.status}: ${text.slice(0, 300) || res.statusText}`);
    }
    return (await res.json()) as any;
  };

  let data: any;
  try {
    data = await call(body);
  } catch (err) {
    // Some endpoints reject response_format; retry plainly and ask for JSON in-prompt.
    if (opts.json && err instanceof LlmError && /400|422/.test(err.message)) {
      const { response_format, ...rest } = body;
      data = await call(rest);
    } else {
      throw err;
    }
  }
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c: any) => c?.text ?? '').join('');
  throw new LlmError(`${cfg.label} returned no text`);
}

/** The vision model that answered last, so the next picture skips the search. */
const seeingModel = new Map<string, string>();

/** Models to try for a picture, best first: what worked, then the candidates. */
function visionCandidates(cfg: ProviderConfig): string[] {
  const remembered = seeingModel.get(cfg.id);
  const list = [remembered, ...(cfg.visionModel ?? []), modelFor(cfg)];
  return [...new Set(list.filter((m): m is string => !!m))];
}

/** A 400 that means "this model has no eyes", not "the request is wrong". */
export function isVisionProblem(message: string): boolean {
  const m = message.toLowerCase();
  return [
    'does not support image',
    'image input',
    'no vision',
    'not support vision',
    'vision is not',
    'invalid content type',
    'unsupported content',
    'content must be',
  ].some((needle) => m.includes(needle));
}

/** Describe an image (a camera frame, a screen grab) with a model that can see. */
export async function describeImage(
  cfg: ProviderConfig,
  dataUrl: string,
  prompt: string,
): Promise<string> {
  const candidates = cfg.vision ? visionCandidates(cfg) : [];
  if (!candidates.length) throw new LlmError(`${cfg.label} cannot see on any model it offers`);

  const messages: Msg[] = [
    {
      role: 'user',
      content: [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: dataUrl } },
      ],
    },
  ];

  const failures: string[] = [];
  for (const model of candidates) {
    try {
      const text = await requestOnce(cfg, model, messages, { maxTokens: 400 });
      seeingModel.set(cfg.id, model);
      return text;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      failures.push(`${model}: ${message.slice(0, 120)}`);
      // a wrong model name is a reason to try the next one; a dead key is not
      if (!isModelProblem(message) && !isVisionProblem(message)) throw err;
    }
  }
  throw new LlmError(`${cfg.label} could not describe the picture — ${failures.join(' · ')}`);
}

/* ------------------------------------------------------- speech to text (wake word) */

/**
 * Turn one short audio clip into words, for the online wake word.
 *
 * The Android app cannot use its own `SpeechRecognizer` for a hot wake loop: every start
 * plays the phone's two-tone chime, and restarting it after each silent timeout is the
 * endless "tidin, tidin" the person reported. It records with `AudioRecord` instead and
 * sends a clip here only when somebody speaks.
 *
 * Groq is asked first (`whisper-large-v3-turbo`, free and very fast). A Gemini key also
 * works — its flash models accept audio inline — so a deployment with only one of the two
 * keys still has an online wake word. No key at all is a clear error, not a silent loop.
 */
/**
 * A speech-to-text model that just answered 429 is not asked again for a few minutes.
 *
 * The phone sends a clip every time somebody speaks, including every cough and every
 * sentence in the room. Re-asking an exhausted key on every clip added a full round
 * trip of failure to the start of every command, and made the wake word feel slow
 * and deaf even when a second key (or second model) would have answered at once.
 */
const sttCool = new Map<string, number>();
// Short cooldowns only: free speech quotas reset within a minute, so a long
// lockout made the wake word deaf long after the provider was ready again.
const STT_COOL_MS = 30_000;
const STT_RETRY_MS = 8_000;

function sttCooling(key: string, now = Date.now()): boolean {
  return (sttCool.get(key) ?? 0) > now;
}

function sttNoteFailure(key: string, message: string): void {
  const quota = /429|quota|rate.?limit|too many/i.test(message);
  sttCool.set(key, Date.now() + (quota ? STT_COOL_MS : STT_RETRY_MS));
}

/** Groq speech-to-text: the configured model first, then the other Whisper models. */
async function transcribeWithGroq(
  cfg: ProviderConfig,
  audio: Uint8Array,
  mime: string,
  hint: string,
  lang = '',
  force = false,
  skipped?: Set<string>,
): Promise<string> {
  /**
   * Groq's rate limits are per model. When whisper-large-v3-turbo has used its daily
   * requests (RPD), whisper-large-v3 still answers — so a busy day no longer turns the
   * wake word off. The distil model is English-only: it turned Telugu speech into
   * English gibberish and is used only when the person is speaking English. */
  const models = [
    process.env.GROQ_STT_MODEL || '',
    'whisper-large-v3-turbo',
    'whisper-large-v3',
    // English-only, and the only Groq speech model with its own daily allowance
    // left when the two multilingual ones are used up. It is safe for English
    // speech and for a wake name, but not for Telugu or Hindi commands.
    ...(lang === 'en' || hint ? ['distil-whisper-large-v3-en'] : []),
  ]
    .map((m) => m.trim())
    .filter(Boolean);
  const tried = new Set<string>();
  const failures: string[] = [];
  for (const model of models) {
    if (tried.has(model)) continue;
    tried.add(model);
    if (!force && sttCooling(`groq|${model}`)) {
      skipped?.add(cfg.id);
      continue;
    }
    const form = new FormData();
    form.append('file', new Blob([audio as unknown as BlobPart], { type: mime }), 'wake.wav');
    form.append('model', model);
    form.append('response_format', 'json');
    // A language tag makes Whisper transcribe Telugu as Telugu instead of guessing English
    // or Hindi from the accent. Auto with no known language leaves Whisper to detect it.
    if (lang && lang !== 'auto') form.append('language', lang);
    // No wake-name prompt here: Whisper repeats prompt words on music, noise and silence,
    // which made the phone hear its own name in songs and videos and wake by itself.
    const res = await fetch(`${cfg.baseUrl}/audio/transcriptions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cfg.apiKey}` },
      body: form,
      signal: AbortSignal.timeout(25_000),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const why = `${cfg.label} ${res.status}: ${body.slice(0, 180) || res.statusText}`;
      sttNoteFailure(`groq|${model}`, body || why);
      failures.push(why);
      if (res.status === 401 || res.status === 403) break;
      continue;
    }
    const data = (await res.json()) as any;
    return String(data?.text ?? '').trim();
  }
  throw new LlmError(failures.join(' · ') || `${cfg.label} speech-to-text is cooling down after a rate limit`);
}

/** Gemini inline audio: the flash models accept a short clip and answer with the words. */
function languageLine(lang: string): string {
  const l = langOfTag(lang);
  return l ? `The speaker is speaking ${LANG_NAME[l]}. Write the transcript in that language and its own script.` : '';
}

async function geminiTranscribeOnce(cfg: ProviderConfig, model: string, audio: Uint8Array, mime: string, hint: string, lang: string): Promise<string> {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(cfg.apiKey)}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              {
                text:
                  'Transcribe this short audio clip exactly as spoken. Return only the words, ' +
                  'with no quotes, labels or commentary. If there is no clear speech, return an empty string. ' +
                  'Never invent words from music, noise or silence.' +
                  (lang && lang !== 'auto' ? ` ${languageLine(lang)}` : ''),
              },
              { inline_data: { mime_type: mime, data: Buffer.from(audio).toString('base64') } },
            ],
          },
        ],
        generationConfig: {
          temperature: 0,
          // Transcribing a clip is not a reasoning task: use the lowest thinking level so
          // the newest Gemini model answers in about a second instead of timing out.
          ...(model.toLowerCase().includes('helium')
            ? { thinkingConfig: { thinkingLevel: 'minimal' } }
            : /gemini-(3|4)/.test(model.toLowerCase())
              ? { thinkingConfig: { thinkingLevel: 'low' } }
              : model.toLowerCase().includes('gemini-2.5')
                ? { thinkingConfig: { thinkingBudget: 0 } }
                : {}),
        },
      }),
      // 5 seconds per model, so one hanging model leaves time for the next.
      signal: AbortSignal.timeout(5_000),
    },
  );
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new LlmError(`${cfg.label} ${res.status}: ${body.slice(0, 180) || res.statusText}`);
  }
  const data = (await res.json()) as any;
  const parts = data?.candidates?.[0]?.content?.parts;
  const text = Array.isArray(parts)
    ? parts.map((p: any) => String(p?.text ?? '')).join(' ').trim()
    : '';
  return text.replace(/^["'`]+|["'`]+$/g, '').trim();
}

/** Gemini inline audio: try the current model, then the flash models that answer fast. */
async function transcribeWithGemini(
  cfg: ProviderConfig,
  audio: Uint8Array,
  mime: string,
  hint: string,
  lang = '',
  force = false,
  skipped?: Set<string>,
): Promise<string> {
  const first = modelFor(cfg).replace(/^models\//, '');
  const models = [...new Set([first, ...GEMINI_FALLBACKS].filter(Boolean))].slice(0, 4);
  const failures: string[] = [];
  for (const model of models) {
    const key = `gemini|${model}`;
    if (!force && sttCooling(key)) {
      skipped?.add(cfg.id);
      continue;
    }
    try {
      const text = await geminiTranscribeOnce(cfg, model, audio, mime, hint, lang);
      if (model !== first) workingModel.set(cfg.id, model);
      return text;
    } catch (err) {
      const message = (err as Error).message;
      failures.push(model === first && models.length === 1 ? message : `${model}: ${message}`);
      // Free quota is counted per model, so a 429 on one Gemini model is a reason
      // to try the next name, not to stop. A refused key is final.
      if (/429|quota|rate.?limit|too many/i.test(message)) sttNoteFailure(key, message);
      if (/401|403|unauthor|invalid api key|api key not valid/i.test(message)) break;
    }
  }
  throw new LlmError(failures.join(' · ') || `${cfg.label} speech-to-text is cooling down after a rate limit`);
}

let orAudioModels: { at: number; ids: string[] } | null = null;

/** OpenRouter models that accept audio input, free ones only, cached for ten minutes. */
async function openRouterAudioModels(cfg: ProviderConfig): Promise<string[]> {
  const envModel = (process.env.OPENROUTER_STT_MODEL || '').trim();
  if (envModel) return [envModel];
  if (orAudioModels && Date.now() - orAudioModels.at < 10 * 60_000) return orAudioModels.ids;
  try {
    const res = await fetch(`${cfg.baseUrl}/models`, {
      headers: { authorization: `Bearer ${cfg.apiKey}` },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as any;
    const rows: any[] = Array.isArray(data?.data) ? data.data : [];
    const ids = rows
      .map((r) => {
        const id = String(r?.id ?? '');
        const mods: string[] = Array.isArray(r?.architecture?.input_modalities)
          ? r.architecture.input_modalities.map(String)
          : [];
        const modality = String(r?.architecture?.modality ?? '').toLowerCase();
        const takesAudio = mods.includes('audio') || modality.includes('audio->') || modality.startsWith('audio');
        const price = String(r?.pricing?.prompt ?? '1');
        const free = price === '0' || Number(price) === 0 || id.endsWith(':free');
        return { id, takesAudio, free };
      })
      .filter((m) => m.id && m.takesAudio && m.free)
      .map((m) => m.id);
    const chosen = [...new Set(ids)].slice(0, 5);
    orAudioModels = { at: Date.now(), ids: chosen };
    return chosen;
  } catch {
    return [];
  }
}

/** OpenRouter audio needs a paid balance; when it says so, do not retry for 30 minutes. */
let orAudioBlockedUntil = 0;

/** OpenRouter audio input (input_audio), so a third key can transcribe when Groq is out. */
async function transcribeWithOpenRouter(
  cfg: ProviderConfig,
  audio: Uint8Array,
  mime: string,
  hint: string,
  lang = '',
  force = false,
  skipped?: Set<string>,
): Promise<string> {
  if (Date.now() < orAudioBlockedUntil) {
    throw new LlmError('audio input needs paid credit on this OpenRouter key (free audio is not offered)');
  }
  const models = await openRouterAudioModels(cfg);
  if (!models.length) throw new LlmError('this key offers no free model that accepts audio');
  const failures: string[] = [];
  for (const model of models.slice(0, 5)) {
    if (!force && sttCooling(`openrouter|${model}`)) {
      skipped?.add(cfg.id);
      continue;
    }
    const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${cfg.apiKey}`,
        'HTTP-Referer': 'https://github.com/Mahicouragw/Nick-voice',
        'X-Title': 'Nick Bridge',
      },
      body: JSON.stringify({
        model,
        modalities: ['text'],
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text:
                  'Transcribe this short audio clip exactly as spoken. Return only the words, ' +
                  'with no quotes, labels or commentary. If there is no clear speech, return an empty string. ' +
                  'Never invent words from music, noise or silence.' +
                  (lang && lang !== 'auto' ? ` ${languageLine(lang)}` : ''),
              },
              {
                type: 'input_audio',
                input_audio: {
                  data: Buffer.from(audio).toString('base64'),
                  format: mime.includes('wav') ? 'wav' : 'mp3',
                },
              },
            ],
          },
        ],
        temperature: 0,
      }),
      signal: AbortSignal.timeout(25_000),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const why = `${cfg.label} ${res.status}: ${body.slice(0, 160) || res.statusText}`;
      if (res.status === 402 || /balance|credits?/i.test(body)) {
        orAudioBlockedUntil = Date.now() + 30 * 60_000;
        failures.push(`${cfg.label}: audio needs at least $0.50 credit on this key`);
        break;
      }
      sttNoteFailure(`openrouter|${model}`, body || why);
      failures.push(why);
      continue;
    }
    const data = (await res.json()) as any;
    const content = data?.choices?.[0]?.message?.content;
    const text = Array.isArray(content)
      ? content.map((p: any) => String(p?.text ?? (typeof p === 'string' ? p : ''))).join(' ').trim()
      : String(content ?? '').trim();
    return text.replace(/^["'`]+|["'`]+$/g, '').trim();
  }
  throw new LlmError(failures.join(' · ') || 'the audio models are cooling down after a rate limit');
}

export async function transcribeAny(
  providers: ProviderConfig[],
  audio: Uint8Array,
  mime = 'audio/wav',
  /** the wake name the phone is waiting for; only a transcription hint, never a filter */
  hint = '',
  /** BCP-47 tag of the language the person is speaking, e.g. "te-IN"; empty = auto */
  lang = '',
): Promise<{ text: string; provider: ProviderConfig }> {
  // Groq first: it is the fastest speech-to-text. Gemini's inline audio is second, and
  // OpenRouter's free audio-input models are the third path.
  const iso = String(lang || '').trim().toLowerCase().split(/[-_]/)[0];
  const language = iso && iso !== 'auto' ? iso : '';
  const rank = (id: string) => (id === 'groq' ? 0 : id === 'gemini' ? 1 : id === 'openrouter' ? 2 : 9);
  const capable = providers
    .filter((p) => p.id === 'groq' || p.id === 'gemini' || p.id === 'openrouter')
    .sort((a, b) => rank(a.id) - rank(b.id));
  if (!capable.length) {
    throw new LlmError(
      'no speech key for the wake word — add a free Groq, Gemini or OpenRouter key in Settings → Keys',
    );
  }
  const run = async (
    force: boolean,
    skipped: Set<string>,
  ): Promise<{ text: string; provider: ProviderConfig } | { failures: string[] }> => {
    const failures: string[] = [];
    for (const cfg of capable) {
      if (force && !skipped.has(cfg.id)) continue;
      try {
        if (cfg.id === 'groq') {
          const text = await transcribeWithGroq(cfg, audio, mime, hint, language, force, skipped);
          return { text, provider: cfg };
        }
        if (cfg.id === 'gemini') {
          const text = await transcribeWithGemini(cfg, audio, mime, hint, language, force, skipped);
          return { text, provider: cfg };
        }
        const text = await transcribeWithOpenRouter(cfg, audio, mime, hint, language, force, skipped);
        return { text, provider: cfg };
      } catch (err) {
        failures.push(`${cfg.label}: ${(err as Error).message}`);
      }
    }
    return { failures };
  };
  // A short cooldown saves a wasted request. It must never turn the wake word
  // off: if every usable provider was skipped, ask them again right now.
  const skipped = new Set<string>();
  const first = await run(false, skipped);
  if ('text' in first) return first;
  if (skipped.size) {
    const second = await run(true, skipped);
    if ('text' in second) return second;
    throw new LlmError([...first.failures, ...second.failures].join(' · '));
  }
  throw new LlmError(first.failures.join(' · '));
}
