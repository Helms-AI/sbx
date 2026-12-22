import type { Context } from './contracts.ts';
import type { OutputStream } from '../output.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { redactLogStream, type LogStream } from '../logs.ts';

interface Source {
  active?: Promise<void>;
  stop?: AbortController;
  received: boolean;
  /** The last stream failed, so the engine may hold output that was never delivered. */
  broken: boolean;
  endedAt?: number;
  noted: boolean;
  retryAt: number;
  waitMs: number;
}

const tickMs = 250;
const maxWaitMs = 4_000;
const lastWords = 1_000;
const newSource = (): Source => ({ received: false, broken: false, noted: false, retryAt: 0, waitMs: tickMs });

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

  async function read(id: string, workload: string, source: Source, live: boolean): Promise<void> {
    const found = await owned(id);
    if (!found || (source.received && !source.broken && !found.running)) return;
    const abort = new AbortController();
    source.stop = abort;
    const captures = { stdout: outputCapture(ctx, workload, 'stdout'), stderr: outputCapture(ctx, workload, 'stderr') };
    if (source.endedAt !== undefined && source.received && !source.noted) {
      // The container ran on or started again after its stream ended. Some output may be missing or repeated here.
      output?.note(workload, 'OUTPUT_INTERRUPTED');
      source.noted = true;
    }
    try {
      await follow(id, found.expected, {
        signal: live ? abort.signal : AbortSignal.any([abort.signal, AbortSignal.timeout(lastWords)]), live,
        ...(source.received && source.endedAt !== undefined && { since: Math.floor(source.endedAt / 1_000) }),
      }, (stream, chunk) => {
        source.received = true;
        source.noted = false;
        source.waitMs = tickMs;
        captures[stream](chunk);
      });
      source.broken = false;
    } catch (error) {
      // A stream that was stopped on purpose is not broken.
      source.broken = !abort.signal.aborted;
      throw error;
    } finally {
      captures.stdout.flush?.();
      captures.stderr.flush?.();
      source.endedAt = clock();
    }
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
        try {
          if (source.active) {
            // A container that has exited still delivers its last words. One that runs would never end.
            if (!(await owned(id))?.running) await Promise.race([source.active, delay(lastWords, undefined, { ref: false })]);
            source.stop?.abort();
            await source.active;
          }
          if (!source.received || source.broken) await read(id, logical, source, false);
        } catch {
          // The container is gone or its engine is unavailable.
        }
      }));
    },
  };
}
