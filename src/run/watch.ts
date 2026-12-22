import type { Data } from '../compose/yaml.ts';
import type { RunId } from '../domain/identity.ts';
import type { RunRecord, RunStore } from './journal.ts';
import { closeSync, fstatSync, readSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { DiscoveryError } from '../errors.ts';
import { runId } from '../domain/identity.ts';
import { isData } from '../data.ts';
import { openRunStore } from '../store/index.ts';
import { failureCode } from './recovery.ts';
import { publicRun } from './query.ts';
import { eventLimit, openEvents } from './status.ts';
import { runVersion, scopedTree } from './store.ts';
import { usageWatch, type UsageSample } from './usage-watch.ts';

/** One run as the stream reports it. Fields are listed here one by one, so a new summary field stays private. */
export interface RunView {
  readonly id: RunId; readonly generation: string; readonly tree: string; readonly revision: string | null;
  readonly status: RunRecord['status']; readonly reason: string | null;
  readonly createdAt: number; readonly expiresAt: number | null;
  readonly workloads: Data; readonly endpoints: Data; readonly listeners: Data;
  readonly cleanup: { readonly pending: boolean; readonly resources: number; readonly processes: number };
}
export type GapReason = 'EVENTS_RESET' | 'EVENTS_TRUNCATED' | 'EVENTS_INVALID' | 'RUN_MISSING' | 'RUN_REPLACED' | 'RUN_RECORD_INVALID';
type Change =
  | { type: 'snapshot'; store: string | null; resumed: boolean; runs: RunView[] }
  | { type: 'run'; run: RunView }
  | { type: 'event'; run: RunId; event: Data }
  | { type: 'gap'; run: string; reason: GapReason }
  | UsageSample
  | { type: 'heartbeat' };
/** Every line carries the cursor that resumes the stream just after it. */
export type WatchLine = Change & { version: 1; sequence: number; at: string; cursor: string };

interface Pending { change: Change; sent?: () => void }
interface Position { generation: string; offset: number }
interface Cursor { store: string | null; sequence: number; at: number; runs: Map<string, Position> }
interface Tracked extends Position {
  record: RunRecord; stamp: string; view: string; settled: boolean; truncated: boolean; invalid: boolean;
}
export interface WatchOptions {
  store: string; tree?: string; all?: boolean; since?: string | undefined; signal?: AbortSignal | undefined;
  write(line: string): void; clock?: () => number; mayBeAbsent?: boolean; pollMs?: number; heartbeatMs?: number;
  /** Asks each live run what it uses this often. Without it, no run is asked. */
  usageMs?: number | undefined;
  /** Whether the reader has fallen behind. Samples wait for it, and only the newest is kept. */
  behind?: () => boolean;
}

const cursorLimit = 128 * 1024;
// A run this new is always named in the cursor. A run the cursor does not name is then either older and
// finished, or was created after the cursor was issued.
const recent = 60_000;
const ended = ({ status }: Pick<RunRecord, 'status'>): boolean => status === 'stopped' || status === 'failed';
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const invalidCursor = () => new DiscoveryError('WATCH_CURSOR', 'The cursor is invalid or belongs to another run store. Connect without --since.');

function encodeCursor({ store, sequence, at, runs }: Cursor): string {
  const rows = [...runs].map(([id, { generation, offset }]) => [id, generation, offset]);
  return Buffer.from(JSON.stringify([runVersion, store, sequence, at, rows])).toString('base64url');
}

function decodeCursor(text: string): Cursor {
  if (text.length > cursorLimit) throw invalidCursor();
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
  } catch {
    throw invalidCursor();
  }
  if (!Array.isArray(value) || value.length !== 5) throw invalidCursor();
  const fields: unknown[] = value;
  const [version, store, sequence, at, rows] = fields;
  if (version !== runVersion || (store !== null && typeof store !== 'string') || !count(sequence) || !count(at) || !Array.isArray(rows)) {
    throw invalidCursor();
  }
  const runs = new Map<string, Position>();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 3) throw invalidCursor();
    const position: unknown[] = row;
    const [id, generation, offset] = position;
    if (!runId.accepts(id) || typeof generation !== 'string' || !count(offset)) throw invalidCursor();
    runs.set(id, { generation, offset });
  }
  return { store, sequence, at, runs };
}

const dataOr = (value: unknown, fallback: Data): Data => (isData(value) && value !== undefined && value !== null ? value : fallback);

// Process IDs and container IDs stay out: the stream describes workloads and is no handle on them.
// Each start of a workload has a new generation.
function workloadViews(value: unknown): Data {
  if (!value || typeof value !== 'object') return {};
  return Object.fromEntries(Object.entries(value).map(([id, item]: [string, unknown]) =>
    [id, { generation: item && typeof item === 'object' && 'generation' in item && typeof item.generation === 'string' ? item.generation : null }]));
}

function viewOf(record: RunRecord, now: number): RunView {
  const { status, reason } = publicRun(record, now);
  const evidence: unknown = record.summary?.['evidence'];
  const recorded = evidence && typeof evidence === 'object' && 'reason' in evidence && typeof evidence.reason === 'string' ? evidence.reason : null;
  const left = (items: readonly { state: string }[]) => items.filter(({ state }) => state !== 'removed').length;
  const resources = left(record.resources);
  const processes = left(record.processes);
  return {
    id: record.id, generation: record.generation, tree: record.tree, revision: record.revision ?? null,
    status, reason: reason ?? recorded, createdAt: record.createdAt, expiresAt: record.expiresAt,
    workloads: workloadViews(record.summary?.['workloads']),
    endpoints: dataOr(record.summary?.['endpoints'], []), listeners: dataOr(record.summary?.['listeners'], []),
    cleanup: { pending: status === 'stopping' || (ended(record) && resources + processes > 0), resources, processes },
  };
}

interface Appended { events: { event: Data; end: number }[]; offset: number; reset: boolean }
// Reads the whole lines after an offset. A partial last line is left for the next pass.
function readAppended(path: string, from: number): Appended {
  let fd: number;
  try {
    fd = openEvents(path);
  } catch (error) {
    // The run is recorded before its event file exists.
    if (failureCode(error) === 'RUN_EVENTS_UNAVAILABLE') return { events: [], offset: 0, reset: from > 0 };
    throw error;
  }
  try {
    const size = Math.min(fstatSync(fd).size, eventLimit);
    const reset = size < from;
    const start = reset ? 0 : from;
    const data = Buffer.alloc(size - start);
    const text = data.subarray(0, data.length ? readSync(fd, data, 0, data.length, start) : 0);
    const end = text.lastIndexOf(10) + 1;
    const events: Appended['events'] = [];
    for (let line = 0; line < end; line = text.indexOf(10, line) + 1) {
      const next = text.indexOf(10, line);
      try {
        const event: unknown = JSON.parse(text.toString('utf8', line, next));
        if (isData(event)) events.push({ event, end: start + next + 1 });
      } catch {
        // A line that is not JSON was never a whole event.
      }
    }
    return { events, offset: start + end, reset };
  } finally {
    closeSync(fd);
  }
}

/**
 * Follows every run of a store on one stream: a snapshot, then ordered changes. It reads the journals
 * and event files only. Event files keep what happened while no client was connected, so a cursor
 * needs just an offset into each one.
 */
export async function watchRuns({ store: path, tree: input, all = false, since, signal, write, clock = Date.now,
  mayBeAbsent = false, pollMs = 250, heartbeatMs = 15_000, usageMs, behind = () => false }: WatchOptions): Promise<void> {
  const tree = await scopedTree(input);
  const resume = since === undefined ? undefined : decodeCursor(since);
  const tracked = new Map<RunId, Tracked>();
  const refused = new Map<RunId, string>();
  let store: RunStore | undefined;
  let sequence = resume?.sequence ?? 0;
  let written = 0;

  // A cursor names only what was written. An event moves its run's offset as it leaves, so a client that
  // stops reading in the middle of a pass resumes at the next event.
  function emit({ change, sent }: Pending): void {
    sent?.();
    const now = clock();
    const runs = new Map([...tracked].filter(([, run]) => !run.settled || run.record.createdAt > now - recent));
    sequence += 1;
    const cursor = encodeCursor({ store: store?.id ?? null, sequence, at: now, runs });
    write(JSON.stringify({ version: runVersion, sequence, at: new Date(now).toISOString(), cursor, ...change } satisfies WatchLine));
    written = now;
  }

  // The first `up` creates the default store, so a client may connect before one exists.
  async function connect(): Promise<RunStore | undefined> {
    if (store?.id) return store;
    if (mayBeAbsent && await lstat(path).then(() => false, (error: unknown) => {
      if (failureCode(error) === 'ENOENT') return true;
      throw error;
    })) return undefined;
    return store = await openRunStore(path, { roots: all ? [] : [tree] });
  }

  // Loads a record when its file changed. One unreadable record is reported once and skipped.
  async function load(current: RunStore, id: RunId): Promise<{ record: RunRecord; stamp: string } | { problem: string } | undefined> {
    const stamp = await current.stamp(id);
    const known = tracked.get(id);
    if (stamp === null || refused.get(id) === stamp) return;
    if (known?.stamp === stamp) return { record: known.record, stamp };
    try {
      return { record: await current.read(id), stamp };
    } catch (error) {
      const code = failureCode(error);
      if (code === 'RUN_NOT_FOUND') return;
      if (code !== 'RUN_RECORD_INVALID') throw error;
      refused.set(id, stamp);
      return { problem: code };
    }
  }

  const gaps: Pending[] = [];
  // Where a run's events start on this connection. A client without a cursor gets the current state, and
  // only the events that follow it.
  function startOf(current: RunStore, record: RunRecord, first: boolean): number {
    const position = resume?.runs.get(record.id);
    if (position?.generation === record.generation) return position.offset;
    if (position) gaps.push({ change: { type: 'gap', run: record.id, reason: 'RUN_REPLACED' } });
    if (!first || position) return 0;
    if (resume && (!ended(record) || record.createdAt > resume.at - recent)) return 0;
    return readAppended(current.eventsPath(record.id), 0).offset;
  }

  async function pass(first: boolean): Promise<void> {
    const current = await connect();
    if (resume && resume.store !== null && current?.id !== resume.store) throw invalidCursor();
    const ids = current ? await current.ids() : [];
    const changes: Pending[] = [];
    for (const id of current ? ids : []) {
      const loaded = current && await load(current, id);
      if (!current || !loaded) continue;
      if ('problem' in loaded) {
        changes.push({ change: { type: 'gap', run: id, reason: 'RUN_RECORD_INVALID' } });
        continue;
      }
      const { record, stamp } = loaded;
      if (!all && record.tree !== tree) continue;
      const known = tracked.get(id);
      if (known?.settled && known.stamp === stamp) continue;
      const position = known ?? { generation: record.generation, offset: 0, truncated: false };
      let appended: Appended;
      let invalid = false;
      try {
        if (!known) position.offset = startOf(current, record, first);
        appended = readAppended(current.eventsPath(id), position.offset);
      } catch (error) {
        if (failureCode(error) !== 'RUN_LOG_INVALID') throw error;
        // The state still counts. The events wait until the file is private again.
        invalid = true;
        appended = { events: [], offset: position.offset, reset: false };
        if (!known?.invalid) changes.push({ change: { type: 'gap', run: id, reason: 'EVENTS_INVALID' } });
      }
      const next: Tracked = known ?? { record, stamp, view: '', settled: false, truncated: false, invalid: false, generation: record.generation, offset: position.offset };
      if (appended.reset) changes.push({ change: { type: 'gap', run: id, reason: 'EVENTS_RESET' }, sent: () => { next.offset = 0; } });
      let { truncated } = position;
      for (const { event, end } of appended.events) {
        const sent = () => { next.offset = end; };
        if (event && typeof event === 'object' && !Array.isArray(event) && event['type'] === 'truncated') {
          if (!truncated) changes.push({ change: { type: 'gap', run: id, reason: 'EVENTS_TRUNCATED' }, sent });
          truncated = true;
        } else changes.push({ change: { type: 'event', run: id, event }, sent });
      }
      const run = viewOf(record, clock());
      const view = JSON.stringify(run);
      if (!first && view !== known?.view) changes.push({ change: { type: 'run', run } });
      // A finished run settles once a pass brings nothing new. Only a changed journal reopens it.
      const settled = ended(record) && known?.stamp === stamp && !appended.events.length;
      tracked.set(id, Object.assign(next, { record, stamp, view, settled, truncated, invalid }));
    }
    if (first) {
      for (const id of resume?.runs.keys() ?? []) {
        if (!ids.some((known) => known === id)) gaps.push({ change: { type: 'gap', run: id, reason: 'RUN_MISSING' } });
      }
      const runs = [...tracked.values()].map(({ record }) => viewOf(record, clock()))
        .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
      changes.unshift({ change: { type: 'snapshot', store: current?.id ?? null, resumed: Boolean(resume), runs } });
    }
    for (const change of [...changes.splice(0, first ? 1 : 0), ...gaps.splice(0), ...changes]) emit(change);
  }

  const usage = usageMs === undefined ? undefined : usageWatch(usageMs);
  try {
    await pass(true);
    while (!signal?.aborted) {
      if (store) usage?.ask(store, [...tracked.values()].map(({ record }) => record), clock());
      await delay(pollMs, undefined, { signal }).catch(() => {});
      if (signal?.aborted) return;
      await pass(false);
      if (!behind()) for (const change of usage?.take() ?? []) emit({ change });
      if (clock() - written >= heartbeatMs) emit({ change: { type: 'heartbeat' } });
    }
  } finally {
    usage?.close();
  }
}
