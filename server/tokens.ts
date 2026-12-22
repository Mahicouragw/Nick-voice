/**
 * The two strings that make pairing possible — generated, not invented.
 *
 * "Set NICK_BRIDGE_TOKEN to some long random string" is a terrible
 * instruction: it makes the user invent a secret, and people invent weak ones
 * (or paste a URL into the box by mistake). So the server makes them:
 *
 *   - NICK_BRIDGE_TOKEN in the environment wins, if you set it
 *   - otherwise a token is generated once and kept in .data/ (mode 600), so it
 *     survives restarts and the APK you built yesterday keeps working
 *
 * The value is shown in Settings → Setup next to a Copy button, because it has
 * to be pasted into exactly one place: the "build an APK" form.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

const DATA = path.resolve('.data');
const FILE = path.join(DATA, 'bridge-token');

let cached: { token: string; source: 'env' | 'generated' } | null = null;

function random(): string {
  return `nick${randomBytes(12).toString('hex')}`;
}

export async function bridgeToken(): Promise<{ token: string; source: 'env' | 'generated' }> {
  if (cached) return cached;

  const fromEnv = (process.env.NICK_BRIDGE_TOKEN ?? '').trim();
  if (fromEnv) {
    cached = { token: fromEnv, source: 'env' };
    return cached;
  }

  try {
    const saved = (await readFile(FILE, 'utf8')).trim();
    if (saved) {
      cached = { token: saved, source: 'generated' };
      return cached;
    }
  } catch {
    /* first run */
  }

  const token = random();
  try {
    await mkdir(DATA, { recursive: true });
    await writeFile(FILE, token, { encoding: 'utf8', mode: 0o600 });
  } catch {
    /* an unwritable disk must not stop the server; the token still works this run */
  }
  cached = { token, source: 'generated' };
  return cached;
}
