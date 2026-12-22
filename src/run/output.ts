import { createHash } from 'node:crypto';
import {
  closeSync, constants, fstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, statSync, writeFileSync, writeSync, type BigIntStats,
} from 'node:fs';
import { join } from 'node:path';
import { RunError } from './errors.ts';

/** `combined` is the output of an engine that cannot tell the two streams apart. */
export type OutputStream = 'stdout' | 'stderr' | 'combined';
/** Why output is missing at this point of a workload's records. */
export type OutputNotice = 'OUTPUT_WITHHELD' | 'OUTPUT_INTERRUPTED';
interface Position { readonly workload: string; readonly sequence: number; readonly at: string }
export interface OutputChunk extends Position { readonly stream: OutputStream; readonly data: string }
export interface OutputNote extends Position { readonly reason: OutputNotice }
/** One line of a workload's records. Its sequence rises by one, so a missing number is lost output. */
export type OutputRecord = OutputChunk | OutputNote;

export interface OutputWriter {
  write(workload: string, stream: OutputStream, data: Buffer): void;
  note(workload: string, reason: OutputNotice): void;
  close(): void;
}
interface Track { readonly base: string; sequence: number; size: number; fd: number | undefined; torn: boolean }

// Each workload keeps its newest output in two segments. Filling one drops the other.
export const segmentLimit = 1024 * 1024;
const chunkLimit = 32 * 1024;
const closedFile = 'closed';
const current = '.new.jsonl';
const older = '.old.jsonl';

/** Names files after a digest: an ID may be too long for a name, or differ from another by case alone. */
export const outputKey = (workload: string): string => createHash('sha256').update(workload).digest('hex').slice(0, 32);

const create = (path: string) => openSync(path, 'wx', 0o600);

function writeAll(fd: number, data: Buffer): void {
  for (let offset = 0; offset < data.length;) offset += writeSync(fd, data, offset);
}

/**
 * Opens the private output records of a new run. Every named workload gets a file at once, so a reader can
 * tell a workload without output from one that does not exist. Writing never throws: a run does not stop
 * because its output cannot be kept.
 */
export function openOutput(directory: string, workloads: Iterable<string>, clock: () => number = Date.now, limit = segmentLimit): OutputWriter {
  const tracks = new Map<string, Track>();
  let closed = false;
  // Built beside its final name, so a reader never sees it half made.
  const pending = directory + '.pending';
  mkdirSync(pending, { mode: 0o700 });
  for (const workload of new Set(workloads)) {
    const key = outputKey(workload);
    tracks.set(workload, { base: join(directory, key), sequence: 0, size: 0, fd: create(join(pending, key + current)), torn: false });
  }
  renameSync(pending, directory);

  function rotate(track: Track): void {
    if (track.fd !== undefined) closeSync(track.fd);
    track.fd = undefined;
    try {
      renameSync(track.base + current, track.base + older);
    } catch (error) {
      // An earlier rotation got no further than the rename.
      if (code(error) !== 'ENOENT') throw error;
    }
    track.fd = create(track.base + current);
    track.size = 0;
    track.torn = false;
  }

  function append(workload: string, fields: Pick<OutputChunk, 'stream' | 'data'> | Pick<OutputNote, 'reason'>): void {
    const track = tracks.get(workload);
    if (closed || !track) return;
    // Taken before the write, so a record that is not kept leaves a hole that readers report.
    track.sequence++;
    try {
      const line = JSON.stringify({ workload, sequence: track.sequence, at: new Date(clock()).toISOString(), ...fields });
      const data = Buffer.from((track.torn ? '\n' : '') + line + '\n');
      if (track.fd === undefined || (track.size && track.size + data.length > limit)) rotate(track);
      if (track.fd === undefined) return;
      track.size += data.length;
      track.torn = true;
      writeAll(track.fd, data);
      track.torn = false;
    } catch {
      // The next record tries again, and the hole in the sequence shows what was lost.
    }
  }

  return {
    write(workload, stream, data) {
      for (let offset = 0; offset < data.length; offset += chunkLimit) {
        append(workload, { stream, data: data.subarray(offset, offset + chunkLimit).toString('base64') });
      }
    },
    note: (workload, reason) => append(workload, { reason }),
    close() {
      if (closed) return;
      closed = true;
      for (const { fd } of tracks.values()) if (fd !== undefined) closeSync(fd);
      try {
        writeFileSync(join(directory, closedFile), '', { flag: 'wx', mode: 0o600 });
      } catch {
        // Readers then go by the state of the run.
      }
    },
  };
}

const code = (error: unknown) => (error instanceof Error && 'code' in error ? error.code : undefined);
const invalid = () => new RunError('RUN_LOG_INVALID', 'The run output is not a private regular file.');

function isRecord(value: unknown): value is OutputRecord {
  if (!value || typeof value !== 'object' || !('workload' in value) || !('sequence' in value) || !('at' in value) ||
      typeof value.workload !== 'string' || typeof value.at !== 'string' || !Number.isSafeInteger(value.sequence)) return false;
  return 'data' in value ? typeof value.data === 'string' && 'stream' in value && typeof value.stream === 'string'
    : 'reason' in value && typeof value.reason === 'string';
}

interface Segment { fd: number; info: BigIntStats }
function openSegment(path: string): Segment | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_RDONLY);
  } catch (error) {
    if (code(error) === 'ENOENT') return undefined;
    throw code(error) === 'ELOOP' ? invalid() : error;
  }
  const info = fstatSync(fd, { bigint: true });
  // A segment that was dropped after it was opened has no name left.
  if (info.isFile() && info.uid === BigInt(process.getuid?.() ?? -1) && info.nlink <= 1n && (info.mode & 0o777n) === 0o600n) return { fd, info };
  closeSync(fd);
  throw invalid();
}

// Both segments as one consistent pair. A rotation between the two opens would hide a whole segment.
function openPair(base: string): Segment[] {
  for (let attempt = 0; ; attempt++) {
    const pair = [openSegment(base + older), openSegment(base + current)];
    const [, newest] = pair;
    const found = pair.filter((item) => item !== undefined);
    const settled = newest && statSync(base + current, { bigint: true, throwIfNoEntry: false })?.ino === newest.info.ino;
    if (settled || attempt === 5) return found;
    for (const { fd } of found) closeSync(fd);
  }
}

export interface OutputReader {
  /** Whether the run has a workload or job with this ID. */
  has(workload: string): boolean;
  /** Whether the writer is done. Read it before the last `poll`. */
  closed(): boolean;
  /** The records after the last position of each workload, in order, one list for each workload. */
  poll(): OutputRecord[][];
}

/** Reads the retained records after `positions`, which maps an `outputKey` to the last sequence handled. */
export function readOutput(directory: string, positions: ReadonlyMap<string, number>, only?: string): OutputReader | null {
  const info = statSync(directory, { throwIfNoEntry: false });
  if (!info) return null;
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700) throw invalid();
  const last = new Map(positions);
  let offsets = new Map<string, number>();
  const exists = (path: string) => statSync(path, { throwIfNoEntry: false }) !== undefined;

  function read(key: string, seen: Map<string, number>): OutputRecord[] {
    const records: OutputRecord[] = [];
    const pair = openPair(join(directory, key));
    try {
      for (const { fd, info: { ino, birthtimeNs, size } } of pair) {
        // The offset only saves work. The sequence decides what is new, so a wrong one cannot repeat a record.
        const id = `${ino}:${birthtimeNs}`;
        const known = offsets.get(id) ?? 0;
        const from = known > size ? 0 : known;
        const data = Buffer.alloc(Number(size) - from);
        const length = data.length ? readSync(fd, data, 0, data.length, from) : 0;
        const end = data.subarray(0, length).lastIndexOf('\n') + 1;
        seen.set(id, from + end);
        for (const line of data.toString('utf8', 0, end).split('\n')) {
          if (!line) continue;
          let record: unknown;
          try {
            record = JSON.parse(line);
          } catch {
            continue;
          }
          if (!isRecord(record) || record.sequence <= (last.get(key) ?? 0)) continue;
          last.set(key, record.sequence);
          records.push(record);
        }
      }
    } finally {
      for (const { fd } of pair) closeSync(fd);
    }
    return records;
  }

  return {
    has: (workload) => [current, older].some((suffix) => exists(join(directory, outputKey(workload) + suffix))),
    closed: () => exists(join(directory, closedFile)),
    poll() {
      const keys = only === undefined
        ? readdirSync(directory).filter((name) => name.endsWith(current)).map((name) => name.slice(0, -current.length)) : [outputKey(only)];
      const seen = new Map<string, number>();
      const lists = keys.map((key) => read(key, seen)).filter((records) => records.length);
      offsets = seen;
      return lists;
    },
  };
}
