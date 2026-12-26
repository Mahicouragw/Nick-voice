import { LANGS } from '../lang.ts';
import type { LiveFrame } from '../live.ts';

/**
 * The live bar.
 *
 * One row of switches that mean exactly what they say, plus a picture of what Nick is
 * looking at so nobody has to wonder whether the camera is on. Every button carries an
 * `aria-pressed` and a spoken label, because a control that only works with a finger is a
 * control half the people cannot use.
 */
export function LiveBar(props: {
  live: {
    on: boolean;
    camera: boolean;
    screen: boolean;
    mic: boolean;
    muted: boolean;
    voice: boolean;
    lang: string;
    heard: { text: string; lang: string; at: number } | null;
    error: string | null;
    busy: boolean;
    frame: LiveFrame | null;
    videoRef: React.RefObject<HTMLVideoElement | null>;
    startCamera: () => void;
    stopCamera: () => void;
    startScreen: () => void;
    stopScreen: () => void;
    startMic: () => void;
    stopMic: () => void;
    setMuted: (v: boolean) => void;
    setVoice: (v: boolean) => void;
    setLang: (v: any) => void;
    grab: () => LiveFrame | null;
    stop: () => void;
  };
  onDescribe: () => void;
}) {
  const { live } = props;

  const btn = (
    label: string,
    active: boolean,
    onClick: () => void,
    extra?: string,
    disabled = false,
  ) => (
    <button
      type="button"
      className={`live-btn${active ? ' is-on' : ''}${extra ? ` ${extra}` : ''}`}
      aria-pressed={active}
      aria-label={label}
      title={label}
      onClick={onClick}
      disabled={disabled}
    >
      {label}
    </button>
  );

  return (
    <section className="live" aria-label="Live mode">
      <div className="live-row">
        <span className={`live-dot${live.on ? ' is-on' : ''}`} aria-hidden="true" />
        <strong className="live-title">Live</strong>

        {live.camera
          ? btn('📷 Camera on', true, live.stopCamera)
          : btn('📷 Camera', false, live.startCamera)}

        {live.screen
          ? btn('🖥 Screen on', true, live.stopScreen)
          : btn('🖥 Screen', false, live.startScreen)}

        {live.mic && !live.muted
          ? btn('🎤 Microphone on', true, live.stopMic)
          : btn(live.mic ? '🔇 Muted' : '🎤 Microphone', live.mic, () => (live.mic ? live.setMuted(!live.muted) : live.startMic()))}

        {btn(live.muted ? '🔇 Mute' : '🔊 Sound', !live.muted, () => live.setMuted(!live.muted))}

        {btn(live.voice ? '🗣 Nick speaks' : '🤫 Nick silent', live.voice, () => live.setVoice(!live.voice))}

        {btn('👁 What do you see?', false, props.onDescribe, undefined, !(live.camera || live.screen))}

        {btn('⏹ Stop', false, live.stop, 'live-stop')}
      </div>

      <div className="live-row live-lower">
        <label className="live-lang">
          <span>Language</span>
          <select
            value={live.lang}
            onChange={(e) => live.setLang(e.target.value)}
            aria-label="Language Nick listens and answers in"
          >
            {LANGS.map((l) => (
              <option key={l.id} value={l.id}>
                {l.label}
              </option>
            ))}
          </select>
        </label>

        <span className="live-heard" aria-live="polite">
          {live.heard ? `“${live.heard.text}”` : live.mic ? 'listening…' : 'microphone off'}
        </span>

        {live.frame && (
          <span className="live-seen">
            Nick can see your {live.frame.source === 'screen' ? 'screen' : 'camera'}
          </span>
        )}
      </div>

      {(live.camera || live.screen) && (
        <video
          ref={live.videoRef as any}
          className="live-preview"
          muted
          playsInline
          aria-label={live.screen ? 'your shared screen' : 'your camera'}
        />
      )}

      {live.error && (
        <p className="live-error" role="status">
          {live.error}
        </p>
      )}
    </section>
  );
}
