import { useEffect, useState } from 'react';
import { DEV } from '../clean.ts';

/**
 * Settings. Keys live on the server (.env), never in this page — a model key in
 * a browser bundle is a key you have given away. This panel tells you exactly
 * which free key to get and what changes when it exists.
 */
export function SettingsPanel({
  boot,
  onClose,
  onReset,
  onUseDevice,
  settings,
  onSettings,
  speaking,
  setSpeaking,
}: {
  boot: any;
  onClose: () => void;
  onReset: () => void;
  onUseDevice: (mode: 'sim' | 'bridge') => void;
  settings: any;
  onSettings: (patch: Record<string, unknown>) => Promise<void> | void;
  speaking: boolean;
  setSpeaking: (v: boolean) => void;
}) {
  const [tab, setTab] = useState<'setup' | 'model' | 'skills' | 'device' | 'safety' | 'learning'>('setup');
  const [copied, setCopied] = useState(false);
  const [keys, setKeys] = useState<any>(null);
  const [keyDraft, setKeyDraft] = useState<Record<string, string>>({});
  const [keyMsg, setKeyMsg] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [saving, setSaving] = useState<string | null>(null);
  const [storage, setStorage] = useState<any>(null);
  const [learned, setLearned] = useState<any>(null);
  const [sbUrl, setSbUrl] = useState('');
  const [sbKey, setSbKey] = useState('');
  const [sbSaving, setSbSaving] = useState(false);
  const [sbMsg, setSbMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [ownerToken, setOwnerToken] = useState<string>(() => localStorage.getItem('nick_owner') ?? '');
  const [pairing, setPairing] = useState<{ token: string; source: string; serverUrl: string; workflow: string } | null>(null);
  const [pairingWhy, setPairingWhy] = useState<'locked' | 'stale' | 'loading'>('loading');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [models, setModels] = useState<{
    label?: string;
    configured?: string | null;
    using?: string | null;
    available?: string[];
    note?: string;
  } | null>(null);
  const [modelBusy, setModelBusy] = useState(false);

  const loadPairing = (token = localStorage.getItem('nick_owner') ?? '') => {
    fetch('/api/bridge/token', { headers: token ? { 'x-nick-owner': token } : {} })
      .then(async (r) => {
        if (r.ok) {
          setPairing(await r.json());
          return;
        }
        setPairing(null);
        // 401 = the server is locked, 404 = this deploy is older than this page
        setPairingWhy(r.status === 401 ? 'locked' : 'stale');
      })
      .catch(() => {
        setPairing(null);
        setPairingWhy('stale');
      });
  };

  /**
   * Google retires model names for new keys: "gemini-2.5-flash is not available
   * to new users". When that happens the app asks the key what it *can* call and
   * pins one of those — no environment variable, no redeploy.
   */
  const findModels = () => {
    setModelBusy(true);
    fetch('/api/model')
      .then((r) => r.json())
      .then(setModels)
      .catch(() => setModels({ note: 'could not ask the provider' }))
      .finally(() => setModelBusy(false));
  };

  const pinModel = (model: string) => {
    setModelBusy(true);
    fetch('/api/model', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...ownerHeaders() },
      body: JSON.stringify({ model }),
    })
      .then((r) => r.json())
      .then((r) => setModels((prev) => ({ ...(prev ?? {}), using: r.using, picked: true } as any)))
      .catch(() => {})
      .finally(() => setModelBusy(false));
  };

  const copy = (label: string, value: string) => {
    navigator.clipboard?.writeText(value);
    setCopiedKey(label);
    setTimeout(() => setCopiedKey(null), 1500);
  };

  const ownerHeaders = (): Record<string, string> =>
    localStorage.getItem('nick_owner') ? { 'x-nick-owner': localStorage.getItem('nick_owner') as string } : {};

  const saveOwnerToken = (v: string) => {
    setOwnerToken(v);
    if (v.trim()) localStorage.setItem('nick_owner', v.trim());
    else localStorage.removeItem('nick_owner');
    loadPairing(v.trim());
  };
  const keyRows: { id: string; label: string; signup: string; envVar: string; free: string; prefixHint: string }[] =
    keys?.providers ?? boot?.keys ?? [];

  useEffect(() => {
    fetch('/api/keys')
      .then((r) => r.json())
      .then(setKeys)
      .catch(() => {});
    loadPairing();
    fetch('/api/trajectories')
      .then((r) => r.json())
      .then(setLearned)
      .catch(() => {});
    fetch('/api/storage')
      .then((r) => r.json())
      .then((s) => {
        setStorage(s);
        if (s.url) setSbUrl(s.url);
      })
      .catch(() => {});
  }, []);

  const saveStorage = async () => {
    setSbSaving(true);
    setSbMsg(null);
    try {
      const res = await fetch('/api/storage', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...ownerHeaders() },
        body: JSON.stringify({ url: sbUrl, key: sbKey }),
      });
      const data = await res.json();
      if (!res.ok) setSbMsg({ ok: false, text: data.error ?? 'could not connect' });
      else {
        setSbMsg({ ok: true, text: `connected — writing to ${data.kind}` });
        setSbKey('');
        setStorage(await fetch('/api/storage').then((r) => r.json()));
      }
    } catch (err) {
      setSbMsg({ ok: false, text: (err as Error).message });
    } finally {
      setSbSaving(false);
    }
  };

  const saveKeyFor = async (id: string) => {
    const value = keyDraft[id]?.trim();
    if (!value) return;
    setSaving(id);
    setKeyMsg((m) => ({ ...m, [id]: { ok: true, text: 'testing the key…' } }));
    try {
      const res = await fetch('/api/keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...ownerHeaders() },
        body: JSON.stringify({ id, key: value }),
      });
      const data = await res.json();
      if (!res.ok) {
        setKeyMsg((m) => ({ ...m, [id]: { ok: false, text: data.error ?? 'that key did not work' } }));
      } else {
        setKeyMsg((m) => ({ ...m, [id]: { ok: true, text: `${data.note}${data.model ? ` · ${data.model}` : ''}` } }));
        setKeyDraft((d) => ({ ...d, [id]: '' }));
        const fresh = await fetch('/api/keys').then((r) => r.json());
        setKeys(fresh);
      }
    } catch (err) {
      setKeyMsg((m) => ({ ...m, [id]: { ok: false, text: (err as Error).message } }));
    } finally {
      setSaving(null);
    }
  };

  const removeKeyFor = async (id: string) => {
    await fetch(`/api/keys/${id}`, { method: 'DELETE', headers: ownerHeaders() }).catch(() => {});
    setKeys(await fetch('/api/keys').then((r) => r.json()).catch(() => null));
  };
  const wsBase = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`;
  const needsToken = !!boot?.bridge?.requiresToken;
  // always a real string: a copy button that copies a placeholder is a trap
  const bridgeUrl = pairing?.token
    ? `${wsBase}/bridge?token=${pairing.token}`
    : ownerToken
      ? `${wsBase}/bridge?token=${ownerToken}`
      : `${wsBase}/bridge`;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal wide" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h2>Settings</h2>
          <button className="ghost" onClick={onClose}>
            ✕
          </button>
        </div>

        <div className="tabs">
          <button className={tab === 'setup' ? 'tab on' : 'tab'} onClick={() => setTab('setup')}>
            Setup
          </button>
          <button hidden={!DEV} className={tab === 'model' ? 'tab on' : 'tab'} onClick={() => setTab('model')}>
            Model
          </button>
          <button hidden={!DEV} className={tab === 'skills' ? 'tab on' : 'tab'} onClick={() => setTab('skills')}>
            Skills & apps
          </button>
          <button className={tab === 'device' ? 'tab on' : 'tab'} onClick={() => setTab('device')}>
            Device
          </button>
          <button className={tab === 'safety' ? 'tab on' : 'tab'} onClick={() => setTab('safety')}>
            Safety
          </button>
          <button hidden={!DEV} className={tab === 'learning' ? 'tab on' : 'tab'} onClick={() => setTab('learning')}>
            Learning
          </button>
        </div>

        {tab === 'setup' && (
          <div className="settings-body">
            <h3>Everything Nick needs</h3>
            <p className="muted small">
              {DEV ? (
                <>
                  Nick runs with none of this — recipes work offline. Each row turns one more thing on. Full
                  click-by-click version: <code>docs/VALUES.md</code>.
                </>
              ) : (
                <>Two things, and most of the time you need neither: the server Nick talks to, and your phone.</>
              )}
            </p>
            <div className="keys">
              <div className="key-row active">
                <div className="key-head">
                  <strong>1. Server URL <span className="pill">ready</span></strong>
                  <span className="dotline on">{location.host}</span>
                </div>
                <p className="tiny muted">
                  You are on it. These are the only two values you ever paste, and both go into{' '}
                  <strong>one form</strong> — the APK build.
                </p>
                <div className="pairstep">
                  <span className="tiny">Box 1 — <code>server_url</code></span>
                  <code style={{ wordBreak: 'break-all' }}>{location.origin}</code>
                  <button className="ghost" onClick={() => copy('url', location.origin)}>
                    {copiedKey === 'url' ? 'copied' : 'Copy'}
                  </button>
                </div>
                <div className="pairstep">
                  <span className="tiny">Box 2 — <code>bridge_token</code></span>
                  <code style={{ wordBreak: 'break-all' }}>
                    {pairing?.token ||
                      (!boot?.bridge?.requiresToken
                        ? 'not needed — your server is open'
                        : pairingWhy === 'locked'
                          ? 'locked — type the owner token below'
                          : pairingWhy === 'stale'
                            ? 'this deploy is older than this page — redeploy'
                            : '…')}
                  </code>
                  {pairing?.token && (
                    <button className="ghost" onClick={() => copy('tok', pairing.token)}>
                      {copiedKey === 'tok' ? 'copied' : 'Copy'}
                    </button>
                  )}
                </div>
                {!pairing?.token && pairingWhy === 'stale' && (
                  <p className="tiny muted">
                    The server you are on was deployed before the token feature existed. Redeploy it
                    (Render → Manual Deploy → Deploy latest commit), then reload this page. Until then, the
                    token is printed in the server's log at startup: <strong>Render → Logs → “bridge token”</strong>.
                    If it isn't in the log either, this deploy is older still.
                  </p>
                )}
                {!pairing?.token && pairingWhy === 'locked' && (
                  <p className="tiny muted">
                    Correct — the token is hidden until you identify yourself. Type your{' '}
                    <code>NICK_OWNER_TOKEN</code> in the field below, or read the token from{' '}
                    <strong>Render → Logs → “bridge token”</strong>. Then press Copy.
                  </p>
                )}
                <p className="tiny muted">
                  {boot?.bridge?.requiresToken ? (
                    <>
                      The server is locked, so the build needs that token too. It survives restarts, so a
                      phone built last week still connects. Paste both into{' '}
                    </>
                  ) : (
                    <>
                      Your server needs no token, so leave Box 2 empty — the APK will connect with just the
                      URL. Paste Box 1 into{' '}
                    </>
                  )}{' '}
                  <a href="https://github.com/Mahicouragw/Nick-voice/actions/workflows/android-apk.yml" target="_blank" rel="noreferrer">
                    Actions → Android APK → Run workflow ↗
                  </a>{' '}
                  and press the green button. The APK that comes out needs no pasting at all.
                </p>
                <div className="row-actions">
                  <button className="ghost" onClick={() => copy('br', bridgeUrl)}>
                    {copiedKey === 'br' ? 'copied' : 'Copy the pairing URL instead'}
                  </button>
                  <a className="ghost linkbtn" href="https://dashboard.render.com/blueprints" target="_blank" rel="noreferrer">
                    Deploy free on Render ↗
                  </a>
                </div>
              </div>

              <div className="key-row">
                <div className="key-head">
                  <strong>2. A model key <span className="pill">{keys?.active ? 'set' : 'optional'}</span></strong>
                  <span className={`dotline ${keys?.active ? 'on' : ''}`}>
                    {keys?.active ? `${keys.active.label} (${keys.active.model})` : 'recipes only'}
                  </span>
                </div>
                <p className="tiny muted">
                  Makes Nick improvise on screens it does not recognise, and — with Gemini — see the camera and
                  your screen. Free, no card.
                </p>
                <div className="row-actions">
                  <a className="ghost linkbtn" href="https://aistudio.google.com/apikey" target="_blank" rel="noreferrer">
                    Get a Gemini key ↗
                  </a>
                  <button className="ghost" onClick={() => setTab('model')}>
                    Paste it →
                  </button>
                </div>
              </div>

              <div className="key-row">
                <div className="key-head">
                  <strong>Who adds keys? <span className="pill">you, once</span></strong>
                  <span className="dotline on">users never see a key</span>
                </div>
                <p className="tiny muted">
                  A key on the server is shared by everyone who opens this URL — that is the whole point of
                  hosting it. Nobody else installs anything or pastes anything. The daily cap
                  ({boot?.quota?.cap ?? 200} model runs) exists so one person cannot burn the free quota for
                  everybody; past it, recipes keep working.
                </p>
                <div className="key-input">
                  <input
                    type="password"
                    placeholder="Owner token (only if the server sets NICK_OWNER_TOKEN)"
                    value={ownerToken}
                    onChange={(e) => saveOwnerToken(e.target.value)}
                    autoComplete="off"
                    spellCheck={false}
                  />
                </div>
                <p className="tiny muted">
                  Set <code>NICK_OWNER_TOKEN</code> on the server to stop strangers changing your keys. It is
                  stored in this browser only, and also fills in the bridge URL below.
                </p>
              </div>

              <div className="key-row">
                <div className="key-head">
                  <strong>3. Database <span className="pill">{storage?.kind === 'supabase' ? 'set' : 'optional'}</span></strong>
                  <span className={`dotline ${storage?.kind === 'supabase' ? 'on' : ''}`}>
                    {storage?.kind === 'supabase' ? 'Supabase Postgres' : 'local JSON file'}
                  </span>
                </div>
                <p className="tiny muted">
                  Keeps runs, the audit log and what Nick learned after a restart. The <code>nick_*</code> tables
                  already exist in your project — you only paste two strings.
                </p>
                <div className="row-actions">
                  <a className="ghost linkbtn" href="https://supabase.com/dashboard/project/_/settings/api-keys" target="_blank" rel="noreferrer">
                    Supabase API keys ↗
                  </a>
                  <button className="ghost" onClick={() => setTab('device')}>
                    Paste them →
                  </button>
                </div>
              </div>

              <div className="key-row">
                <div className="key-head">
                  <strong>4. Phone app <span className="pill">APK</span></strong>
                  <span className="dotline">installs alongside</span>
                </div>
                <p className="tiny muted">
                  The bridge: accessibility hands, optional screen capture, one Quick Settings tile. Paste row
                  1's URL into it and press Connect — no other settings live on the phone.
                </p>
                <div className="row-actions">
                  <a className="ghost linkbtn" href="https://github.com/Mahicouragw/Nick-voice/releases" target="_blank" rel="noreferrer">
                    Download the APK ↗
                  </a>
                </div>
              </div>
            </div>
            <p className="tiny muted">
              Publishing keys (YouTube, Instagram) are optional and live only in the server environment —
              without them a post is recorded as a dry run and labelled that way.
            </p>
          </div>
        )}

        {tab === 'model' && (
          <div className="settings-body">
            <div className="kv">
              <span>Planner</span>
              <strong>{boot?.planner ?? '…'}</strong>
            </div>
            <div className="kv">
              <span>Storage</span>
              <strong>{boot?.store ?? '…'}</strong>
            </div>

            {/* what the key can actually call — the fix for "model not available to new users" */}
            <div className="kv">
              <span>Configured model</span>
              <strong>{boot?.provider?.configured ?? '—'}</strong>
            </div>
            <div className="kv">
              <span>Model in use</span>
              <strong>{models?.using ?? boot?.provider?.model ?? '—'}</strong>
            </div>
            <p className="tiny muted">
              If a run says the model is not available, ask the key what it offers and pin one of those. This
              is the same list Google&apos;s API returns, and it survives a restart.
            </p>
            <button className="ghost" disabled={modelBusy} onClick={findModels}>
              {modelBusy ? 'asking the provider…' : 'Find a working model'}
            </button>
            {models?.note && <p className="tiny muted">{models.note}</p>}
            {!!models?.available?.length && (
              <div className="chips" style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
                {models.available
                  .filter((m) => /flash|llama|qwen|gpt|free|gemini/i.test(m))
                  .slice(0, 12)
                  .map((m) => (
                    <button
                      key={m}
                      className={`ghost ${models.using === m ? 'on' : ''}`}
                      onClick={() => pinModel(m)}
                      title="Use this model for every run"
                    >
                      {m}
                    </button>
                  ))}
              </div>
            )}
            <div className="kv">
              <span>Speak replies out loud</span>
              <button className={`switch ${speaking ? 'on' : ''}`} onClick={() => setSpeaking(!speaking)}>
                <i />
              </button>
            </div>
            <div className="kv">
              <span>Pause before posting / sending / paying</span>
              <button
                className={`switch ${settings?.confirmCommits ? 'on' : ''}`}
                onClick={() => void onSettings({ confirmCommits: !settings?.confirmCommits })}
                title="Turning this off removes the approval card. Not recommended."
              >
                <i />
              </button>
            </div>

            <h3>Custom instructions</h3>
            <p className="muted small">
              The same idea as Skydive's. Written once, applied to every session — it is prepended to what the
              planner knows about you, and it never expires.
            </p>
            <textarea
              className="instructions"
              defaultValue={settings?.instructions ?? ''}
              placeholder={'e.g. "Keep captions under 100 characters. Never post to stories. I am in India, so use en-IN spelling."'}
              rows={4}
              onBlur={(e) => void onSettings({ instructions: e.target.value })}
            />
            <p className="tiny muted">
              Saved when you click away. Also editable over the API: <code>POST /api/settings</code>.
            </p>

            <h3>Connect a model (free keys)</h3>
            <p className="muted small">
              Paste a key and press Save — Nick tests it before storing it, so a typo can't quietly break the
              recipes that already work. Keys are stored on the server only (<code>.data/keys.json</code>),
              never in this page and never in git. One key is enough; Gemini is the best first choice because
              it also sees images.
            </p>
            <div className="keys">
              {keyRows.map((p) => {
                const state = keys?.providers?.find((x: any) => x.id === p.id);
                const active = keys?.active?.id === p.id;
                return (
                  <div key={p.id} className={`key-row ${active ? 'active' : ''}`}>
                    <div className="key-head">
                      <strong>
                        {p.label}
                        {active && <span className="pill">active</span>}
                      </strong>
                      <span className={`dotline ${state?.set ? 'on' : ''}`}>
                        {state?.set ? `connected · ${state.masked}` : 'not connected'}
                      </span>
                    </div>
                    <p className="tiny muted">{p.free}</p>
                    <div className="key-input">
                      <input
                        type="password"
                        placeholder={p.prefixHint}
                        value={keyDraft[p.id] ?? ''}
                        onChange={(e) => setKeyDraft((d) => ({ ...d, [p.id]: e.target.value }))}
                        autoComplete="off"
                        spellCheck={false}
                      />
                      <button
                        className="ghost"
                        disabled={!keyDraft[p.id]?.trim() || saving === p.id}
                        onClick={() => void saveKeyFor(p.id)}
                      >
                        {saving === p.id ? 'testing…' : 'Save'}
                      </button>
                      {state?.set && !state.fromEnv && (
                        <button className="ghost" onClick={() => void removeKeyFor(p.id)} title="Remove">
                          ✕
                        </button>
                      )}
                    </div>
                    <div className="key-foot">
                      <a href={p.signup} target="_blank" rel="noreferrer">
                        get a free key ↗
                      </a>
                      <span className="tiny muted">env var: <code>{p.envVar}</code></span>
                    </div>
                    {keyMsg[p.id] && (
                      <p className={`tiny ${keyMsg[p.id].ok ? 'okmsg' : 'errmsg'}`}>{keyMsg[p.id].text}</p>
                    )}
                  </div>
                );
              })}
            </div>
            <p className="tiny muted">
              Deploying somewhere? Put the same value in the host's environment variables instead — same result,
              survives a redeploy.
            </p>

            <h3>Reset</h3>
            <button className="ghost" onClick={onReset}>
              Reset the phone to its home screen
            </button>
          </div>
        )}

        {tab === 'skills' && (
          <div className="settings-body">
            <h3>Recipes (no key, no latency)</h3>
            <p className="muted small">
              A recipe is a recorded trajectory. These run instantly and cost nothing; add your own in{' '}
              <code>shared/agent/recipes.ts</code>.
            </p>
            <ul className="list">
              {(boot?.recipes ?? []).map((r: any) => (
                <li key={r.id}>
                  <code>{r.id}</code> <span>{r.title}</span>
                </li>
              ))}
            </ul>

            <h3>Apps Nick can drive</h3>
            <p className="muted small">
              The App Map. Deep links are tried before tapping, because a deep link can't miss a button.
            </p>
            <table className="table">
              <tbody>
                {(boot?.apps ?? []).map((a: any) => (
                  <tr key={a.package}>
                    <td>
                      <strong>{a.label}</strong>
                    </td>
                    <td>
                      <code>{a.package}</code>
                    </td>
                    <td className="muted">{a.keys.slice(0, 4).join(', ')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="tiny muted">
              Adding an app = one object in <code>shared/appmap.ts</code>. No model retraining, no prompt
              surgery.
            </p>
          </div>
        )}

        {tab === 'device' && (
          <div className="settings-body">
            <div className="kv">
              <span>Driving right now</span>
              <strong>{boot?.device?.mode === 'bridge' ? `your phone (${boot.device.label})` : 'the simulator'}</strong>
            </div>
            <p className="muted small">
              The phone on screen is a real device implementation — routes, focus, pickers, games. Nick talks
              to it in the same JSON it uses for a real Android phone, so switching to hardware changes nothing
              above the device layer.
            </p>

            <h3>Connect a real phone</h3>
            <p className="muted small">
              Build <code>android/</code> in Android Studio, enable the accessibility service and screen
              capture, then paste this URL into the app:
            </p>
            <pre className="code">{bridgeUrl || '(loading…)'}</pre>
            <div className="cam-actions">
              <button
                className="ghost"
                onClick={() => {
                  navigator.clipboard?.writeText(bridgeUrl);
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                }}
              >
                {copied ? 'copied' : 'Copy URL'}
              </button>
              <button className="primary" onClick={() => onUseDevice('bridge')}>
                Use this phone
              </button>
              <button className="ghost" onClick={() => onUseDevice('sim')}>
                Back to simulator
              </button>
            </div>
            <p className="tiny muted">
              Session <code>{boot?.session}</code>. If the phone disconnects, Nick falls back to the simulator
              instead of freezing.
            </p>
            <p className="tiny muted">
              iOS cannot be driven this way: no third-party app may tap inside another app. OpenAI's own
              Skydive reaches an iPhone through a Mac, which is exactly the limitation this design avoids.
            </p>

            <h3>Database (Supabase)</h3>
            <p className="muted small">
              Without this, runs and the audit trail live in <code>.data/store.json</code> on this machine.
              With it, every run, action, memory and publish goes to Postgres. The <code>nick_*</code> tables
              are already created in your project, namespaced so they cannot touch your other applications.
            </p>
            <div className="kv">
              <span>Currently writing to</span>
              <strong>{storage?.kind === 'supabase' ? 'Supabase Postgres' : 'local JSON file'}</strong>
            </div>
            <div className="key-input">
              <input
                placeholder="https://<project-ref>.supabase.co"
                value={sbUrl}
                onChange={(e) => setSbUrl(e.target.value)}
                spellCheck={false}
              />
            </div>
            <div className="key-input">
              <input
                type="password"
                placeholder="sb_secret_… (service key — server side only)"
                value={sbKey}
                onChange={(e) => setSbKey(e.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
              <button className="ghost" disabled={!sbUrl.trim() || !sbKey.trim() || sbSaving} onClick={() => void saveStorage()}>
                {sbSaving ? 'checking…' : 'Connect'}
              </button>
            </div>
            <p className="tiny muted">
              Supabase dashboard → <strong>Settings → API keys</strong> → the <code>nick_server</code> key.
              It is a secret key: server-side only, never in a browser bundle.{' '}
              <a href="https://supabase.com/dashboard/project/_/settings/api-keys" target="_blank" rel="noreferrer">
                open dashboard ↗
              </a>
            </p>
            {sbMsg && <p className={`tiny ${sbMsg.ok ? 'okmsg' : 'errmsg'}`}>{sbMsg.text}</p>}
          </div>
        )}

        {tab === 'learning' && (
          <div className="settings-body">
            <h3>What Nick has learned from you</h3>
            <p className="muted small">
              Every time a model figures out a goal on a real screen and it works, the path is saved. Next
              time the same request comes from the same screen, Nick replays it: no model call, no quota,
              and it still works with the network down. Two failures retire a path, so a stale one cannot
              keep failing quietly.
            </p>
            {learned ? (
              <>
                <div className="kv">
                  <span>Saved paths</span>
                  <strong>{learned.stats.examples}</strong>
                </div>
                <div className="kv">
                  <span>Actions inside them</span>
                  <strong>{learned.stats.actions}</strong>
                </div>
                <div className="kv">
                  <span>Screens covered</span>
                  <strong>{learned.stats.routes.length}</strong>
                </div>
                <p className={`tiny ${learned.stats.ready ? 'okmsg' : 'muted'}`}>{learned.stats.verdict}</p>
                {learned.count > 0 && (
                  <div className="row-actions">
                    <a className="ghost linkbtn" href="/api/training/export?format=jsonl" download>
                      Export training data (JSONL)
                    </a>
                    <a className="ghost linkbtn" href="/api/trajectories" target="_blank" rel="noreferrer">
                      See the paths
                    </a>
                  </div>
                )}
                <p className="tiny muted">
                  This is the honest path to your own model: a few hundred of these become a fine-tune for a
                  3B planner, which is cheap to run and beats a general model at <em>your</em> screens. A
                  trillion-parameter model is not the same thing as a useful one — see{' '}
                  <code>docs/FINE-TUNE.md</code> for the numbers.
                </p>
              </>
            ) : (
              <p className="tiny muted">Reading…</p>
            )}
          </div>
        )}

        {tab === 'safety' && (
          <div className="settings-body">
            <h3>What Nick will never do without you</h3>
            <ul className="list">
              <li>
                <strong>Commit actions pause.</strong> Post, send, publish, upload, pay, buy, delete, call — the
                run stops and shows you the exact tap. Enforced in{' '}
                <code>shared/agent/safety.ts</code>, not in the prompt, so a model can't talk past it.
              </li>
              <li>
                <strong>Denylisted apps.</strong> {boot?.safety?.denied ?? 0} banking, UPI and password-manager
                packages are refused outright. Edit the list to match your phone.
              </li>
              <li>
                <strong>Step cap.</strong> A single task cannot exceed {boot?.safety?.maxSteps ?? 40} actions, and
                runs end after {Math.round((boot?.safety?.sessionLimitSec ?? 600) / 60)} minutes like Joyride's
                ten-minute sessions.
              </li>
              <li>
                <strong>Kill switch.</strong> Say "stop", press Stop, or close the tab. The run aborts before the
                next action, never mid-tap.
              </li>
              <li>
                <strong>No secrets.</strong> Nick is instructed not to type passwords, card numbers or OTPs, and
                asks you to take over instead.
              </li>
            </ul>
            <h3>Honest limits</h3>
            <ul className="list">
              <li>
                This build drives <strong>the simulator</strong> in <code>shared/device/simulator.ts</code>. That
                is a real state machine, not a mock — same action protocol, same recipes, same tests.
              </li>
              <li>
                To drive the actual phone, build the bridge in <code>android/</code>: an accessibility service
                for reading and tapping, plus a media-projection service for the screen. iOS cannot do this;
                Apple gives no third-party app that power.
              </li>
              <li>
                Video export writes a real ffmpeg command but there are no real files in the sandbox, so it
                stages the render instead of pretending to render.
              </li>
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}
