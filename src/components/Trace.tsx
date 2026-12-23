import { useEffect, useRef } from 'react';
import type { StreamEvent } from '../api.ts';
import { DEV } from '../clean.ts';

const ICON: Record<string, string> = {
  user: '🗣',
  assistant: '◆',
  action: '▸',
  observation: '·',
  thought: '⌁',
  tool: '⚙',
  error: '!',
  done: '■',
  meta: '◇',
};

export function Trace({ events }: { events: StreamEvent[] }) {
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    end.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [events.length]);

  return (
    <div className="trace">
      {events.length === 0 && (
        <div className="trace-empty">
          <p>
            <strong>Say or type something.</strong> Nick plans it, taps through the phone on the left, and
            stops to ask before anything is posted, sent or paid.
          </p>
          {DEV && (
            <p className="muted small">
              Everything below is the real loop: each row is one decision and one action, in order.
            </p>
          )}
        </div>
      )}
      {events.map((e, i) => {
        if (e.type === 'screen') return null;
        if (e.type === 'user') {
          return (
            <div key={i} className="row row-user">
              <span className="row-text">{e.text}</span>
            </div>
          );
        }
        if (e.type === 'assistant') {
          return (
            <div key={i} className="row row-assistant">
              <span className="row-icon">{ICON.assistant}</span>
              <span className="row-text">{e.text}</span>
            </div>
          );
        }
        // the action rows are the telemetry of the loop — every verb, its target,
        // its coordinates. They belong in front of whoever is debugging it.
        if (e.type === 'action') {
          if (!DEV) return null;
          return (
            <div key={i} className="row row-action">
              <span className="row-icon">{ICON.action}</span>
              <code>{e.text}</code>
            </div>
          );
        }
        if (e.type === 'observation') {
          const ok = e.observation?.ok;
          // when the device attached a picture, show the thing the agent saw —
          // "I looked at your camera" is only believable if you can see it too
          const frame = e.observation?.frame;
          return (
            <div key={i} className={`row row-obs ${ok ? 'ok' : 'bad'}`}>
              <span className="row-icon">{ok ? '✓' : '✗'}</span>
              <span className="row-text">
                {e.observation?.note ?? e.text}
                {frame && (
                  <img
                    className="row-frame"
                    src={frame}
                    alt={e.observation?.frameSource === 'camera' ? 'what the camera saw' : 'what the screen showed'}
                  />
                )}
              </span>
            </div>
          );
        }
        if (e.type === 'error') {
          return (
            <div key={i} className="row row-error">
              <span className="row-icon">{ICON.error}</span>
              <span className="row-text">{e.text}</span>
            </div>
          );
        }
        if (e.type === 'thought' || e.type === 'tool' || e.type === 'meta') {
          if (!DEV) return null;
          return (
            <div key={i} className="row row-dim">
              <span className="row-icon">{ICON[e.type]}</span>
              <span className="row-text">{e.text ?? e.data?.planner}</span>
            </div>
          );
        }
        if (e.type === 'done') {
          return (
            <div key={i} className="row row-done">
              <span>{e.text === 'done' ? '— finished —' : `— ${e.text} —`}</span>
            </div>
          );
        }
        return null;
      })}
      <div ref={end} />
    </div>
  );
}
