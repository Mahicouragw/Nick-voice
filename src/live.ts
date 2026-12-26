import { useCallback, useEffect, useRef, useState } from 'react';
import { detectLang, nextListenLang, type Lang } from './lang.ts';

/**
 * Live mode: the whole of Nick, on one bar.
 *
 * Everything a live conversation needs is a stream, so this hook owns the streams and
 * nothing else: the camera, the screen share, the microphone, and the speaker. The parts
 * that matter are the honest ones —
 *
 *  - **the microphone is the browser's**, and the language it listens in is the language
 *    that was actually spoken last, not the browser's own locale (which is the bug that made
 *    "Auto" mean "English only");
 *  - **the screen is a real `getDisplayMedia` capture**, so "what is on my screen?" is
 *    answered from a picture rather than from a guess;
 *  - **mute means mute** — the recogniser keeps running so the bar does not flicker, and the
 *    words are dropped before they reach the agent;
 *  - **stop releases every track**, because a camera light left on is a betrayal of trust,
 *    not a bug.
 */

export interface LiveFrame {
  dataUrl: string;
  source: 'camera' | 'screen';
  at: number;
}

interface Options {
  onCommand: (text: string) => void;
  /** called with what Nick should say out loud; the bar decides whether to speak */
  onSpeak?: (text: string) => void;
}

export function useLive({ onCommand, onSpeak }: Options) {
  const [on, setOn] = useState(false);
  const [camera, setCamera] = useState(false);
  const [screen, setScreen] = useState(false);
  const [mic, setMic] = useState(false);
  const [muted, setMuted] = useState(false);
  const [voice, setVoice] = useState(true);
  const [lang, setLang] = useState<Lang>('auto');
  const [heard, setHeard] = useState<{ text: string; lang: string; at: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [frame, setFrame] = useState<LiveFrame | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const camStream = useRef<MediaStream | null>(null);
  const screenStream = useRef<MediaStream | null>(null);
  const recRef = useRef<any>(null);
  const wantMic = useRef(false);
  const mutedRef = useRef(false);
  const langRef = useRef<Lang>('auto');
  const lastHeard = useRef<string | null>(null);
  const turns = useRef(0);
  const voiceRef = useRef(true);
  const onCommandRef = useRef(onCommand);
  const onSpeakRef = useRef(onSpeak);
  const frameRef = useRef<LiveFrame | null>(null);

  onCommandRef.current = onCommand;
  onSpeakRef.current = onSpeak;
  mutedRef.current = muted;
  langRef.current = lang;
  voiceRef.current = voice;
  frameRef.current = frame;

  /* ------------------------------------------------------------- the camera */

  const stopCamera = useCallback(() => {
    camStream.current?.getTracks().forEach((t) => t.stop());
    camStream.current = null;
    setCamera(false);
    if (videoRef.current && !screenStream.current) videoRef.current.srcObject = null;
  }, []);

  const startCamera = useCallback(async () => {
    setError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
        audio: false,
      });
      camStream.current = stream;
      setCamera(true);
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play().catch(() => {});
      }
    } catch (err) {
      setError(
        `the camera did not open: ${(err as Error).message}. Allow it in the browser's site settings.`,
      );
    }
  }, []);

  /* ------------------------------------------------------------- the screen */

  const stopScreen = useCallback(() => {
    screenStream.current?.getTracks().forEach((t) => t.stop());
    screenStream.current = null;
    setScreen(false);
    if (videoRef.current && !camStream.current) videoRef.current.srcObject = null;
  }, []);

  const startScreen = useCallback(async () => {
    setError(null);
    try {
      const stream = await (navigator.mediaDevices as any).getDisplayMedia({
        video: { frameRate: { ideal: 5 } },
        audio: false,
      });
      screenStream.current = stream;
      setScreen(true);
      // the browser's own "stop sharing" bar must be honoured too
      stream.getVideoTracks()[0].addEventListener('ended', () => stopScreen());
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play().catch(() => {});
      }
    } catch (err) {
      setError(`screen sharing was cancelled or blocked: ${(err as Error).message}`);
    }
  }, [stopScreen]);

  /* --------------------------------------------------------------- the ears */

  const stopMic = useCallback(() => {
    wantMic.current = false;
    try {
      recRef.current?.stop();
    } catch {
      /* already gone */
    }
    recRef.current = null;
    setMic(false);
  }, []);

  const startMic = useCallback(() => {
    const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SR) {
      setError('this browser has no speech recognition — Chrome or Edge on Android does');
      return;
    }
    if (recRef.current) return;
    const rec = new SR();
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    rec.lang = nextListenLang(langRef.current, lastHeard.current, turns.current);
    rec.onresult = (e: any) => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) {
          const text = String(r[0].transcript).trim();
          if (!text) continue;
          const heardLang = detectLang(text);
          lastHeard.current = heardLang;
          turns.current++;
          setHeard({ text, lang: heardLang, at: Date.now() });
          if (mutedRef.current) continue;
          onCommandRef.current(text);
        } else {
          interim += r[0].transcript;
        }
      }
      if (interim) setHeard({ text: interim, lang: rec.lang, at: Date.now() });
    };
    rec.onerror = (e: any) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
        setError('the microphone is blocked. Allow it in the browser, then tap the mic again.');
        wantMic.current = false;
        setMic(false);
        recRef.current = null;
      } else if (e.error === 'no-speech') {
        // a quiet room is not a failure; the rotation below is what keeps it useful
        turns.current++;
        if (!lastHeard.current) {
          try {
            rec.lang = nextListenLang(langRef.current, lastHeard.current, turns.current);
          } catch {
            /* ignore */
          }
        }
      } else {
        setError(`speech: ${e.error}`);
      }
    };
    rec.onend = () => {
      recRef.current = null;
      if (!wantMic.current) return;
      try {
        // in Auto, listen in the language that was last understood
        rec.lang = nextListenLang(langRef.current, lastHeard.current, turns.current);
        rec.start();
        recRef.current = rec;
      } catch {
        setMic(false);
      }
    };
    try {
      rec.start();
      recRef.current = rec;
      wantMic.current = true;
      setMic(true);
      setError(null);
    } catch (err) {
      setError(`could not start the microphone: ${(err as Error).message}`);
    }
  }, []);

  /* --------------------------------------------------------------- pictures */

  const grab = useCallback((): LiveFrame | null => {
    const video = videoRef.current;
    if (!video || !video.videoWidth || !video.videoHeight) return null;
    const w = 800;
    const h = Math.round((video.videoHeight / video.videoWidth) * w);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0, w, h);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.7);
    const shot: LiveFrame = {
      dataUrl,
      source: screenStream.current ? 'screen' : 'camera',
      at: Date.now(),
    };
    setFrame(shot);
    return shot;
  }, []);

  // a fresh frame every two seconds while something is being watched, so the bar shows what
  // Nick would see and the picture is never more than a moment old
  useEffect(() => {
    if (!on || (!camera && !screen)) return;
    const id = window.setInterval(() => grab(), 2000);
    return () => window.clearInterval(id);
  }, [on, camera, screen, grab]);

  /* ---------------------------------------------------------------- speaking */

  const say = useCallback((text: string) => {
    if (!voiceRef.current || !text || typeof window === 'undefined' || !window.speechSynthesis) return;
    const clean = text.replace(/[•▪*#`]/g, '').replace(/\s+/g, ' ').trim();
    if (!clean) return;
    const u = new SpeechSynthesisUtterance(clean.slice(0, 600));
    // the voice for the language of the sentence, not the browser's default
    const want = detectLang(clean);
    const voices = window.speechSynthesis.getVoices();
    const voice =
      voices.find((v) => v.lang.replace('_', '-') === want) ??
      voices.find((v) => v.lang.replace('_', '-').startsWith(want.slice(0, 2))) ??
      voices.find((v) => /^(te|hi|en)-/i.test(v.lang));
    if (voice) u.voice = voice;
    u.lang = voice?.lang ?? want;
    u.rate = 1.02;
    window.speechSynthesis.speak(u);
  }, []);

  /* ----------------------------------------------------------------- tears down */

  const stop = useCallback(() => {
    stopMic();
    stopCamera();
    stopScreen();
    window.speechSynthesis?.cancel();
    setOn(false);
    setFrame(null);
    setError(null);
  }, [stopMic, stopCamera, stopScreen]);

  const flip = useCallback(
    (next: boolean) => {
      setOn(next);
      if (!next) {
        stopMic();
        stopCamera();
        stopScreen();
        window.speechSynthesis?.cancel();
        setFrame(null);
      } else if (!recRef.current && !muted) {
        // the bar opens with the ears on: a live mode you have to arm twice is not live
        startMic();
      }
    },
    [muted, startMic, stopMic, stopCamera, stopScreen],
  );

  useEffect(() => () => stop(), [stop]);

  return {
    on,
    flip,
    stop,
    camera,
    screen,
    mic,
    muted,
    voice,
    lang,
    heard,
    error,
    busy,
    frame,
    videoRef,
    startCamera,
    stopCamera,
    startScreen,
    stopScreen,
    startMic,
    stopMic,
    setMuted,
    setVoice,
    setLang,
    setBusy,
    grab,
    say,
    onSpeak: onSpeakRef,
  };
}
