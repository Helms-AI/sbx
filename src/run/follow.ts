import { setTimeout as delay } from 'node:timers/promises';
import { DiscoveryError } from '../errors.ts';
import { openRunStore } from '../store/index.ts';
import type { RunRecord } from './journal.ts';
import { RunError } from './errors.ts';
import { outputKey, readOutput, type OutputNotice, type OutputReader, type OutputRecord, type OutputStream } from './output.ts';
import { runVersion, scopedTree, selectRun } from './store.ts';

type Line =
  | { type: 'output'; workload: string; sequence: number; at: string; stream: OutputStream; data: string }
  | { type: 'gap'; workload: string; sequence: number; at: string; reason: OutputNotice | 'OUTPUT_DROPPED'; dropped?: number }
  | { type: 'end'; status: RunRecord['status'] };
/** Every line carries the cursor that resumes the stream just after it. */
export type LogLine = Line & { version: 1; cursor: string };

export interface FollowOptions {
  store: string; tree?: string; id: string; workload?: string | undefined; since?: string | undefined;
  signal: AbortSignal; pollMs?: number;
  /** Resolves once the reader has room for more. Output is not read ahead of it. */
  write(line: string): void | Promise<void>;
}

const cursorLimit = 128 * 1024;
// How long a new run has to open its output, and an ended one to write its last records.
const grace = 3_000;
const ended = ({ status }: RunRecord) => status === 'stopped' || status === 'failed';
const invalidCursor = () => new DiscoveryError('LOG_CURSOR', 'The cursor is invalid or belongs to another run. Connect without --since.');

type Positions = Map<string, number>;
const encodeCursor = ({ id, generation }: RunRecord, positions: Positions) =>
  Buffer.from(JSON.stringify([runVersion, id, generation, [...positions]])).toString('base64url');

function decodeCursor(text: string, { id, generation }: RunRecord): Positions {
  let value: unknown;
  try {
    value = text.length > cursorLimit ? undefined : JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
  } catch {
    throw invalidCursor();
  }
  if (!Array.isArray(value) || value.length !== 4) throw invalidCursor();
  const fields: unknown[] = value;
  const [version, run, lifetime, rows] = fields;
  if (version !== runVersion || run !== id || lifetime !== generation || !Array.isArray(rows)) throw invalidCursor();
  const positions: Positions = new Map();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 2) throw invalidCursor();
    const position: unknown[] = row;
    const [key, sequence] = position;
    if (typeof key !== 'string' || !/^[a-f0-9]{32}$/.test(key) || typeof sequence !== 'number' ||
        !Number.isSafeInteger(sequence) || sequence < 1) throw invalidCursor();
    positions.set(key, sequence);
  }
  return positions;
}

// Merges the lists by time. The order within one workload never changes, even if the clock went back.
function* merged(lists: OutputRecord[][]): Generator<OutputRecord> {
  const heads = lists.map((list) => ({ list, next: 0 }));
  while (true) {
    let first: { list: OutputRecord[]; next: number } | undefined;
    let record: OutputRecord | undefined;
    for (const head of heads) {
      const candidate = head.list[head.next];
      if (candidate && (!record || candidate.at < record.at)) [first, record] = [head, candidate];
    }
    if (!first || !record) return;
    first.next++;
    yield record;
  }
}

/** Writes the retained output of a run as JSON lines, then new output as it arrives, until the run ends. */
export async function followRunLog({ store: path, tree: input, id, workload, since, signal, write, pollMs = 200 }: FollowOptions): Promise<void> {
  const tree = await scopedTree(input);
  const store = await openRunStore(path, { roots: [tree] });
  let record = await selectRun(store, tree, id);
  const positions = since === undefined ? new Map<string, number>() : decodeCursor(since, record);
  const pause = () => delay(pollMs, undefined, { signal }).catch(() => {});
  const send = async (line: Line) => write(JSON.stringify({ version: runVersion, ...line, cursor: encodeCursor(record, positions) } satisfies LogLine));

  let reader: OutputReader | null = null;
  for (const limit = Date.now() + grace; !signal.aborted; await pause()) {
    reader = readOutput(store.outputPath(id), positions, workload);
    if (reader) break;
    if (ended(record) || Date.now() >= limit) throw new RunError('RUN_LOG_UNAVAILABLE', 'No output was recorded for this run.');
  }
  if (!reader) return;
  if (workload !== undefined && !reader.has(workload)) {
    throw new DiscoveryError('LOG_WORKLOAD', 'The run has no active workload or job with that ID.');
  }

  let endedAt: number | undefined;
  while (!signal.aborted) {
    record = await store.read(id);
    if (ended(record)) endedAt ??= Date.now();
    // Decided before the read, so nothing written before the end is missed.
    const last = reader.closed() || (endedAt !== undefined && Date.now() - endedAt >= grace);
    for (const item of merged(reader.poll())) {
      if (signal.aborted) return;
      const { sequence, at, workload: source } = item;
      const key = outputKey(source);
      const dropped = sequence - (positions.get(key) ?? 0) - 1;
      if (dropped > 0) {
        positions.set(key, sequence - 1);
        await send({ type: 'gap', workload: source, sequence: sequence - 1, at, reason: 'OUTPUT_DROPPED', dropped });
      }
      positions.set(key, sequence);
      await send('data' in item ? { type: 'output', workload: source, sequence, at, stream: item.stream, data: item.data }
        : { type: 'gap', workload: source, sequence, at, reason: item.reason });
    }
    if (last) {
      await send({ type: 'end', status: (await store.read(id)).status });
      return;
    }
    await pause();
  }
}
