import { useState } from 'react';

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
  const [tab, setTab] = useState<'model' | 'skills' | 'device' | 'safety'>('model');
  const [copied, setCopied] = useState(false);
  const bridgeUrl = boot?.bridgePath
    ? `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${boot.bridgePath}`
    : '';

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
          <button className={tab === 'model' ? 'tab on' : 'tab'} onClick={() => setTab('model')}>
            Model
          </button>
          <button className={tab === 'skills' ? 'tab on' : 'tab'} onClick={() => setTab('skills')}>
            Skills & apps
          </button>
          <button className={tab === 'device' ? 'tab on' : 'tab'} onClick={() => setTab('device')}>
            Device
          </button>
          <button className={tab === 'safety' ? 'tab on' : 'tab'} onClick={() => setTab('safety')}>
            Safety
          </button>
        </div>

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

            <h3>Free keys — any one of these</h3>
            <p className="muted small">
              Put one line in <code>.env</code> next to <code>package.json</code>, then restart{' '}
              <code>npm run dev</code>. Nick picks it up automatically, keeps using recipes for known tasks,
              and only calls the model when it doesn't know the screen.
            </p>
            <table className="table">
              <tbody>
                <tr>
                  <td>
                    <code>GEMINI_API_KEY</code>
                  </td>
                  <td>
                    Google AI Studio, free tier, <strong>has vision</strong> (needed for camera + screen share)
                  </td>
                  <td>
                    <a href="https://aistudio.google.com/apikey" target="_blank" rel="noreferrer">
                      get it ↗
                    </a>
                  </td>
                </tr>
                <tr>
                  <td>
                    <code>GROQ_API_KEY</code>
                  </td>
                  <td>Groq free tier — fastest replies, no vision</td>
                  <td>
                    <a href="https://console.groq.com/keys" target="_blank" rel="noreferrer">
                      get it ↗
                    </a>
                  </td>
                </tr>
                <tr>
                  <td>
                    <code>OPENROUTER_API_KEY</code>
                  </td>
                  <td>
                    OpenRouter — use models ending in <code>:free</code>
                  </td>
                  <td>
                    <a href="https://openrouter.ai/keys" target="_blank" rel="noreferrer">
                      get it ↗
                    </a>
                  </td>
                </tr>
                <tr>
                  <td>
                    <code>OLLAMA_BASE_URL</code>
                  </td>
                  <td>Fully local, no key, nothing leaves your machine</td>
                  <td>
                    <a href="https://ollama.com/download" target="_blank" rel="noreferrer">
                      install ↗
                    </a>
                  </td>
                </tr>
              </tbody>
            </table>
            <pre className="code">{`# .env
GEMINI_API_KEY=your-key-here
# optional overrides
# GEMINI_MODEL=gemini-2.5-flash
# NICK_DISABLE_MODEL=1     # force recipes-only`}</pre>
            <p className="tiny muted">
              Nothing here is required to use the app. With no key, Nick still opens apps, posts, uploads,
              searches and browses using the recipes below — it just can't improvise.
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
