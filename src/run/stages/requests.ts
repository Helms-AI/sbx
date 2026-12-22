import type { Context } from './contracts.ts';
import { openControl } from '../control.ts';
import { RunError } from '../errors.ts';
import { extendedExpiry } from '../lifetime.ts';
import { executeChecks } from './checks.ts';
import { liveStatus } from './context.ts';
import { authorizeExec } from './exec.ts';
import { usageReader } from './usage.ts';

/** Answers the requests that other commands send to this run while it lives. Resolves to the function that closes it. */
export function openRequests(ctx: Context, checkable: () => boolean): Promise<() => Promise<void>> {
  const { run, plan, signal, cancel, clock } = ctx;
  const usage = usageReader(ctx);
  return openControl(run, signal, {
    check: async (batchSignal) => {
      if (!checkable()) throw new RunError('CHECK_UNAVAILABLE', 'The run is not ready for checks.');
      return { checks: await executeChecks(ctx, batchSignal) };
    },
    status: () => ({ status: liveStatus(ctx) }),
    async extend(_signal, _replied, argument) {
      const seconds = Number(argument);
      const expiresAt = await run.extend((current) => {
        signal.throwIfAborted();
        return extendedExpiry(current, plan.instance, seconds, clock());
      });
      // The run may have begun to stop while the new expiry was being saved.
      signal.throwIfAborted();
      return { expiresAt };
    },
    exec: async (_signal, _replied, key) => ({ target: await authorizeExec(ctx, key) }),
    usage,
    // Stops the run as a stop file does, once the reply that accepts the request has left.
    drain(_signal, replied) {
      void replied.then(() => cancel.abort());
      return { accepted: true };
    },
  });
}
