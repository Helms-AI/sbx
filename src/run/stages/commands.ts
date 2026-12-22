import type { ProcessHandle } from '../processes.ts';
import type { SourceLocation } from '../../errors.ts';
interface Command { id: string; cwd?: string; location: SourceLocation; environment: Parameters<Context['values']['environment']>[0]['environment'] }
interface Exit {code: number | null}
import type { Context } from './contracts.ts';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { enforceCommandPolicy } from '../../spi/contracts.ts';
import { RunError } from '../errors.ts';
import { redactLogStream, type LogStream } from '../logs.ts';
import { outputCapture } from './output.ts';

export async function startProcess(ctx: Context, workload: Command, phase: string, args: string[] | undefined,
  settings: Record<string, string> | undefined, optionSignal: AbortSignal): Promise<ProcessHandle> {
  const { root, paths, values, home, tmp, run, privateLogs, log, processes, passwords, options } = ctx;
  if (!args || workload.cwd === undefined) throw new RunError('PROCESS_PATH_CHANGED', 'Missing approved command.');
  const cwd = join(root, workload.cwd);
  const path = paths.get(phase + ':' + workload.id);
  if (!path || await realpath(cwd) !== cwd || await realpath(path) !== path) {
    throw new RunError('PROCESS_PATH_CHANGED', 'The approved executable or working directory changed.', { step: workload.id });
  }
  await enforceCommandPolicy({
    executable: path,
    args: args.slice(1),
    cwd,
    root,
    machine: options?.machine,
    step: workload.id,
    signal: optionSignal,
  });
  const env = {
    ...values.environment(workload), HOME: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp,
    SBX_RUN_ID: run.id, ...settings,
  };
  const config = { executable: path, args: args.slice(1), cwd, env };
  if (phase === 'certificateProvider' || phase === 'check' || privateLogs.has(workload.id)) {
    return processes.start(run, config, () => {}, optionSignal);
  }
  return processes.start(run, config, log.append, optionSignal, (append, stream) => {
    const [plain, records] = [redactLogStream(append, passwords), outputCapture(ctx, workload.id, stream)];
    const capture: LogStream = (chunk) => {
      plain(chunk);
      records(chunk);
    };
    capture.flush = () => {
      plain.flush?.();
      records.flush?.();
    };
    return capture;
  });
}

export async function retire(ctx: Context, handle: ProcessHandle | undefined): Promise<void> {
  if (!handle) return;
  const { processes, run } = ctx;
  await processes.stop(handle);
  await run.retireProcess(handle.identity);
  await processes.forget(handle, run.workPath);
}

export async function waitCommand(ctx: Context, handle: ProcessHandle, duration: number, optionSignal: AbortSignal): Promise<Exit | null> {
  const deadline = AbortSignal.timeout(duration);
  const stop = AbortSignal.any([optionSignal, deadline]);
  const interrupted = Promise.withResolvers<null>();
  const abort = () => interrupted.resolve(null);
  stop.addEventListener('abort', abort, { once: true });
  if (stop.aborted) abort();
  try {
    const result = await Promise.race([handle.exit, interrupted.promise]);
    optionSignal.throwIfAborted();
    return result && 'code' in result ? result : result ? {code: null} : null;
  } finally {
    stop.removeEventListener('abort', abort);
    await retire(ctx, handle);
  }
}
