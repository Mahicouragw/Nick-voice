import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Voice, the way Skydive does it: on, listening, and interruptible.
 *
 * Recognition is continuous with auto-restart (browsers stop it after a pause),
 * and final sentences fire a callback immediately so the agent can start before
 * you finish thinking. Speaking is a separate toggle so you can go silent in a
 * meeting and keep typing.
 */
export function useVoice(onFinal: (text: string) => void) {
  const [listening, setListening] = useState(false);
  const [speaking, setSpeaking] = useState(true);
  const [interim, setInterim] = useState('');
  const [supported, setSupported] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const recRef = useRef<any>(null);
  const wantRef = useRef(false);
  const finalRef = useRef(onFinal);
  finalRef.current = onFinal;

  useEffect(() => {
    const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    setSupported(!!SR);
  }, []);

  const start = useCallback(() => {
    const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SR) {
      setError('This browser has no speech recognition. Chrome on Android does; Safari is patchy.');
      return;
    }
    if (recRef.current) return;
    const rec = new SR();
    rec.lang = navigator.language || 'en-IN';
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    rec.onresult = (e: any) => {
      let interimText = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) {
          const text = String(r[0].transcript).trim();
          setInterim('');
          if (text) finalRef.current(text);
        } else {
          interimText += r[0].transcript;
        }
      }
      if (interimText) setInterim(interimText);
    };
    rec.onerror = (e: any) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
        setError('Microphone permission was blocked. Allow it in the browser, then tap the mic again.');
        wantRef.current = false;
        setListening(false);
        recRef.current = null;
      } else if (e.error === 'no-speech') {
        /* normal, ignore */
      } else {
        setError(`speech: ${e.error}`);
      }
    };
    rec.onend = () => {
      recRef.current = null;
      if (wantRef.current) {
        try {
          rec.start();
          recRef.current = rec;
        } catch {
          setListening(false);
        }
      }
    };
    try {
      rec.start();
      recRef.current = rec;
      wantRef.current = true;
      setListening(true);
      setError(null);
    } catch (err) {
      setError(`could not start: ${(err as Error).message}`);
    }
  }, []);

  const stop = useCallback(() => {
    wantRef.current = false;
    setListening(false);
    setInterim('');
    try {
      recRef.current?.stop();
    } catch {
      /* ignore */
    }
    recRef.current = null;
  }, []);

  const speak = useCallback(
    (text: string) => {
      if (!speaking || !text || typeof window === 'undefined' || !window.speechSynthesis) return;
      // don't talk over the user
      if (wantRef.current) return;
      const u = new SpeechSynthesisUtterance(text.replace(/[•▪]/g, '').slice(0, 600));
      u.rate = 1.03;
      u.pitch = 1;
      const v = window.speechSynthesis.getVoices().find((x) => /en-IN|en-GB|en-US/.test(x.lang));
      if (v) u.voice = v;
      window.speechSynthesis.speak(u);
    },
    [speaking],
  );

  const shutUp = useCallback(() => {
    window.speechSynthesis?.cancel();
  }, []);

  useEffect(() => () => stop(), [stop]);

  return { listening, speaking, setSpeaking, interim, supported, error, start, stop, speak, shutUp };
}
