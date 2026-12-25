/**
 * Core types for Nick — a Skydive-style agent for phones.
 *
 * The important design decision: a phone screen is described by TWO channels.
 *   1. structure — a flat, indexed list of UI nodes (from Android's
 *      AccessibilityNodeInfo tree on a real device, from the simulator here)
 *   2. vision   — a picture, downscaled
 *
 * Structure is exact and cheap, so almost every tap is resolved from it.
 * Vision is the fallback when structure is missing or ambiguous. That split is
 * why a small model (or no model at all) can drive the phone.
 */

export const VIEWPORT = { w: 400, h: 860 } as const;

export type NodeRole =
  | 'button'
  | 'text'
  | 'input'
  | 'image'
  | 'icon'
  | 'tab'
  | 'switch'
  | 'slider'
  | 'item'
  | 'header'
  | 'video'
  | 'cell';

export interface Bounds {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface UiNode {
  id: string;
  role: NodeRole;
  label: string;
  bounds: Bounds;
  value?: string;
  hint?: string;
  clickable?: boolean;
  editable?: boolean;
  selected?: boolean;
  /** simulator-only: what this node does when tapped. Never sent to a model. */
  onTap?: string;
}

export interface Screen {
  /** android package id, e.g. com.google.android.youtube */
  app: string;
  /** route inside the app, e.g. youtube.search */
  route: string;
  title: string;
  nodes: UiNode[];
  keyboard?: boolean;
  /** anything the agent should know but can't see, e.g. a toast */
  banner?: string;
  /**
   * Skydive draws on your screen instead of acting. On a phone the same idea is
   * a spotlight: a ring around one control plus a line of text. It is how guide
   * mode teaches without touching anything.
   */
  spotlight?: { x: number; y: number; text: string } | null;
}

export type Target =
  | { nodeId: string }
  /** case-insensitive substring match on label, optionally filtered by role */
  | { label: string; role?: NodeRole; nth?: number }
  | { x: number; y: number };

export type ToolName =
  | 'browse'
  | 'remember'
  | 'recall'
  | 'media_list'
  | 'media_export'
  | 'publish'
  | 'screenshot_desc';

export type Action =
  | { verb: 'tap'; target: Target }
  | { verb: 'long_press'; target: Target }
  | { verb: 'type'; text: string; target?: Target }
  | { verb: 'clear'; target?: Target }
  | { verb: 'swipe'; from: { x: number; y: number }; to: { x: number; y: number }; durationMs?: number }
  | { verb: 'scroll'; direction: 'up' | 'down' | 'left' | 'right'; amount?: number }
  /**
   * Any Android intent, by name. Alarms, timers, settings pages, calendar entries and
   * navigation all come through here, so a new one is a recipe rather than a release.
   */
  | { verb: 'torch'; on: boolean }
  | { verb: 'volume'; direction: 'up' | 'down' | 'mute' | 'unmute' | 'max' }
  | { verb: 'media'; control: 'play' | 'pause' | 'toggle' | 'next' | 'previous' | 'stop' }
  | { verb: 'global'; name: 'notifications' | 'quicksettings' | 'screenshot' | 'lock' | 'power' | 'recents' }
  | {
      verb: 'intent';
      action: string;
      data?: string;
      type?: string;
      package?: string;
      extras?: Record<string, string | number | boolean>;
    }
  | { verb: 'key'; key: 'back' | 'home' | 'recents' | 'enter' | 'tab' }
  | { verb: 'open_app'; app: string }
  | { verb: 'deep_link'; url: string }
  /**
   * Dial a number. `tel:` in the dialer when the phone has no call permission —
   * the green button stays a human decision either way.
   */
  | { verb: 'call'; number: string }
  | { verb: 'select'; target: Target }
  | { verb: 'wait'; ms: number; reason?: string }
  | { verb: 'screenshot' }
  | { verb: 'look'; note?: string }
  /** take one picture with the selfie camera — the agent can then see the person */
  | { verb: 'camera'; note?: string }
  | { verb: 'spotlight'; target?: Target; text?: string }
  | { verb: 'confirm'; reason: string }
  | { verb: 'cancel'; reason: string }
  | { verb: 'hangup' }
  | { verb: 'say'; text: string }
  | { verb: 'tool'; name: ToolName; args: Record<string, unknown> };

export type Verb = Action['verb'];

export interface PendingConfirm {
  id: string;
  reason: string;
  screenTitle: string;
  /** what the agent is about to do — shown verbatim to the human */
  detail: string;
}

export interface Observation {
  ok: boolean;
  note: string;
  screen: Screen;
  screenHash: string;
  changed: boolean;
  awaitingConfirm?: PendingConfirm;
  /** set when the device refused for a safety reason (banking app, etc.) */
  blocked?: string;
  /**
   * A JPEG data URL the device attached to this observation — its screen, or
   * its camera. Only present when the action asked to look, because a frame
   * costs a vision call.
   */
  frame?: string;
  frameSource?: 'screen' | 'camera';
}

export interface MediaFile {
  id: string;
  name: string;
  kind: 'photo' | 'video';
  durationSec?: number;
  width: number;
  height: number;
  createdAt: number;
  /** local path on the device, filled in by the real bridge */
  uri?: string;
}

export interface Device {
  observe(): Screen;
  execute(action: Action): Promise<Observation>;
  state(): unknown;
}

export interface AuditEntry {
  at: number;
  verb: Verb;
  detail: string;
  ok: boolean;
  note: string;
  screenHash: string;
  recipe?: string;
  /** did the screen move? — an accepted tap that changes nothing is not progress */
  changed?: boolean;
}

export interface AgentEvent {
  type:
    | 'user'
    | 'assistant'
    | 'thought'
    | 'action'
    | 'observation'
    | 'confirm'
    | 'error'
    | 'done'
    | 'screen'
    | 'tool';
  text?: string;
  action?: Action;
  observation?: Observation;
  confirm?: PendingConfirm;
  screen?: Screen;
  data?: unknown;
  at: number;
}
