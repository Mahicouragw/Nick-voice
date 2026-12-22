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
  signup: string;
  free: string;
}

type Msg = { role: 'system' | 'user' | 'assistant'; content: any };

const trim = (u: string) => u.replace(/\/+$/, '');

export function detectProvider(env: Record<string, string | undefined> = process.env): ProviderConfig | null {
  if (env.NICK_DISABLE_MODEL === '1') return null;
  if (env.GEMINI_API_KEY || env.GOOGLE_API_KEY) {
    return {
      id: 'gemini',
      label: 'Google Gemini (free tier)',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      apiKey: (env.GEMINI_API_KEY || env.GOOGLE_API_KEY)!,
      model: env.GEMINI_MODEL || 'gemini-2.5-flash',
      vision: true,
      signup: 'https://aistudio.google.com/apikey',
      free: 'generous daily free quota',
    };
  }
  if (env.GROQ_API_KEY) {
    return {
      id: 'groq',
      label: 'Groq (free tier)',
      baseUrl: 'https://api.groq.com/openai/v1',
      apiKey: env.GROQ_API_KEY,
      model: env.GROQ_MODEL || 'llama-3.3-70b-versatile',
      vision: false,
      signup: 'https://console.groq.com/keys',
      free: 'free requests per day, very low latency',
    };
  }
  if (env.OPENROUTER_API_KEY) {
    return {
      id: 'openrouter',
      label: 'OpenRouter (free models)',
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: env.OPENROUTER_API_KEY,
      model: env.OPENROUTER_MODEL || 'meta-llama/llama-3.3-70b-instruct:free',
      vision: false,
      signup: 'https://openrouter.ai/keys',
      free: 'models with :free suffix cost nothing',
    };
  }
  if (env.OLLAMA_BASE_URL) {
    return {
      id: 'ollama',
      label: 'Ollama (on your machine)',
      baseUrl: `${trim(env.OLLAMA_BASE_URL)}/v1`,
      apiKey: env.OLLAMA_API_KEY || 'ollama',
      model: env.OLLAMA_MODEL || 'qwen2.5:7b',
      vision: false,
      signup: 'https://ollama.com/download',
      free: 'runs offline, nothing leaves the machine',
    };
  }
  if (env.OPENAI_BASE_URL && env.OPENAI_API_KEY) {
    return {
      id: 'custom',
      label: 'Custom OpenAI-compatible endpoint',
      baseUrl: trim(env.OPENAI_BASE_URL),
      apiKey: env.OPENAI_API_KEY,
      model: env.OPENAI_MODEL || 'gpt-4o-mini',
      vision: true,
      signup: '',
      free: 'depends on the endpoint',
    };
  }
  return null;
}

export class LlmError extends Error {}

export async function chatWith(
  cfg: ProviderConfig,
  messages: Msg[],
  opts: { json?: boolean; temperature?: number; maxTokens?: number; timeoutMs?: number } = {},
): Promise<string> {
  const body: Record<string, unknown> = {
    model: cfg.model,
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
        signal: AbortSignal.timeout(opts.timeoutMs ?? 45000),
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

/** Describe an image (a webcam frame, a screen grab) with a vision model. */
export async function describeImage(
  cfg: ProviderConfig,
  dataUrl: string,
  prompt: string,
): Promise<string> {
  if (!cfg.vision) throw new LlmError(`${cfg.label} has no vision on this model`);
  return chatWith(
    cfg,
    [
      {
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          { type: 'image_url', image_url: { url: dataUrl } },
        ],
      },
    ],
    { maxTokens: 400 },
  );
}
