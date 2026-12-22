import type { Context } from './contracts.ts';
import type { OutputStream } from '../output.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { redactLogStream, type LogStream } from '../logs.ts';

interface Source {
  active?: Promise<void>;
  stop?: AbortController;
  /** When the last output arrived. */
  receivedAt?: number;
  /** The last stream did not end by itself, so the engine may hold output that was never delivered. */
  broken: boolean;
  noted: boolean;
  retryAt: number;
  waitMs: number;
}

const tickMs = 250;
const maxWaitMs = 4_000;
const lastWords = 1_000;
const newSource = (): Source => ({ broken: false, noted: false, retryAt: 0, waitMs: tickMs });

/** Keeps the output of one workload stream without the run's secrets. Flush it when the stream ends. */
export function outputCapture(ctx: Pick<Context, 'output' | 'passwords'>, workload: string, stream: OutputStream): LogStream {
  return redactLogStream((chunk) => ctx.output?.write(workload, stream, chunk), ctx.passwords);
}

/**
 * Streams the output of every container of the run into its records. Each stream has a connection of its
 * own and is opened outside the journal's queue, so it never delays the run. An engine without `follow` is
 * polled by `captureContainerLogs` instead.
 */
export function followContainers(ctx: Context): { close(): Promise<void> } {
  const { engine, output, run, clock, privateLogs } = ctx;
  if (!output || !engine?.follow) return { close: async () => {} };
  const follow = engine.follow.bind(engine);
  const sources = new Map<string, Source>();
  const stop = new AbortController();
  const containers = () => run.resources().filter(({ kind, logical }) => kind === 'container' && !privateLogs.has(logical));
  const owned = (id: string) => run.inspectResource('container', id, (expected, { running }) => ({ expected, running: running === true }));

  // Marks the place where output may be missing, or repeated after a stream resumes.
  function interrupted(workload: string, source: Source): void {
    if (!source.noted) output?.note(workload, 'OUTPUT_INTERRUPTED');
    source.noted = true;
  }

  async function read(id: string, workload: string, source: Source, live: boolean): Promise<void> {
    const abort = new AbortController();
    source.stop = abort;
    const found = await owned(id);
    const since = source.receivedAt;
    if (abort.signal.aborted || !found || (since !== undefined && !source.broken && !found.running)) return;
    const captures = { stdout: outputCapture(ctx, workload, 'stdout'), stderr: outputCapture(ctx, workload, 'stderr') };
    // The stream broke, or the container started again after it ended.
    if (since !== undefined) interrupted(workload, source);
    source.broken = true;
    await follow(id, found.expected, {
      signal: live ? abort.signal : AbortSignal.any([abort.signal, AbortSignal.timeout(lastWords)]), live,
      ...(since !== undefined && { since: Math.floor(since / 1_000) }),
    }, (stream, chunk) => {
      source.receivedAt = clock();
      source.noted = false;
      source.waitMs = tickMs;
      captures[stream](chunk);
    });
    // Only a complete stream is flushed. The held end of a broken one could be the start of a secret.
    source.broken = false;
    captures.stdout.flush?.();
    captures.stderr.flush?.();
  }

  const loop = (async () => {
    while (!stop.signal.aborted) {
      for (const { id, logical } of containers()) {
        const source = sources.get(id) ?? newSource();
        sources.set(id, source);
        if (source.active || Date.now() < source.retryAt) continue;
        // Output can be unavailable while the engine is. The run goes on, and this tries again more slowly.
        source.active = read(id, logical, source, true).catch(() => {}).finally(() => {
          delete source.active;
          source.retryAt = Date.now() + source.waitMs;
          source.waitMs = Math.min(source.waitMs * 2, maxWaitMs);
        });
      }
      await delay(tickMs, undefined, { signal: stop.signal }).catch(() => {});
    }
  })();

  return {
    async close() {
      stop.abort();
      await loop;
      await Promise.all(containers().map(async ({ id, logical }) => {
        const source = sources.get(id) ?? newSource();
        // An engine that does not answer may still run the container.
        const running = await owned(id).then((found) => found?.running === true, () => true);
        // A container that has exited still delivers its last words. One that runs would never end.
        if (source.active && !running) await Promise.race([source.active, delay(lastWords, undefined, { ref: false })]);
        source.stop?.abort();
        await source.active;
        if (source.receivedAt === undefined || (source.broken && !running)) await read(id, logical, source, false).catch(() => {});
        // The engine stops a running container after this, and its output until then is not recorded.
        if (running || source.broken) interrupted(logical, source);
      }));
    },
  };
}
