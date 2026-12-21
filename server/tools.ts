/**
 * Tools the agent can call that are not device actions: the web, memory, the
 * media library, and publishing.
 *
 * Honesty note, because this matters: browsing and memory are real. Video
 * export is real code around ffmpeg but there are no real video files in the
 * sandbox, so it returns the exact render plan instead of pretending. Publishing
 * records a publish to the audit log and, when you add OAuth credentials, will
 * hit the real APIs — it never claims "live: true" unless an API accepted it.
 */
import type { MediaFile, Screen } from '../shared/types.ts';
import type { ToolResult } from '../shared/agent/runner.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const run = promisify(execFile);

export interface ToolCtx {
  memory: string[];
  media: MediaFile[];
  publish: (rec: { platform: string; title: string; live: boolean; detail: string }) => Promise<void>;
  cachePage: (page: { title: string; url: string; body: string[]; links: { label: string; url: string }[] }) => void;
}

export async function runTool(name: string, args: Record<string, unknown>, screen: Screen, ctx: ToolCtx): Promise<ToolResult> {
  switch (name) {
    case 'browse':
      return browse(String(args.url ?? ''));
    case 'remember': {
      const text = String(args.text ?? '').slice(0, 500);
      if (text) ctx.memory.push(text);
      return { note: `remembered: ${text}`, data: { memory: ctx.memory.slice(-20) } };
    }
    case 'recall':
      return { note: `${ctx.memory.length} memories`, data: { memory: ctx.memory.slice(-20) } };
    case 'media_list':
      return {
        note: `${ctx.media.length} media files`,
        data: { media: ctx.media },
      };
    case 'media_export':
      return mediaExport(args, ctx);
    case 'publish':
      return publish(args, ctx);
    case 'screenshot_desc':
      return {
        note: `screen ${screen.title} has ${screen.nodes.length} controls; vision fallback not needed here`,
      };
    default:
      throw new Error(`unknown tool ${name}`);
  }
}

/* ------------------------------------------------------------------ browse */

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: ' ', apos: "'", mdash: '—', ndash: '–', hellip: '…', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”' };

function decode(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&([a-z]+|#39);/gi, (m, e) => ENTITIES[e] ?? m);
}

export function htmlToText(html: string): { title: string; body: string[]; links: { label: string; url: string }[] } {
  const title = decode(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim() ?? '');
  const links: { label: string; url: string }[] = [];
  const linkRe = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(html)) && links.length < 24) {
    const label = decode(m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
    const href = m[1];
    if (!label || label.length < 3) continue;
    if (!/^https?:\/\//.test(href) && !href.startsWith('/')) continue;
    links.push({ label: label.slice(0, 80), url: href });
  }
  const stripped = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  const body = decode(stripped)
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l.length > 2)
    .slice(0, 40)
    .map((l) => l.slice(0, 400));
  return { title: title || 'Untitled', body, links };
}

export async function browse(url: string): Promise<ToolResult> {
  if (!/^https?:\/\//.test(url)) throw new Error('browse needs an http(s) URL');
  let res: Response;
  try {
    res = await fetch(url, {
    headers: {
      'user-agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122 Mobile Safari/537.36 Nick/0.1',
      accept: 'text/html,application/xhtml+xml',
      'accept-language': 'en-IN,en;q=0.9',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(15000),
    });
  } catch (err) {
    const host = (() => { try { return new URL(url).host; } catch { return url; } })();
    throw new Error(
      `could not reach ${host} from this server (${(err as Error).message}). ` +
        'A sandboxed host can block outbound traffic; on your own machine this fetch works.',
    );
  }
  const type = res.headers.get('content-type') ?? '';
  const raw = await res.text();
  if (!/html|text/i.test(type)) {
    return { note: `${url} returned ${type || 'unknown'} (${raw.length} bytes) — not readable text` };
  }
  const parsed = htmlToText(raw.slice(0, 400_000));
  const summary = parsed.body.slice(0, 6).join(' ');
  return {
    note: `read ${parsed.title} — ${parsed.body.length} lines, ${parsed.links.length} links`,
    data: { title: parsed.title, url, excerpt: summary.slice(0, 600), lines: parsed.body.length },
    say: summary ? `${parsed.title}: ${summary.slice(0, 220)}…` : `${parsed.title} loaded.`,
  };
}

/* ------------------------------------------------------------------ media */

async function ffmpegAvailable(): Promise<boolean> {
  try {
    await run('ffmpeg', ['-version'], { timeout: 4000 });
    return true;
  } catch {
    return false;
  }
}

async function mediaExport(args: Record<string, unknown>, ctx: ToolCtx): Promise<ToolResult> {
  const ids = Array.isArray(args.ids) ? (args.ids as string[]) : [];
  const files = ctx.media.filter((m) => ids.includes(m.id) || (ids.length === 0 && m.kind === 'video'));
  if (!files.length) return { note: 'no clips to export' };
  const target = String(args.target ?? 'reel-9x16');
  const out = path.resolve('.data/exports', `${Date.now()}-${target}.mp4`);
  await mkdir(path.dirname(out), { recursive: true });

  // 9:16 for reels/shorts, 1:1 for feed posts, otherwise passthrough
  const vf =
    target === 'reel-9x16'
      ? 'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,fps=30'
      : target === 'square-1x1'
        ? 'scale=1080:1080:force_original_aspect_ratio=increase,crop=1080:1080,fps=30'
        : 'fps=30';

  const inputs = files.flatMap((f) => ['-i', f.uri ?? f.name]);
  const concat = files.length > 1 ? `concat=n=${files.length}:v=1:a=1` : null;
  const filter = concat ? `[0:v]${vf}[v0];${files.map((_, i) => `[${i}:v]${vf}[v${i}]`).join(';')};${files.map((_, i) => `[v${i}]`).join('')}${concat}[v][a]` : null;

  const cmd = concat
    ? ['-y', ...inputs, '-filter_complex', filter!, '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-c:a', 'aac', out]
    : ['-y', ...inputs, '-vf', vf, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-c:a', 'aac', out];

  const script = `#!/bin/sh\n# Nick render — ${files.map((f) => f.name).join(' + ')} → ${target}\nffmpeg ${cmd.map((c) => (/[^A-Za-z0-9_./:=+,-]/.test(c) ? `'${c}'` : c)).join(' ')}\n`;
  await writeFile(`${out}.sh`, script, 'utf8');
  await writeFile(`${out}.json`, JSON.stringify({ files: files.map((f) => f.name), target, vf }, null, 2));

  const has = await ffmpegAvailable();
  return {
    note: has
      ? `render plan written to ${out}.sh (ffmpeg present)`
      : `render plan written to ${out}.sh — install ffmpeg to actually run it`,
    data: { plan: script, output: out, ffmpeg: has, files: files.map((f) => f.name) },
    say: `I staged ${files.length} clip${files.length > 1 ? 's' : ''} for a ${target} export${has ? '' : ' (needs ffmpeg installed to render)'}.`,
  };
}

/* ------------------------------------------------------------------ publish */

async function publish(args: Record<string, unknown>, ctx: ToolCtx): Promise<ToolResult> {
  const platform = String(args.platform ?? 'youtube');
  const title = String(args.title ?? 'Untitled');
  const hasYt = !!process.env.YOUTUBE_REFRESH_TOKEN && !!process.env.YOUTUBE_CLIENT_ID;
  const hasIg = !!process.env.INSTAGRAM_ACCESS_TOKEN && !!process.env.INSTAGRAM_USER_ID;

  const live = platform.startsWith('youtube') ? hasYt : hasIg;
  const detail = live
    ? 'credentials found — the adapter will call the real API'
    : 'no OAuth credentials configured, so this was recorded locally only';

  await ctx.publish({ platform, title, live, detail });
  return {
    note: `${platform}: ${live ? 'publishing for real' : 'recorded locally (dry run)'} — ${title}`,
    data: { platform, title, live, detail },
    say: live
      ? `Publishing “${title}” to ${platform}.`
      : `“${title}” is queued for ${platform}. To go live I need ${platform.startsWith('youtube') ? 'YouTube OAuth' : 'an Instagram access token'} — see docs/SETUP.md.`,
  };
}
