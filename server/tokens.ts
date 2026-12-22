/**
 * Is this bridge locked, or open?
 *
 * It used to generate a token on first boot and require it. That was a mistake:
 * it turned "install the app" into "install the app, then find a 28-character
 * secret on a server dashboard". For a personal server the honest default is
 * **open** — the URL is the secret, exactly like the rest of the app.
 *
 * Set NICK_BRIDGE_TOKEN when you want it locked (public deploy, shared link).
 * Then the value you set is the value the phone must present, and it is the
 * value the build form wants.
 */
export interface BridgeAuth {
  token: string;
  /** 'env' = you locked it; 'open' = no token required */
  source: 'env' | 'open';
}

let cached: BridgeAuth | null = null;

export async function bridgeToken(): Promise<BridgeAuth> {
  if (cached) return cached;
  const fromEnv = (process.env.NICK_BRIDGE_TOKEN ?? '').trim();
  cached = fromEnv ? { token: fromEnv, source: 'env' } : { token: '', source: 'open' };
  return cached;
}
