import type { BigIntStats } from 'node:fs';
import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { DiscoveryError } from '../errors.ts';
import { executableIdentity } from '../trust/identity.ts';
import { RunError } from './errors.ts';
import { field } from './field.ts';

// An engine that is reached through a command, not a socket. This module pins the program and starts it.

export interface Pin { path: string; sha256: string }
export interface CallOptions { input?: string | undefined; timeoutMs?: number | undefined; signal?: AbortSignal }
export interface Result { code: number | null; stdout: string; stderr: string }
interface ProgramOptions {
  /** The program's name in messages. */
  name: string;
  /** The error code for a program that is missing or has changed. */
  code: string;
  /** The configured path, read at each use. It may refuse incomplete settings. */
  path(): string;
  /** Bounds one call. */
  callMs: number;
  /** What the grant or the run journal recorded. Without one, the first use pins the program as found. */
  pin?: Pin | undefined;
  unexpected(): RunError;
}
export interface Program {
  /** Confirms the program and returns its pin, for the journal. */
  pin(): Promise<Pin>;
  call(args: string[], options?: CallOptions): Promise<Result>;
}

const maxOutput = 8 * 1024 * 1024;
const maxStderr = 16 * 1024;

export function openProgram({ name, code, path: configured, callMs, pin, unexpected }: ProgramOptions): Program {
  let pinned = pin;
  let seen: string | undefined;

  // Hashes the program before use. A later call hashes again only when the file's identity changed.
  async function confirmed(): Promise<Pin> {
    const executable = configured();
    const mark = (info: BigIntStats) => [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
    const before = pinned && await stat(pinned.path, { bigint: true }).then(mark, () => undefined);
    if (pinned && before !== undefined && before === seen) return pinned;
    let actual: Pin;
    try {
      const result = await executableIdentity(pinned?.path ?? executable, code, () => {}, undefined);
      const path = field(result, 'path');
      if (typeof path !== 'string' || typeof result?.sha256 !== 'string') throw unexpected();
      actual = { path, sha256: result.sha256 };
    } catch (error) {
      if (!(error instanceof DiscoveryError)) throw error;
      throw new RunError(code, `The ${name} program is missing or cannot be executed.`);
    }
    if (pinned && (actual.path !== pinned.path || actual.sha256 !== pinned.sha256)) {
      throw new RunError(code, `The ${name} program differs from the one that was approved. Review the plan again.`);
    }
    pinned ??= actual;
    seen = await stat(pinned.path, { bigint: true }).then(mark, () => undefined);
    return pinned;
  }

  // No shell, an empty environment, its own process group, a time limit and bounded output.
  async function call(args: string[], { input, timeoutMs = callMs, signal }: CallOptions = {}): Promise<Result> {
    const { path } = await confirmed();
    signal?.throwIfAborted();
    const done = Promise.withResolvers<Result>();
    const child = spawn(path, args, { env: {}, detached: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [];
    let size = 0;
    let stderr = Buffer.alloc(0);
    let failure: unknown;
    let exited = child.pid === undefined;
    const stop = (error: unknown) => {
      failure ??= error;
      if (exited || child.pid === undefined) {
        child.stdout.destroy();
        child.stderr.destroy();
        return;
      }
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if (field(error, 'code') !== 'ESRCH') child.kill('SIGKILL');
      }
    };
    const late = () => stop(new RunError('ENGINE_TIMEOUT', `${name} did not finish within ${timeoutMs} ms.`));
    const timer = setTimeout(late, timeoutMs);
    const cancel = () => stop(signal?.reason);
    signal?.addEventListener('abort', cancel, { once: true });
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxOutput) stop(unexpected());
      else stdout.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < maxStderr) stderr = Buffer.concat([stderr, chunk]).subarray(0, maxStderr);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    child.once('error', () => {
      exited = true;
      done.reject(failure ?? new RunError('ENGINE_UNAVAILABLE', `The ${name} program could not be started.`));
    });
    child.once('exit', () => { exited = true; });
    child.once('close', (code) => (failure ? done.reject(failure)
      : done.resolve({ code, stdout: Buffer.concat(stdout).toString('utf8'), stderr: stderr.toString('utf8') })));
    try {
      return await done.promise;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
  }

  return { pin: async () => ({ ...await confirmed() }), call };
}
