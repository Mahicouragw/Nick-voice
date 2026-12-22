/**
 * "Watch me" — the camera and screen-share half of Skydive's "it can see".
 *
 * Two real capture paths, both using APIs the browser gives a web page:
 *   getUserMedia({video})   → the front camera
 *   getDisplayMedia()       → the whole screen, or one app window
 *
 * A frame is downscaled to ~640px, JPEG-compressed and sent to the server,
 * which asks a vision model what is in it. No frames are stored.
 */
import { useEffect, useRef, useState } from 'react';
import { lookAt } from '../api.ts';

type Mode = 'camera' | 'screen';

export function CameraPanel({ boot, onClose }: { boot: any; onClose: () => void }) {
  const [mode, setMode] = useState<Mode>('camera');
  const [on, setOn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [answer, setAnswer] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const video = useRef<HTMLVideoElement>(null);
  const stream = useRef<MediaStream | null>(null);

  const stop = () => {
    stream.current?.getTracks().forEach((t) => t.stop());
    stream.current = null;
    if (video.current) video.current.srcObject = null;
    setOn(false);
  };

  useEffect(() => stop, []);

  const start = async (m: Mode) => {
    stop();
    setError(null);
    setAnswer(null);
    try {
      const s =
        m === 'camera'
          ? await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: 1280 }, audio: false })
          : await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 4 }, audio: false });
      stream.current = s;
      if (video.current) {
        video.current.srcObject = s;
        await video.current.play().catch(() => {});
      }
      setMode(m);
      setOn(true);
    } catch (err) {
      setError(
        `${(err as Error).message}. On a phone, screen share needs Chrome and a tap on "Start now"; the camera needs an https page and permission.`,
      );
    }
  };

  const grab = (): string | null => {
    const v = video.current;
    if (!v || !v.videoWidth) return null;
    const max = 720;
    const scale = Math.min(1, max / Math.max(v.videoWidth, v.videoHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(v.videoWidth * scale);
    c.height = Math.round(v.videoHeight * scale);
    const ctx = c.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(v, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.72);
  };

  const look = async (prompt?: string) => {
    const frame = grab();
    if (!frame) {
      setError('No frame yet — start the camera first.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await lookAt(frame, prompt);
      setAnswer(res.text);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal wide" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h2>Watch</h2>
          <button className="ghost" onClick={onClose}>
            ✕
          </button>
        </div>
        <p className="muted small">
          Nick can look through your camera or your screen. Frames go to the vision model once, and are not
          written to disk. Turn it off when you're done — the light on your phone is the truth.
        </p>

        <div className="tabs">
          <button className={mode === 'camera' ? 'tab on' : 'tab'} onClick={() => void start('camera')}>
            Camera
          </button>
          <button className={mode === 'screen' ? 'tab on' : 'tab'} onClick={() => void start('screen')}>
            Share screen
          </button>
          {on && (
            <button className="tab danger" onClick={stop}>
              Stop
            </button>
          )}
        </div>

        <div className="cam-frame">
          <video ref={video} muted playsInline />
          {!on && <div className="cam-empty">nothing captured yet · {mode} is off</div>}
        </div>

        <div className="cam-actions">
          <button className="primary" disabled={!on || busy || !boot?.provider?.vision} onClick={() => void look()}>
            {busy ? 'looking…' : 'What do you see?'}
          </button>
          <button className="ghost" disabled={!on || busy || !boot?.provider?.vision} onClick={() => void look('Read any text in this image and tell me what it says.')}>
            Read the text
          </button>
          <button
            className="ghost"
            disabled={!on || busy || !boot?.provider?.vision}
            onClick={() => void look('Is anything in this image private or sensitive (a password, a card number, a face)? Answer in one sentence.')}
          >
            Anything private here?
          </button>
        </div>

        {!boot?.provider?.vision && (
          <p className="banner info">
            Seeing images needs a vision model. Add a free <strong>GEMINI_API_KEY</strong> (
            <a href="https://aistudio.google.com/apikey" target="_blank" rel="noreferrer">
              aistudio.google.com/apikey
            </a>
            ) to <code>.env</code> and restart.
          </p>
        )}
        {error && <p className="banner error">{error}</p>}
        {answer && (
          <div className="answer">
            <span className="tiny muted">Nick, looking:</span>
            <p>{answer}</p>
          </div>
        )}
      </div>
    </div>
  );
}
