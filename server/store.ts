/**
 * Persistence.
 *
 * Default is a local JSON file so the app runs with zero setup. If
 * SUPABASE_URL + SUPABASE_SERVICE_KEY (or SUPABASE_ANON_KEY) are set, runs,
 * actions and memories go to Postgres instead — see supabase/migrations.
 *
 * Everything is best-effort: a storage failure must never break a run.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AuditEntry } from '../shared/types.ts';

export interface RunRow {
  session_id: string;
  goal: string;
  ok: boolean;
  steps: number;
  stopped: string | null;
  planner: string;
  started_at: string;
  finished_at: string;
}

export interface PublishedRow {
  session_id: string;
  platform: string;
  title: string;
  live: boolean;
  detail: string;
  at: string;
}

export interface Store {
  kind: string;
  logRun(row: RunRow): Promise<void>;
  logActions(sessionId: string, entries: AuditEntry[]): Promise<void>;
  remember(sessionId: string, text: string): Promise<void>;
  memories(sessionId: string): Promise<string[]>;
  logPublish(row: PublishedRow): Promise<void>;
}

const DATA = path.resolve('.data');

class JsonStore implements Store {
  kind = 'local-json';
  private file = path.join(DATA, 'store.json');
  constructor(private seedMemories: (sid: string) => string[]) {}

  private async read(): Promise<any> {
    try {
      return JSON.parse(await readFile(this.file, 'utf8'));
    } catch {
      return { runs: [], actions: [], memories: {}, published: [] };
    }
  }
  private async write(db: any) {
    await mkdir(DATA, { recursive: true });
    await writeFile(this.file, JSON.stringify(db, null, 2).slice(0, 4_000_000), 'utf8');
  }

  async logRun(row: RunRow) {
    const db = await this.read();
    db.runs.push(row);
    db.runs = db.runs.slice(-500);
    await this.write(db);
  }
  async logActions(sessionId: string, entries: AuditEntry[]) {
    const db = await this.read();
    db.actions.push(...entries.map((e) => ({ session_id: sessionId, ...e })));
    db.actions = db.actions.slice(-5000);
    await this.write(db);
  }
  async remember(sessionId: string, text: string) {
    const db = await this.read();
    db.memories[sessionId] = [...(db.memories[sessionId] ?? []), text].slice(-200);
    await this.write(db);
  }
  async memories(sessionId: string) {
    const db = await this.read();
    return db.memories[sessionId] ?? this.seedMemories(sessionId);
  }
  async logPublish(row: PublishedRow) {
    const db = await this.read();
    db.published.push(row);
    db.published = db.published.slice(-200);
    await this.write(db);
  }
}

class SupabaseStore implements Store {
  kind = 'supabase';
  /** sessions we have already upserted this process, so we don't re-write per row */
  private known = new Set<string>();
  constructor(private url: string, private key: string) {}

  /** nick_runs/nick_actions reference nick_sessions — create it or the write is lost. */
  private async ensureSession(sessionId: string) {
    if (this.known.has(sessionId)) return;
    await this.post(
      'nick_sessions',
      { id: sessionId, label: 'browser session', device_mode: 'sim', last_seen_at: new Date().toISOString() },
      'resolution=merge-duplicates',
    );
    this.known.add(sessionId);
  }

  private async post(table: string, body: unknown, prefer = 'return=minimal') {
    const res = await fetch(`${this.url}/rest/v1/${table}`, {
      method: 'POST',
      headers: {
        apikey: this.key,
        authorization: `Bearer ${this.key}`,
        'content-type': 'application/json',
        prefer,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`${table} ${res.status} ${(await res.text()).slice(0, 200)}`);
  }

  async logRun(row: RunRow) {
    await this.ensureSession(row.session_id);
    await this.post('nick_runs', row);
  }
  async logActions(sessionId: string, entries: AuditEntry[]) {
    if (!entries.length) return;
    await this.ensureSession(sessionId);
    await this.post(
      'nick_actions',
      entries.map((e) => ({ session_id: sessionId, verb: e.verb, detail: e.detail, ok: e.ok, note: e.note, screen_hash: e.screenHash, at: new Date(e.at).toISOString() })),
    );
  }
  async remember(sessionId: string, text: string) {
    await this.ensureSession(sessionId);
    await this.post('nick_memories', { session_id: sessionId, text });
  }
  async memories(sessionId: string) {
    const res = await fetch(
      `${this.url}/rest/v1/nick_memories?session_id=eq.${encodeURIComponent(sessionId)}&select=text&order=created_at.desc&limit=50`,
      { headers: { apikey: this.key, authorization: `Bearer ${this.key}` }, signal: AbortSignal.timeout(8000) },
    );
    if (!res.ok) throw new Error(`memories ${res.status}`);
    const rows = (await res.json()) as { text: string }[];
    return rows.map((r) => r.text).reverse();
  }
  async logPublish(row: PublishedRow) {
    await this.ensureSession(row.session_id);
    await this.post('nick_publishes', row);
  }
}

export function makeStore(seed: (sid: string) => string[] = () => []): Store {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_ANON_KEY;
  if (url && key) return new SupabaseStore(url.replace(/\/+$/, ''), key);
  return new JsonStore(seed);
}
