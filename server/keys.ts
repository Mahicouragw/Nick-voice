/**
 * Model keys, without editing files.
 *
 * `.env` still works and is the right answer for a deployed server. But typing a
 * key into a settings box is the difference between "works" and "I gave up", so
 * keys can also be saved here — server-side, in `.data/keys.json` (gitignored,
 * outside the bundle, never sent to the browser).
 *
 * The browser only ever sees: which provider is active, and a masked hint.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chatWith, detectProvider, type ProviderConfig } from './llm.ts';

const FILE = path.resolve('.data/keys.json');

export interface ProviderInfo {
  id: string;
  label: string;
  envVar: string;
  signup: string;
  free: string;
  vision: boolean;
  /** what you type looks like this — used for a sanity check before saving */
  prefixHint: string;
}

export const PROVIDERS: ProviderInfo[] = [
  {
    id: 'gemini',
    label: 'Google Gemini',
    envVar: 'GEMINI_API_KEY',
    signup: 'https://aistudio.google.com/apikey',
    free: 'free tier: Gemini Helium and 3.8 Flash · sees pictures (camera, screen share)',
    vision: true,
    prefixHint: 'AIza…',
  },
  {
    id: 'groq',
    label: 'Groq',
    envVar: 'GROQ_API_KEY',
    signup: 'https://console.groq.com/keys',
    free: 'free tier, fastest replies · gpt-oss-120b / Qwen 3.8 · Qwen 3.8 sees pictures',
    vision: true,
    prefixHint: 'gsk_…',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    envVar: 'OPENROUTER_API_KEY',
    signup: 'https://openrouter.ai/keys',
    free: 'free models (:free): Nemotron 3.5, Gemma 4, GLM 5 · several see pictures',
    vision: true,
    prefixHint: 'sk-or-…',
  },
  {
    id: 'ollama',
    label: 'Ollama (local)',
    envVar: 'OLLAMA_BASE_URL',
    signup: 'https://ollama.com/download',
    free: 'runs on your own machine · no key · nothing leaves it · sees with a vision model',
    vision: false,
    prefixHint: 'http://localhost:11434',
  },
];

type KeyBag = Record<string, string>;

export async function loadKeys(): Promise<KeyBag> {
  try {
    return JSON.parse(await readFile(FILE, 'utf8')) as KeyBag;
  } catch {
    return {};
  }
}

export async function saveKey(id: string, value: string): Promise<void> {
  const bag = await loadKeys();
  bag[id] = value;
  await mkdir(path.dirname(FILE), { recursive: true });
  await writeFile(FILE, JSON.stringify(bag, null, 2), { encoding: 'utf8', mode: 0o600 });
}

export async function clearKey(id: string): Promise<void> {
  const bag = await loadKeys();
  delete bag[id];
  await mkdir(path.dirname(FILE), { recursive: true });
  await writeFile(FILE, JSON.stringify(bag, null, 2), { encoding: 'utf8', mode: 0o600 });
}

/** env vars first, then anything saved in the app (an explicit action wins). */
export function mergeEnv(bag: KeyBag): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  const STORAGE: Record<string, string> = {
    supabase_url: 'SUPABASE_URL',
    supabase_key: 'SUPABASE_SERVICE_KEY',
  };
  for (const [id, value] of Object.entries(bag)) {
    if (!value) continue;
    if (id === 'ollama') env.OLLAMA_BASE_URL = value;
    else if (STORAGE[id]) env[STORAGE[id]] = value;
    else {
      const info = PROVIDERS.find((p) => p.id === id);
      if (info) env[info.envVar] = value;
    }
  }
  return env;
}

export function mask(value: string | undefined): string | null {
  if (!value) return null;
  if (value.length <= 8) return '••••';
  return `${value.slice(0, 4)}••••${value.slice(-4)}`;
}

/**
 * Prove the key works before we store it. A saved-but-broken key is worse than
 * no key: it would silently replace the recipes that do work.
 */
export async function testKey(id: string, value: string): Promise<{ ok: boolean; note: string; model?: string }> {
  const info = PROVIDERS.find((p) => p.id === id);
  if (!info) return { ok: false, note: 'unknown provider' };
  if (id === 'ollama') {
    try {
      const res = await fetch(`${value.replace(/\/+$/, '')}/api/tags`, { signal: AbortSignal.timeout(4000) });
      return res.ok ? { ok: true, note: 'Ollama is reachable' } : { ok: false, note: `Ollama answered ${res.status}` };
    } catch {
      return { ok: false, note: 'could not reach that Ollama URL — is it running?' };
    }
  }
  const probe = { ...process.env, [info.envVar]: value } as Record<string, string | undefined>;
  const cfg: ProviderConfig | null = detectProvider(probe);
  if (!cfg) return { ok: false, note: 'key did not select a provider' };
  try {
    const text = await chatWith(
      cfg,
      [
        { role: 'system', content: 'Reply with the single word: ready' },
        { role: 'user', content: 'ping' },
      ],
      { maxTokens: 8, temperature: 0, timeoutMs: 20_000 },
    );
    return { ok: true, note: `connected — ${text.trim().slice(0, 40) || 'ready'}`, model: cfg.model };
  } catch (err) {
    return { ok: false, note: (err as Error).message.slice(0, 200) };
  }
}
