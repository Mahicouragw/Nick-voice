/**
 * Turning a screen into words, twice:
 *   - screenDigest(): compact text for a model, token-budgeted
 *   - describeAction(): human-readable trace for the UI and the audit log
 */
import type { Action, Screen, Target, UiNode } from './types.ts';
import { APPS } from './appmap.ts';

export function screenDigest(s: Screen, budget = 2200): string {
  const head = `${s.title.toUpperCase()}  (${s.route}, ${s.app})${s.keyboard ? '  [keyboard open]' : ''}${s.banner ? `  · ${s.banner}` : ''}`;
  const lines: string[] = [head];
  let used = head.length;
  s.nodes.forEach((n, i) => {
    const flags = [
      n.clickable ? 'tap' : '',
      n.editable ? 'type' : '',
      n.selected ? 'SELECTED' : '',
      n.hint && n.hint !== 'filled' && n.hint !== 'empty' ? n.hint : '',
    ]
      .filter(Boolean)
      .join(',');
    const value = n.value ? ` = "${trunc(n.value, 40)}"` : '';
    const line = `[${i}] ${n.role} "${trunc(n.label, 60)}"${value}${flags ? ` (${flags})` : ''} @${Math.round(n.bounds.x + n.bounds.w / 2)},${Math.round(n.bounds.y + n.bounds.h / 2)}`;
    if (used + line.length > budget) {
      lines.push(`… ${s.nodes.length - i} more controls omitted`);
      return;
    }
    used += line.length + 1;
    lines.push(line);
  });
  return lines.join('\n');
}

export function trunc(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

export function describeTarget(t: Target): string {
  if ('nodeId' in t) return `#${t.nodeId}`;
  if ('label' in t) return `"${t.label}"`;
  return `(${Math.round(t.x)},${Math.round(t.y)})`;
}

/**
 * What a person calls the thing an action touched.
 *
 * `com.instagram.android` is an identifier, not a name: reading it aloud sounds like an
 * error message. Every spoken sentence and every line of the on-screen log goes through
 * these, so nothing internal is ever said out loud.
 */
export function prettyApp(app: string): string {
  const clean = String(app ?? '').trim();
  if (!clean) return 'the app';
  if (!clean.includes('.')) return clean;
  const known = APPS.find((k) => k.package === clean);
  if (known?.label) return known.label;
  const last = clean.split('.').filter(Boolean).pop() ?? clean;
  return last.replace(/[_-]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
}

/** `android.settings.WIFI_SETTINGS` → "wifi settings" */
export function prettyIntent(action: string): string {
  const clean = String(action ?? '')
    .replace(/^android\.(intent\.action|settings|provider\.action)\./i, '')
    .replace(/^com\.android\./i, '');
  return clean.toLowerCase().replace(/_+/g, ' ').trim();
}

/** a URL as a name: `https://www.youtube.com/results` → "youtube" */
export function prettyUrl(url: string): string {
  const host = String(url ?? '').replace(/^[a-z]+:\/\//i, '').split('/')[0].replace(/^www\./i, '');
  if (!host) return 'the link';
  // "youtube.com" is a name with a suffix, not three words: the tail is a domain ending
  const parts = host.split('.');
  const tail = parts[parts.length - 1];
  return (tail.length <= 3 ? parts.slice(0, -1) : parts).join(' ');
}

export function describeAction(a: Action): string {
  switch (a.verb) {
    case 'tap':
      return `tap ${describeTarget(a.target)}`;
    case 'long_press':
      return `long-press ${describeTarget(a.target)}`;
    case 'type':
      return `type "${trunc(a.text, 70)}"${a.target ? ` into ${describeTarget(a.target)}` : ''}`;
    case 'clear':
      return `clear text${a.target ? ` in ${describeTarget(a.target)}` : ''}`;
    case 'swipe':
      return `swipe (${Math.round(a.from.x)},${Math.round(a.from.y)}) → (${Math.round(a.to.x)},${Math.round(a.to.y)})`;
    case 'torch':
      return a.on ? 'torch on' : 'torch off';
    case 'volume':
      return `volume ${a.direction}`;
    case 'media':
      return `media ${a.control}`;
    case 'global':
      return a.name;
    case 'intent':
      // a settings screen or a deep link, described as a person would describe it
      return `${prettyIntent(a.action)}${a.data && !/^[a-z]+:\/\//i.test(a.data) ? ` ${a.data}` : ''}`;
    case 'scroll':
      return `scroll ${a.direction}${a.amount ? ` ${a.amount}px` : ''}`;
    case 'key':
      return `press ${a.key}`;
    case 'open_app':
      // Never a package name out loud. "open com.instagram.android" was being read to the
      // person by the completion sentence, which sounds like a crash, not an answer.
      return `open ${prettyApp(a.app)}`;
    case 'deep_link':
      return `open ${prettyUrl(a.url)}`;
    case 'call':
      return `dial ${a.number}`;
    case 'select':
      return `select ${describeTarget(a.target)}`;
    case 'wait':
      return `wait ${a.ms}ms`;
    case 'screenshot':
      return 'look at the screen';
    case 'look':
      return `look${a.note ? ` (${a.note})` : ''}`;
    case 'camera':
      return `look through the camera${a.note ? ` (${a.note})` : ''}`;
    case 'spotlight':
      return `point at ${a.target ? describeTarget(a.target) : 'the screen'}${a.text ? ` — "${a.text}"` : ''}`;
    case 'confirm':
      return `ask for confirmation: ${a.reason}`;
    case 'cancel':
      return `stop: ${a.reason}`;
    case 'hangup':
      return 'end the session';
    case 'say':
      return `say "${trunc(a.text, 90)}"`;
    case 'tool':
      return `${a.name}${Object.keys(a.args).length ? ` ${JSON.stringify(a.args).slice(0, 90)}` : ''}`;
  }
}

/** Cheap representation for change detection + recipe keys. */
export function screenSignature(s: Screen): string {
  return `${s.route}|${s.nodes
    .filter((n) => n.clickable || n.editable)
    .map((n: UiNode) => n.label.toLowerCase())
    .join(',')}`;
}

export function prettyAction(a: Action): string {
  return describeAction(a).replace(/\b\w/g, (c) => c.toUpperCase());
}
