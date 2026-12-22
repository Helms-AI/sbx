import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { childEntry, monitorReply, type Launch, type Result } from './child-protocol.ts';
import { readText } from '../files.ts';
import { RunError } from './errors.ts';
import { validId } from './store.ts';

export interface ProcessIdentity { pid: number; start: string }
export interface ProcessHandle {
  child: ChildProcess;
  identity: ProcessIdentity;
  closed: boolean;
  proven?: boolean;
  result?: Result;
  exit: Promise<Result>;
  drained: Promise<void>;
  pid?: number;
  guard?: number;
}
interface Observed extends ProcessIdentity { handle: ProcessHandle }
interface Journal {
  workPath: string;
  recordProcess(identity: ProcessIdentity): Promise<void>;
  retireProcess(identity: ProcessIdentity): Promise<void>;
}
interface Capture { (data: Buffer): void; flush?(): void }
type Filter = (log: Capture, stream: 'stdout' | 'stderr') => Capture;
export interface ProcessAdapter {
  inspect(pid: number, identity?: ProcessIdentity, directory?: string): Promise<Observed | null | undefined>;
  stop(handle: ProcessHandle): Promise<void>;
  forget(handle: ProcessHandle, directory: string): Promise<void>;
  start(run: Journal, config: Launch, log: Capture, signal: AbortSignal, filter?: Filter): Promise<ProcessHandle>;
}

const monitor = childEntry('child-monitor');
const receiptPath = (directory: string, token: string) => join(directory, 'drain-' + token);

function requestStop(handle: ProcessHandle): void {
  const { child } = handle;
  // The guard starts draining when it reports exit. A late stop can race IPC
  // disconnect and trigger the SIGTERM fallback while the monitor exits.
  if (handle.closed || !child.connected || (handle.result && 'code' in handle.result)) return;
  child.send({ stop: true }, (error) => {
    if (error && !handle.closed) child.kill('SIGTERM');
  });
}

export function processAdapter(): ProcessAdapter {
  const children = new Map<number, ProcessHandle>();
  return {
    async inspect(pid, identity, directory) {
      const handle = children.get(pid);
      if (handle && !handle.closed) return { ...handle.identity, handle };
      if (handle?.proven) return null;
      // A different command may verify the drain receipt. A raw PID never
      // gives it permission to signal anything.
      if (!directory || !identity || !validId(identity.start)) return undefined;
      const receipt = receiptPath(directory, identity.start);
      try {
        const info = await lstat(receipt);
        if (info.isFile() && info.nlink === 1 && info.uid === process.getuid?.() && (info.mode & 0o777) === 0o600 &&
            await readText(receipt, 128) === pid + ' ' + identity.start) return null;
      } catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
      }
      return undefined;
    },
    async stop(handle) {
      if (children.get(handle.identity.pid) !== handle) throw new TypeError('Invalid process handle.');
      requestStop(handle);
      await handle.drained;
      if (!handle.proven) throw new RunError('PROCESS_UNAVAILABLE', 'The process group drain could not be verified.');
    },
    async forget(handle, directory) {
      if (children.get(handle.identity.pid) === handle && handle.proven) {
        children.delete(handle.identity.pid);
        await rm(receiptPath(directory, handle.identity.start), { force: true }).catch(() => {});
      }
    },
    async start(run, config, log, signal, filter) {
      signal.throwIfAborted();
      const child = fork(monitor, [], {
        detached: true, env: {}, execArgv: [], stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      const exited = Promise.withResolvers<Result>();
      const started = Promise.withResolvers<boolean>();
      const drained = Promise.withResolvers<void>();
      child.on('error', () => started.resolve(false));
      if (!child.pid) {
        await new Promise<void>((resolve) => child.once('close', () => resolve()));
        throw new RunError('PROCESS_START', 'Could not start the native process guard.');
      }
      const handle: ProcessHandle = {
        child, identity: { pid: child.pid, start: randomUUID() }, closed: false,
        exit: exited.promise, drained: drained.promise,
      };
      child.once('close', (code, signal) => {
        handle.closed = true;
        handle.proven = code === 0 && signal === null;
        handle.result ??= { spawnFailed: true };
        exited.resolve(handle.result);
        started.resolve(false);
        drained.resolve();
      });
      for (const name of ['stdout', 'stderr'] as const) {
        const stream = child[name];
        const capture = filter ? filter(log, name) : log;
        stream?.on('data', capture);
        if (capture.flush) stream?.once('end', capture.flush);
      }
      child.on('message', (message: unknown) => {
        if (!monitorReply(message)) {
          started.resolve(false);
          requestStop(handle);
          return;
        }
        if ('pid' in message) {
          handle.pid = message.pid;
          handle.guard = message.guard;
          started.resolve(true);
        } else {
          handle.result = message;
          exited.resolve(message);
          started.resolve(false);
        }
      });
      children.set(child.pid, handle);
      let recorded = false;
      const cancel = () => requestStop(handle);
      signal.addEventListener('abort', cancel, { once: true });
      try {
        await run.recordProcess(handle.identity);
        recorded = true;
        signal.throwIfAborted();
        const token = handle.identity.start;
        child.send({ ...config, token, receipt: receiptPath(run.workPath, token) }, (error) => { if (error) cancel(); });
        if (!await started.promise) throw new RunError('PROCESS_START', 'Could not launch the approved native command.');
        return handle;
      } catch (error) {
        await this.stop(handle);
        if (recorded) await run.retireProcess(handle.identity);
        await this.forget(handle, run.workPath);
        throw error;
      } finally {
        signal.removeEventListener('abort', cancel);
      }
    },
  };
}
