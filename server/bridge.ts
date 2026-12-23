/**
 * The bridge to a real phone.
 *
 * The Android app in android/ connects here over a WebSocket and announces
 * itself. From that moment the session's device is the phone: `observe()` comes
 * from its accessibility tree, `execute()` is sent to it, and every recipe,
 * safety gate and test in this repo keeps working unchanged — because this
 * class implements the same Device interface the simulator does.
 *
 * If the socket drops, the session falls back to the simulator instead of
 * freezing. A dead phone should never look like a hung agent.
 */
import { WebSocketServer, type WebSocket } from 'ws';
import type { Server } from 'node:http';
import type { Action, Device, MediaFile, Observation, Screen } from '../shared/types.ts';
import { hashScreen } from '../shared/device/simulator.ts';

const EMPTY: Screen = {
  app: 'com.nick.bridge',
  route: 'bridge.offline',
  title: 'Phone not connected',
  nodes: [],
};

export class BridgeDevice implements Device {
  private last: Screen | null = null;
  private media: MediaFile[] = [];
  private seq = 0;
  private pending = new Map<number, (r: any) => void>();

  constructor(private ws: WebSocket, public label: string) {}

  observe(): Screen {
    return this.last ?? EMPTY;
  }

  state(): unknown {
    return { mode: 'bridge', label: this.label, screen: this.last };
  }

  get files(): MediaFile[] {
    return this.media;
  }

  async execute(action: Action): Promise<Observation> {
    if (this.ws.readyState !== this.ws.OPEN) {
      return { ok: false, note: 'phone disconnected', screen: this.observe(), screenHash: hashScreen(this.observe()), changed: false };
    }
    const id = ++this.seq;
    const before = hashScreen(this.observe());
    const result = await new Promise<any>((resolve) => {
      this.pending.set(id, resolve);
      this.ws.send(JSON.stringify({ type: 'action', id, action }));
      setTimeout(() => {
        if (this.pending.delete(id)) resolve({ ok: false, note: 'the phone did not answer in 15s' });
      }, 15_000);
    });
    if (result.screen) this.last = result.screen as Screen;
    // the phone can attach a JPEG (its screen, or its camera) to the result.
    // Passing it through is what lets the model look instead of guess.
    const frame = typeof result.frame === 'string' ? result.frame : undefined;
    const frameSource = result.frameSource === 'camera' ? ('camera' as const) : ('screen' as const);
    const after = this.observe();
    return {
      ok: !!result.ok,
      note: String(result.note ?? ''),
      screen: after,
      screenHash: hashScreen(after),
      changed: hashScreen(before ? after : after) !== before,
      blocked: result.blocked,
      ...(frame ? { frame, frameSource } : {}),
    };
  }

  onMessage(raw: string) {
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg.type === 'hello') {
      this.label = String(msg.device ?? 'android');
      if (msg.media) this.media = msg.media;
      return;
    }
    if (msg.type === 'screen' && msg.screen) {
      this.last = msg.screen;
      if (msg.media) this.media = msg.media;
      return;
    }
    if (msg.type === 'result' && typeof msg.id === 'number') {
      const resolve = this.pending.get(msg.id);
      if (resolve) {
        this.pending.delete(msg.id);
        resolve(msg);
      }
    }
  }

  close() {
    for (const [, resolve] of this.pending) resolve({ ok: false, note: 'phone disconnected' });
    this.pending.clear();
  }
}

/**
 * The same conversation over plain HTTP.
 *
 * A WebSocket is the right transport and it is the one this app prefers — but it
 * is also the one that quietly dies in the middle: a network that mangles the
 * Upgrade header, a proxy with a short idle limit, a phone that started the
 * handshake while the free-tier host was still waking up. The socket then sits in
 * "connecting" forever, which is indistinguishable from a broken server and is
 * exactly what a person then reports.
 *
 * So the identical JSON travels in a POST body as a fallback: the phone sends
 * what it has to say and waits up to a second for what the server has to say.
 * Same messages, same handler, no library, nothing to configure.
 */
export interface HttpChannel {
  /** device → server: frames the phone is handing over right now */
  push(sessionId: string, frames: unknown[]): void;
  /** server → device: frames waiting for this phone, after up to `waitMs` */
  pull(sessionId: string, waitMs: number): Promise<string[]>;
}

export interface BridgeHub {
  attach(server: Server): void;
  /** the HTTP fallback, for a phone that cannot keep a socket open */
  http: HttpChannel;
  deviceFor(sessionId: string): BridgeDevice | null;
  onAttach(fn: (sessionId: string, device: BridgeDevice) => void): void;
  /** how many phones are connected right now, for the UI banner */
  count(): number;
  label(): string | null;
  /**
   * Any attached phone, whatever its session id.
   *
   * A person has one phone. When the browser session and the phone disagree about
   * which id they are, driving the simulator while the phone sits right there is
   * the worst possible answer — it looks exactly like "I told it to open YouTube
   * and it did nothing".
   */
  first(): BridgeDevice | null;
}

export interface HubOptions {
  /**
   * Where a phone lands when it connects with no `?session=`.
   *
   * Without this, every browser refresh produced a new session id, so the URL
   * baked into an APK went stale — which is why pairing used to mean copying a
   * changing string by hand. With it, the device URL is stable and the phone
   * attaches to whoever is actually using the app.
   */
  activeSession?: () => string | null;
}

export function createBridgeHub(token?: string, opts: HubOptions = {}): BridgeHub {
  const devices = new Map<string, BridgeDevice>();
  const listeners: ((sessionId: string, device: BridgeDevice) => void)[] = [];
  const wss = new WebSocketServer({ noServer: true });

  /* --------------------------------------------------------- HTTP fallback */

  interface Chan {
    out: string[];
    waiter: (() => void) | null;
    device: BridgeDevice;
  }
  const chans = new Map<string, Chan>();

  /**
   * A device whose "socket" is a queue. BridgeDevice only ever calls
   * readyState/send, so three lines are enough to make it a legitimate device:
   * every recipe, safety gate and session sees no difference.
   */
  const channel = (sessionId: string): Chan => {
    const existing = chans.get(sessionId);
    if (existing) return existing;
    const box: Chan = { out: [], waiter: null, device: null as unknown as BridgeDevice };
    const shim = {
      readyState: 1,
      OPEN: 1,
      send: (raw: string) => {
        box.out.push(raw);
        const wake = box.waiter;
        box.waiter = null;
        wake?.();
      },
    } as unknown as WebSocket;
    box.device = new BridgeDevice(shim, 'android (http)');
    chans.set(sessionId, box);
    devices.set(sessionId, box.device);
    for (const fn of listeners) fn(sessionId, box.device);
    return box;
  };

  const http: HttpChannel = {
    push(sessionId, frames) {
      const c = channel(sessionId);
      for (const frame of frames) c.device.onMessage(typeof frame === 'string' ? frame : JSON.stringify(frame));
    },
    async pull(sessionId, waitMs) {
      const c = channel(sessionId);
      if (!c.out.length) {
        await new Promise<void>((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            c.waiter = null;
            clearTimeout(timer);
            resolve();
          };
          c.waiter = finish;
          const timer = setTimeout(finish, waitMs);
        });
      }
      return c.out.splice(0);
    },
  };

  return {
    http,
    count: () => devices.size,
    label: () => [...devices.values()][0]?.label ?? null,
    attach(server) {
      server.on('upgrade', (req, socket, head) => {
        let url: URL;
        try {
          url = new URL(req.url ?? '/', 'http://localhost');
        } catch {
          return;
        }
        if (url.pathname !== '/bridge') return; // HMR and anything else keeps its own path
        const presented = url.searchParams.get('token') ?? '';
        if (token && presented !== token) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }
        // A token plus no session is the pairing-free case: the phone claims
        // whichever session is live. A bare ?session= still works for local dev.
        // always claim the live session: with an open bridge there is no token,
        // and a phone that lands on a session id nobody owns is useless
        const sessionId = url.searchParams.get('session') ?? opts.activeSession?.() ?? 'bridge';
        // a real socket wins: the queue existed only because none was open
        chans.delete(sessionId);
        wss.handleUpgrade(req, socket, head, (ws) => {
          const device = new BridgeDevice(ws, 'android');
          devices.set(sessionId, device);
          for (const fn of listeners) fn(sessionId, device);
          ws.send(JSON.stringify({ type: 'welcome', protocol: 1, session: sessionId }));
          ws.on('message', (data) => device.onMessage(String(data)));
          ws.on('close', () => {
            device.close();
            if (devices.get(sessionId) === device) devices.delete(sessionId);
          });
          ws.on('error', () => {
            device.close();
            if (devices.get(sessionId) === device) devices.delete(sessionId);
          });
        });
      });
    },
    first() {
      for (const device of devices.values()) {
        const ws = (device as any).ws;
        if (!ws || ws.readyState === 1) return device;
      }
      return null;
    },
    deviceFor(sessionId) {
      const d = devices.get(sessionId);
      return d && (d as any).ws?.readyState === 1 ? d : (devices.get(sessionId) ?? null);
    },
    onAttach(fn) {
      listeners.push(fn);
    },
  };
}
