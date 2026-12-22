import type { RunEvent } from './events.ts';
interface Writer<T> { append(data: T): void; close(): void }
export interface RunLog extends Writer<Buffer> { readonly full: boolean }
export interface LogStream { (chunk: Buffer): void; flush?(): void }
interface LogRequest { store: string; tree?: string; id: string }
interface LogResult { version: 1; id: string; text: string; truncated: boolean }
import { closeSync, constants, fchmodSync, fstatSync, openSync, readSync, writeSync } from 'node:fs';
import { DiscoveryError } from '../errors.ts';
import { openRunStore } from '../store/index.ts';
import { RunError } from './errors.ts';
import { runVersion, scopedTree } from './store.ts';

const limit = 128 * 1024;
const truncation = Buffer.from('\n[log limit reached]\n');
const eventLimit = 256 * 1024;
// Room kept for the closing line that says the event log was cut short.
const eventReserve = 256;
const eventEnd = '"type":"truncated"}\n';

export function openRunLog(path: string): RunLog {
  const fd = openSync(path, 'wx', 0o600);
  fchmodSync(fd, 0o600);
  let written = 0;
  return {
    get full() { return written >= limit; },
    append(chunk) {
      if (written >= limit || chunk.length === 0) return;
      const available = limit - truncation.length - written;
      try {
        if (chunk.length > available) {
          if (available) written += writeSync(fd, chunk.subarray(0, available));
          writeSync(fd, truncation);
          written = limit;
        } else written += writeSync(fd, chunk);
      } catch {
        // A log write failure must not interrupt pipe draining or cleanup.
        written = limit;
      }
    },
    close: () => closeSync(fd),
  };
}

// One JSON line per event. With create false this continues a run's existing private file and returns
// null when there is none to continue.
export function openEventLog(path: string, create = true): Writer<RunEvent> | null {
  let fd: number | undefined;
  let written = 0;
  try {
    fd = openSync(path, create ? 'wx' : constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_RDWR, 0o600);
    if (create) fchmodSync(fd, 0o600);
    else {
      const info = fstatSync(fd);
      if (!info.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1 || (info.mode & 0o777) !== 0o600) {
        throw new RunError('RUN_LOG_INVALID', 'The run event log is not a private regular file.');
      }
      const tail = Buffer.alloc(Math.min(info.size, eventEnd.length));
      readSync(fd, tail, 0, tail.length, info.size - tail.length);
      written = tail.toString() === eventEnd ? eventLimit : info.size;
    }
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    if (create) throw error;
    return null;
  }
  return {
    append(event) {
      if (fd === undefined || written >= eventLimit) return;
      try {
        let line = JSON.stringify(event) + '\n';
        if (written + Buffer.byteLength(line) > eventLimit - eventReserve) {
          const { at, run, generation } = event;
          line = JSON.stringify({ at, run, generation, type: 'truncated' }) + '\n';
          written = eventLimit;
        }
        written += writeSync(fd, line);
      } catch {
        // An event that cannot be written must not interrupt the run or its cleanup.
        written = eventLimit;
      }
    },
    close() {
      if (fd !== undefined) closeSync(fd);
      fd = undefined;
    },
  };
}

export function redactLogStream(append: LogStream, passwords: readonly string[]): LogStream {
  if (!passwords.length) return append;
  const tokens = passwords.filter(Boolean).map((password) => Buffer.from(password)).sort((a, b) => b.length - a.length);
  if (!tokens.length) return append;
  const marker = Buffer.from('[redacted]');
  let pending = Buffer.alloc(0);
  const longest = Math.max(...tokens.map(({ length }) => length));
  // Where the first bytes that could still become a password begin. Everything before them can go at once.
  function undecided(data: Buffer): number {
    for (let start = Math.max(0, data.length - longest + 1); start < data.length; start++) {
      const tail = data.subarray(start);
      if (tokens.some((token) => token.length > tail.length && token.subarray(0, tail.length).equals(tail))) return start;
    }
    return data.length;
  }
  function write(chunk: Buffer, flush = false) {
    const data = Buffer.concat([pending, chunk]);
    const limit = flush ? data.length : undecided(data);
    let offset = 0;
    while (offset < limit) {
      let next = limit;
      let size = 0;
      for (const token of tokens) {
        const found = data.indexOf(token, offset);
        if (found !== -1 && found < next) {
          next = found;
          size = token.length;
        }
      }
      if (next > offset) append(data.subarray(offset, next));
      if (size) append(marker);
      offset = next + size;
    }
    pending = data.subarray(offset);
  }
  write.flush = () => write(Buffer.alloc(0), true);
  return write;
}

export async function readRunLog({ store: path, tree: input, id }: LogRequest): Promise<LogResult> {
  const tree = await scopedTree(input);
  const store = await openRunStore(path, { roots: [tree] });
  const record = await store.read(id);
  if (record.tree !== tree) throw new DiscoveryError('RUN_TREE_MISMATCH', 'The run belongs to a different tree.');
  let fd: number | undefined;
  try {
    fd = openSync(store.logPath(id), constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_RDONLY);
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1 || (info.mode & 0o777) !== 0o600) {
      throw new RunError('RUN_LOG_INVALID', 'The run log is not a private regular file.');
    }
    const data = Buffer.alloc(limit);
    const length = readSync(fd, data);
    return { version: runVersion, id, text: data.toString('utf8', 0, length), truncated: length === limit };
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') throw new RunError('RUN_LOG_UNAVAILABLE', 'No log was recorded for this run.');
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
