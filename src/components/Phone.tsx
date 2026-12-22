import { useEffect, useRef, useState } from 'react';
import type { Screen } from '../../shared/types.ts';
import { VIEWPORT } from '../../shared/types.ts';

/**
 * The phone. Every control is a box at real coordinates, so what you see is
 * exactly what the agent sees — the same node list, not a look-alike drawing.
 * Watching it is the whole point: you should be able to catch a wrong tap
 * before it turns into a sent message.
 */
export function Phone({
  screen,
  scaleTo,
  glow,
}: {
  screen: Screen | null;
  scaleTo?: number;
  glow?: boolean;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);

  useEffect(() => {
    const measure = () => {
      const el = wrap.current;
      if (!el) return;
      const w = el.clientWidth || VIEWPORT.w;
      // the caption sits under the bezel, so leave room for it
      const h = Math.max(el.clientHeight - 34, 200);
      const fitted = Math.min(w / VIEWPORT.w, h / VIEWPORT.h);
      setScale(Math.max(0.35, Math.min(fitted, scaleTo ?? 1)));
    };
    measure();
    const ro = new ResizeObserver(measure);
    if (wrap.current) ro.observe(wrap.current);
    return () => ro.disconnect();
  }, [scaleTo]);

  return (
    <div ref={wrap} className={`phone-wrap ${glow ? 'glowing' : ''}`}>
      <div className="phone-bezel">
        <div
          className="phone-inner"
          style={{ width: VIEWPORT.w * scale, height: VIEWPORT.h * scale }}
        >
          <div
            className="phone-screen"
            style={{
              width: VIEWPORT.w,
              height: VIEWPORT.h,
              transform: `scale(${scale})`,
              transformOrigin: 'top left',
            }}
          >
            {!screen && <div className="phone-empty">connecting…</div>}
            {screen?.nodes.map((n) => {
              const { x, y, w, h } = n.bounds;
              const cls = [
                'ui',
                `ui-${n.role}`,
                n.clickable ? 'ui-clickable' : '',
                n.selected ? 'ui-selected' : '',
                n.role === 'input' && n.value ? 'ui-filled' : '',
              ]
                .filter(Boolean)
                .join(' ');
              const style = { left: x, top: y, width: w, height: h };
              if (n.role === 'image' || n.role === 'video') {
                return (
                  <div key={n.id} className={cls} style={style} title={n.label}>
                    <span className="ui-media-label">
                      {n.role === 'video' ? '▶' : '▣'} {n.label}
                    </span>
                    {n.selected && <span className="ui-check">✓</span>}
                  </div>
                );
              }
              if (n.role === 'switch') {
                return (
                  <div key={n.id} className={cls} style={style} title={n.label}>
                    <span className="ui-switch-label">{n.label}</span>
                    <span className={`ui-toggle ${n.selected ? 'on' : ''}`}>
                      <i />
                    </span>
                  </div>
                );
              }
              if (n.role === 'cell') {
                return (
                  <div key={n.id} className={cls} style={style} title={n.label}>
                    {n.hint === 'filled' ? n.label : ''}
                  </div>
                );
              }
              return (
                <div key={n.id} className={cls} style={style} title={`${n.role}: ${n.label}`}>
                  {n.role === 'input' && !n.value ? (
                    <span className="ui-placeholder">{n.label}</span>
                  ) : (
                    <span className="ui-label">{n.value || n.label}</span>
                  )}
                </div>
              );
            })}
            {screen?.spotlight && (
              <div
                className="spot"
                style={{ left: screen.spotlight.x, top: screen.spotlight.y }}
                aria-hidden
              >
                <span className="spot-ring" />
                <span className="spot-dot" />
                {screen.spotlight.text && <span className="spot-text">{screen.spotlight.text}</span>}
              </div>
            )}
            {screen?.keyboard && <div className="phone-keyboard" aria-hidden />}
            {screen?.banner && <div className="phone-toast">{screen.banner}</div>}
          </div>
        </div>
      </div>
      {screen && (
        <div className="phone-caption">
          <span className="dot" /> {screen.title}
          <span className="muted"> · {screen.nodes.length} controls</span>
        </div>
      )}
    </div>
  );
}
