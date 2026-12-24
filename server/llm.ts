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
      model: env.GEMINI_MODEL || 'gemini-2.5-flash',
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
      model: env.GROQ_MODEL || 'llama-3.3-70b-versatile',
      vision: true,
      // Llama 4 Scout and Maverick see; the 3.2 vision previews still answer on
      // keys that had them enabled before Groq retired the name, so they stay as
      // later candidates instead of being deleted wholesale
      visionModel: (env.GROQ_VISION_MODEL || '')
        .split(',')
        .map((m) => m.trim())
        .filter(Boolean)
        .concat([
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
      model: env.OPENROUTER_MODEL || 'meta-llama/llama-3.3-70b-instruct:free',
      vision: true,
      visionModel: (env.OPENROUTER_VISION_MODEL || '')
        .split(',')
        .map((m) => m.trim())
        .filter(Boolean)
        .concat([
          'google/gemma-3-27b-it:free',
          'qwen/qwen2.5-vl-72b-instruct:free',
          'meta-llama/llama-3.2-11b-vision-instruct:free',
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
  if (m.includes('timed out') || m.includes('quota') || m.includes('rate limit')) return false;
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
 * Rank what the provider offers. The app needs vision, speed and a free tier, in
 * that order — so flash-class Gemini first, and never an embedding, image, TTS,
 * Live or preview model that would be billed differently or return no text.
 */
export function preferredModel(ids: string[], wanted?: string): string | null {
  const clean = [...new Set(ids.map((id) => id.replace(/^models\//, '').trim()).filter(Boolean))];
  if (!clean.length) return null;

  const score = (id: string) => {
    const s = id.toLowerCase();
    let n = 0;
    if (s.includes('flash')) n += 50;
    if (s.includes('2.5')) n += 20;
    if (s.includes('2.0')) n += 15;
    if (s.includes('lite')) n -= 5;
    if (/(embed|embedding|image|imagen|tts|audio|aqa|learnlm|live|thinking|exp\b|preview)/.test(s)) n -= 100;
    if (wanted && s === wanted.toLowerCase()) n += 5;
    return n;
  };

  const ranked = [...clean].sort((a, b) => score(b) - score(a) || a.localeCompare(b));
  return score(ranked[0]) > 0 ? ranked[0] : null;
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
    const res = await fetch(`${cfg.baseUrl}/models`, {
      headers: { authorization: `Bearer ${cfg.apiKey}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as any;
    const rows = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
    return rows.map((r: any) => String(r?.id ?? r?.name ?? '')).filter(Boolean);
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------------- talking */

export async function chatWith(
  cfg: ProviderConfig,
  messages: Msg[],
  opts: { json?: boolean; temperature?: number; maxTokens?: number; timeoutMs?: number } = {},
): Promise<string> {
  let model = modelFor(cfg);

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await requestOnce(cfg, model, messages, opts);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (attempt > 0 || !isModelProblem(message)) throw err;

      const ids = await listModels(cfg);
      const better = preferredModel(ids, cfg.model);
      if (!better || better === model) {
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
  if (opts.json) body.response_format = { type: 'json_object' };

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
        // reached. A person reads three minutes as "it does not work".
        signal: AbortSignal.timeout(opts.timeoutMs ?? 20000),
      });
    } catch (err) {
      const e = err as Error;
      if (e.name === 'TimeoutError') throw new LlmError(`${cfg.label} timed out after ${Math.round((opts.timeoutMs ?? 45000) / 1000)}s`);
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
