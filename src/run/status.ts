import type { RunRecord, RunStore } from './journal.ts';
import type { PublicRun } from './query.ts';
import type { Data } from '../compose/yaml.ts';
interface Selection { store: string; tree?: string; id?: string }
interface Selected { store: RunStore; record: RunRecord }
interface StatusRequest extends Selection { clock?: () => number }
interface Status { version: 1; id: string; live: boolean; run: PublicRun; supervisor?: Data }
interface Watch extends Selection { signal?: AbortSignal; write(line: string): void; pollMs?: number }
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { openRunStore } from '../store/index.ts';
import { callControl } from './control.ts';
import { RunError } from './errors.ts';
import { publicRun } from './query.ts';
import { runVersion, scopedTree, selectRun } from './store.ts';

export const eventLimit = 256 * 1024;
const statusTimeout = 2_000;
const ended = ({ status }: RunRecord) => ['stopped', 'failed'].includes(status);

async function select({ store: path, tree: input, id }: Selection): Promise<Selected> {
  const tree = await scopedTree(input);
  const store = await openRunStore(path, { roots: [tree] });
  return { store, record: await selectRun(store, tree, id) };
}

// The stored record, plus the answer of the run's supervisor when one is reachable and proven.
export async function readRunStatus({ clock = Date.now, ...options }: StatusRequest): Promise<Status> {
  const { store, record } = await select(options);
  let supervisor;
  if (record.managed && !ended(record)) {
    try {
      const { statusCode, result } = await callControl(store, record, 'status', statusTimeout);
      if (statusCode === 200 && typeof result['status'] === 'object') supervisor = result['status'];
    } catch {
      // No supervisor answered. The stored record stands alone.
    }
  }
  const run = publicRun(record, clock());
  return { version: runVersion, id: record.id, live: Boolean(supervisor), run, ...(supervisor && { supervisor }) };
}

export function openEvents(path: string): number {
  let fd;
  try {
    fd = openSync(path, constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_RDONLY);
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1 || (info.mode & 0o777) !== 0o600) {
      throw new RunError('RUN_LOG_INVALID', 'The run event log is not a private regular file.');
    }
    return fd;
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') throw new RunError('RUN_EVENTS_UNAVAILABLE', 'No events were recorded for this run.');
    if (error instanceof Error && 'code' in error && error.code === 'ELOOP') throw new RunError('RUN_LOG_INVALID', 'The run event log is not a private regular file.');
    throw error;
  }
}

// Writes the run's recorded events as JSON lines, then each new one, until the run has ended or the
// signal aborts. It reads the file and the record only, so it never waits on the supervisor.
export async function watchRunEvents({ signal, write, pollMs = 200, ...options }: Watch): Promise<void> {
  const { store, record: { id } } = await select(options);
  const fd = openEvents(store.eventsPath(id));
  const chunk = Buffer.alloc(64 * 1024);
  let offset = 0;
  let pending = Buffer.alloc(0);
  let settled = false;
  // Reads what was appended, never past the size limit of an event log, and reports whether any was.
  const drain = () => {
    const from = offset;
    while (offset < eventLimit) {
      const length = readSync(fd, chunk, 0, Math.min(chunk.length, eventLimit - offset), offset);
      if (!length) break;
      offset += length;
      pending = Buffer.concat([pending, chunk.subarray(0, length)]);
      for (let end = pending.indexOf(10); end !== -1; end = pending.indexOf(10)) {
        const line = pending.toString('utf8', 0, end);
        pending = pending.subarray(end + 1);
        try {
          write(JSON.stringify(JSON.parse(line)));
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
        }
      }
    }
    return offset > from;
  };
  try {
    while (!signal?.aborted) {
      // The record is read first. An event that follows the last save is then seen on the next pass.
      const done = ended(await store.read(id));
      const grew = drain();
      // The run has ended once its record stays final over a pass that brings nothing new.
      if (done && settled && !grew) return;
      settled = done;
      await delay(pollMs, undefined, { signal }).catch(() => {});
    }
  } finally {
    closeSync(fd);
  }
}
