export type StreamEvent = {
  type: string;
  text?: string;
  at?: number;
  action?: unknown;
  observation?: {
    ok: boolean;
    note: string;
    screenHash: string;
    changed: boolean;
    /** a JPEG data URL the phone attached — its screen, or its camera */
    frame?: string;
    frameSource?: 'screen' | 'camera';
  };
  confirm?: { id: string; reason: string; screenTitle: string; detail: string };
  screen?: import('../shared/types.ts').Screen;
  data?: any;
};

export async function bootstrap() {
  const res = await fetch('/api/bootstrap');
  if (!res.ok) throw new Error(`bootstrap failed: ${res.status}`);
  return res.json();
}

export async function streamRun(
  goal: string,
  onEvent: (e: StreamEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  const res = await fetch('/api/run', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ goal }),
    signal,
  });
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '');
    throw new Error(text || `run failed: ${res.status}`);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx = buf.indexOf('\n');
    while (idx >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) {
        try {
          onEvent(JSON.parse(line) as StreamEvent);
        } catch {
          /* ignore malformed chunk */
        }
      }
      idx = buf.indexOf('\n');
    }
  }
}

export async function confirm(pending: { id: string }, approve: boolean) {
  await fetch('/api/confirm', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: pending.id, approve }),
  });
}

export async function stopRun() {
  await fetch('/api/stop', { method: 'POST' });
}

export async function saveSettings(patch: Record<string, unknown>) {
  const res = await fetch('/api/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? 'could not save settings');
  return data.settings;
}

export async function useDevice(mode: 'sim' | 'bridge') {
  const res = await fetch('/api/device', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? 'could not switch device');
  return data;
}

export async function resetDevice() {
  const res = await fetch('/api/reset', { method: 'POST' });
  return res.json();
}

export async function lookAt(image: string, prompt?: string) {
  const res = await fetch('/api/vision', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ image, prompt }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? 'vision failed');
  return data as { text: string; model: string };
}
