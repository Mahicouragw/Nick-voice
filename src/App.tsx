import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Phone } from './components/Phone.tsx';
import { Trace } from './components/Trace.tsx';
import { SettingsPanel } from './components/Settings.tsx';
import { CameraPanel } from './components/CameraPanel.tsx';
import { LiveBar } from './components/LiveBar.tsx';
import { useLive } from './live.ts';
import {
  bootstrap,
  confirm as confirmAction,
  lookAt,
  resetDevice,
  saveSettings,
  stopRun,
  streamRun,
  useDevice,
  type StreamEvent,
} from './api.ts';
import { useVoice } from './useVoice.ts';
import { DEV } from './clean.ts';
import { screenDigest } from '../shared/text.ts';
import { isStopPhrase } from '../shared/agent/safety.ts';
import type { Screen } from '../shared/types.ts';

type Pending = { id: string; reason: string; screenTitle: string; detail: string };

export default function App() {
  const [boot, setBoot] = useState<any>(null);
  const [screen, setScreen] = useState<Screen | null>(null);
  const [events, setEvents] = useState<StreamEvent[]>([]);
  const [pending, setPending] = useState<Pending | null>(null);
  const [running, setRunning] = useState(false);
  const [draft, setDraft] = useState('');
  const [panel, setPanel] = useState<'none' | 'settings' | 'camera'>('none');
  const [showDigest, setShowDigest] = useState(false);
  const [settings, setSettings] = useState<any>({ mode: 'do', speed: 'balanced', instructions: '', confirmCommits: true });
  const abortRef = useRef<AbortController | null>(null);
  const runningRef = useRef(false);
  runningRef.current = running;

  const digest = useMemo(() => (screen ? screenDigest(screen) : ''), [screen]);

  const push = useCallback((e: StreamEvent) => setEvents((prev) => [...prev, e]), []);

  const send = useCallback(
    async (goal: string) => {
      const text = goal.trim();
      if (!text || runningRef.current) return;
      setDraft('');
      setEvents((prev) => [...prev, { type: 'user', text, at: Date.now() }]);
      setRunning(true);
      const ac = new AbortController();
      abortRef.current = ac;
      try {
        await streamRun(
          text,
          (e) => {
            if (e.type === 'screen' && e.screen) {
              setScreen(e.screen);
              return;
            }
            if (e.type === 'confirm' && e.confirm) {
              setPending(e.confirm);
              push({ type: 'thought', text: `paused for your approval — ${e.confirm.detail}`, at: Date.now() });
              return;
            }
            if (e.type === 'assistant' && e.text) {
              // in live mode the answer is spoken by the bar, which picks the voice for the
              // language of the sentence; otherwise the page's own speaker does it
              (liveOnRef.current ? liveSayRef.current : speakRef.current)(e.text);
            }
            if (e.type === 'summary' && e.data?.screen) setScreen(e.data.screen);
            push(e);
          },
          ac.signal,
        );
      } catch (err) {
        if (!ac.signal.aborted) {
          push({ type: 'error', text: `connection: ${(err as Error).message}`, at: Date.now() });
        }
      } finally {
        setRunning(false);
        abortRef.current = null;
        setPending(null);
      }
    },
    [push],
  );

  const voice = useVoice((text) => {
    if (isStopPhrase(text)) {
      void halt();
      return;
    }
    if (/\b(no|nope|don'?t|do not|cancel)\b/i.test(text) && pendingRef.current) {
      void decide(false);
      return;
    }
    if (/\b(yes|yeah|go ahead|do it|approve|okay|ok)\b/i.test(text) && pendingRef.current) {
      void decide(true);
      return;
    }
    void send(text);
  });
  const speakRef = useRef(voice.speak);
  speakRef.current = voice.speak;

  /**
   * Live mode is the same agent with its senses on: the browser's microphone as the ears,
   * the camera or the shared screen as the eyes, and the speaker for the answer. The bar is
   * the only new surface — the rest of the app does not know the difference.
   */
  const live = useLive({
    onCommand: (text) => {
      if (isStopPhrase(text)) {
        void halt();
        return;
      }
      if (/\b(no|nope|don'?t|do not|cancel)\b/i.test(text) && pendingRef.current) {
        void decide(false);
        return;
      }
      if (/\b(yes|yeah|go ahead|do it|approve|okay|ok)\b/i.test(text) && pendingRef.current) {
        void decide(true);
        return;
      }
      void send(text);
    },
  });

  const [liveOn, setLiveOn] = useState(false);
  const liveOnRef = useRef(false);
  liveOnRef.current = liveOn;
  const liveSayRef = useRef(live.say);
  liveSayRef.current = live.say;

  /** "What do you see?" — a real picture, sent to the model, answered out loud. */
  const describe = useCallback(async () => {
    const shot = live.grab();
    if (!shot) {
      push({ type: 'error', text: 'turn the camera or screen on first, then ask me again', at: Date.now() });
      return;
    }
    try {
      const seen = await lookAt(shot.dataUrl, 'Describe what you see in two short sentences. If it is a screen, read the important text.');
      push({ type: 'assistant', text: seen.text, at: Date.now() });
      live.say(seen.text);
    } catch (err) {
      push({ type: 'error', text: (err as Error).message, at: Date.now() });
    }
  }, [live, push]);

  const pendingRef = useRef<Pending | null>(null);
  pendingRef.current = pending;

  const decide = useCallback(
    async (ok: boolean) => {
      const p = pendingRef.current;
      if (!p) return;
      setPending(null);
      await confirmAction(p, ok);
      push({
        type: 'thought',
        text: ok ? 'you approved it' : 'you declined — nothing was sent',
        at: Date.now(),
      });
    },
    [push],
  );

  const halt = useCallback(async () => {
    voice.shutUp();
    await stopRun().catch(() => {});
    abortRef.current?.abort();
    push({ type: 'thought', text: 'stopped by you', at: Date.now() });
  }, [push, voice]);

  useEffect(() => {
    bootstrap()
      .then((b) => {
        setBoot(b);
        setScreen(b.screen);
        if (b.settings) setSettings(b.settings);
      })
      .catch((err) => push({ type: 'error', text: String(err), at: Date.now() }));
  }, [push]);

  const patchSettings = useCallback(
    async (patch: Record<string, unknown>) => {
      setSettings((prev: any) => ({ ...prev, ...patch }));
      try {
        const saved = await saveSettings(patch);
        setSettings(saved);
      } catch (err) {
        push({ type: 'error', text: (err as Error).message, at: Date.now() });
      }
    },
    [push],
  );

  const onUseDevice = async (mode: 'sim' | 'bridge') => {
    try {
      const r = await useDevice(mode);
      setScreen(r.screen);
      setBoot((b: any) => (b ? { ...b, device: { mode, label: r.device ?? 'android' } } : b));
      push({ type: 'thought', text: `now driving ${mode === 'bridge' ? 'your phone' : 'the simulator'}`, at: Date.now() });
    } catch (err) {
      push({ type: 'error', text: (err as Error).message, at: Date.now() });
    }
  };

  const onReset = async () => {
    const r = await resetDevice();
    setScreen(r.screen);
    setEvents([]);
    push({ type: 'thought', text: 'device reset to the home screen', at: Date.now() });
  };

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <div className="logo">N</div>
          <div>
            <h1>Nick</h1>
            <p className="muted tiny">Skydive, for the phone in your hand</p>
          </div>
        </div>
        <div className="top-actions">
          {/* online / offline are the only two states a person needs to know */}
          <span className={`badge ${boot?.provider ? 'badge-live' : ''}`}>
            {boot?.provider ? 'online' : 'basic mode'}
          </span>
          <button
            className={`ghost ${voice.listening ? 'on' : ''}`}
            onClick={() => (voice.listening ? voice.stop() : voice.start())}
            title={voice.listening ? 'Stop listening' : 'Start listening'}
          >
            {voice.listening ? '● listening' : '◌ listen'}
          </button>
          <button
            className={`ghost ${liveOn ? 'on' : ''}`}
            onClick={() => {
              const next = !liveOn;
              setLiveOn(next);
              live.flip(next);
            }}
            aria-pressed={liveOn}
            title="Live mode — camera, screen, microphone, speaker and stop, on one bar"
          >
            {liveOn ? '● live' : '◎ live'}
          </button>
          <button className="ghost" onClick={() => setPanel('camera')} title="Camera and screen share">
            ◉ watch
          </button>
          <button className="ghost" onClick={() => setPanel('settings')} title="Settings">
            ⚙
          </button>
        </div>
      </header>

      {/* The single most confusing thing in this app: the phone on screen is a
          demo, not your phone. Say so, and make the fix one tap away. */}
      {boot && boot.device?.mode !== 'bridge' && (
        <div className="banner warn">
          <strong>This is the demo phone, not your phone.</strong> Commands act on the picture below —
          that is why YouTube "opens" here and nothing happens on your device.{' '}
          {boot.bridge?.connected > 0 ? (
            <>
              A phone is connected —{' '}
              <button
                className="link"
                onClick={async () => {
                  await useDevice('bridge').catch(() => {});
                  setBoot(await bootstrap());
                }}
              >
                drive it now
              </button>
              .
            </>
          ) : (
            <>
              <button className="link" onClick={() => setPanel('settings')}>
                Connect your phone
              </button>{' '}
              (one URL, pasted once — or bake it into the APK and never paste anything).
            </>
          )}
        </div>
      )}
      {boot?.device?.mode === 'bridge' && (
        <div className="banner ok">
          Driving <strong>{boot.device.label}</strong> — the real device. Everything you ask happens on it.
        </div>
      )}
      {voice.error && <div className="banner error">{voice.error}</div>}
      {!boot?.provider && boot && DEV && (
        <div className="banner info">
          Basic mode — recipes only. <button className="link" onClick={() => setPanel('settings')}>Settings → Connect a model</button>
        </div>
      )}

      {liveOn && <LiveBar live={{ ...live, videoRef: live.videoRef }} onDescribe={() => void describe()} />}

      <main className="grid">
        <section className="stage">
          <Phone screen={screen} glow={running} />
          <div className="stage-foot">
            {DEV && (
              <button className="link" onClick={() => setShowDigest((v) => !v)}>
                {showDigest ? 'hide' : 'show'} what Nick sees
              </button>
            )}
            <span className={`status ${running ? 'busy' : ''}`}>
              {running ? 'working…' : pending ? 'waiting for you' : 'idle'}
            </span>
          </div>
          {showDigest && <pre className="digest">{digest}</pre>}
        </section>

        <section className="console">
          <Trace events={events} />
          <form
            className="composer"
            onSubmit={(e) => {
              e.preventDefault();
              void send(draft);
            }}
          >
            {(voice.interim || voice.listening) && (
              <div className="interim">{voice.interim || 'listening…'}</div>
            )}
            <div className="composer-row">
              <button
                type="button"
                className={`mic ${voice.listening ? 'on' : ''}`}
                onClick={() => (voice.listening ? voice.stop() : voice.start())}
                title={voice.supported ? 'Talk to Nick' : 'Speech recognition unavailable'}
              >
                {voice.listening ? '■' : '🎙'}
              </button>
              <input
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder={running ? 'Nick is working — say "stop" to interrupt' : 'tell Nick what to do…'}
                aria-label="Command"
              />
              {running ? (
                <button type="button" className="danger" onClick={() => void halt()}>
                  Stop
                </button>
              ) : (
                <button type="submit" className="primary" disabled={!draft.trim()}>
                  Go
                </button>
              )}
            </div>
            <div className="modes">
              <div className="seg" role="group" aria-label="Agent mode">
                <button
                  type="button"
                  className={settings.mode === 'do' ? 'on' : ''}
                  onClick={() => void patchSettings({ mode: 'do' })}
                  title="Nick taps for you"
                >
                  Do it
                </button>
                <button
                  type="button"
                  className={settings.mode === 'guide' ? 'on' : ''}
                  onClick={() => void patchSettings({ mode: 'guide' })}
                  title="Nick points at the next control and you tap it"
                >
                  Show me
                </button>
              </div>
              <label className="speed">
                <span className="muted tiny">speed</span>
                <select
                  value={settings.speed}
                  onChange={(e) => void patchSettings({ speed: e.target.value })}
                  aria-label="Action speed"
                >
                  <option value="deliberate">Deliberate</option>
                  <option value="balanced">Balanced</option>
                  <option value="fast">Fast</option>
                </select>
              </label>
            </div>
            <div className="chips">
              {(boot?.examples ?? []).slice(0, 4).map((ex: string) => (
                <button
                  type="button"
                  key={ex}
                  className="chip"
                  onClick={() => void send(ex)}
                  disabled={running}
                >
                  {ex}
                </button>
              ))}
            </div>
          </form>
        </section>
      </main>

      {pending && (
        <div className="modal-backdrop">
          <div className="modal confirm">
            <div className="confirm-icon">!</div>
            <h2>Nick is about to act</h2>
            <p className="confirm-detail">
              <code>{pending.detail}</code>
            </p>
            <p className="muted">{pending.reason}</p>
            <p className="tiny muted">
              on the {pending.screenTitle} screen — this is the same pause Skydive makes before it sends
            </p>
            <div className="modal-actions">
              <button className="ghost" onClick={() => void decide(false)}>
                Don't do it
              </button>
              <button className="primary" onClick={() => void decide(true)} autoFocus>
                Allow once
              </button>
            </div>
          </div>
        </div>
      )}

      {panel === 'settings' && (
        <SettingsPanel
          boot={boot}
          onClose={() => setPanel('none')}
          onReset={onReset}
          onUseDevice={onUseDevice}
          settings={settings}
          onSettings={patchSettings}
          speaking={voice.speaking}
          setSpeaking={voice.setSpeaking}
        />
      )}
      {panel === 'camera' && <CameraPanel boot={boot} onClose={() => setPanel('none')} />}
    </div>
  );
}
