import type { Context, Options, Grant, Runtime } from './stages/contracts.ts';
import type { CreationEngine } from './controller.ts';
import type { RecoveryEngine, Resolution } from './recovery.ts';
import type { Checked } from './supervisor.ts';
import type { Prepared } from './preflight.ts';
import type { RunEvent } from './events.ts';
import type { Notification } from '../spi/ports.ts';
import { failureCode } from './recovery.ts';
import { extendedExpiry } from './lifetime.ts';
import { references } from './values.ts';
import { mkdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { publishRunNotification, resolveRunSecrets } from '../spi/contracts.ts';
import { openControl } from './control.ts';
import { RunError } from './errors.ts';
import { createEvents } from './events.ts';
import { listenerVerifier, ownershipCode } from './ownership.ts';
import { prepareRuntime } from './preflight.ts';
import { runtimeProviders } from './providers.ts';
import { buildBatch, reload, signatures } from './stages/builds.ts';
import { executeChecks } from './stages/checks.ts';
import { captureContainerLogs, required, createContext, liveStatus, publish } from './stages/context.ts';
import { startControl } from './stages/lifecycle.ts';
import { launchListeners } from './stages/listeners.ts';
import { authorizeExec } from './stages/exec.ts';
import { followContainers } from './stages/output.ts';
import { awaitReadiness, checkDependencies, health } from './stages/readiness.ts';
import { start } from './stages/start.ts';
import { runVersion } from './store.ts';
import { superviseRun } from './supervisor.ts';

export { publicRun, listRuns } from './query.ts';

function collectPlanSecretNames(plan: Context['plan']): string[] {
  const names = new Set<string>();
  const scan = (val: Parameters<typeof references>[0]) => {
    for (const part of references(val)) if (part.phase === 'secret') names.add(part.field);
  };
  for (const w of plan.workloads) {
    if (!w.active) continue;
    for (const row of w.environment ?? []) scan(row.value);
    for (const item of w.argvData ?? []) scan(item);
    for (const item of w.probe?.argv ?? []) scan(item);
  }
  for (const check of plan.checks ?? []) {
    for (const item of check.argv ?? []) scan(item);
    for (const val of Object.values(check.environment ?? {})) scan(val);
  }
  return [...names];
}

interface Managed<T extends object> extends Runtime {
  store: string;
  createStore?: boolean;
  ttlSeconds?: number | undefined;
  engine?: NonNullable<Runtime['engine']> & CreationEngine<T> & RecoveryEngine;
}
function notification(event: RunEvent): Notification['event'] | undefined {
  const {run, generation, type} = event;
  if (type === 'status' && typeof event['to'] === 'string') return {run, generation, type, to: event['to']};
  const items = event['checks'];
  if (type !== 'check' || !Array.isArray(items)) return;
  const checks = [];
  for (const item of items) {
    if (!item || typeof item !== 'object' || !('id' in item) || !('status' in item) ||
        typeof item['id'] !== 'string' || typeof item['status'] !== 'string') return;
    checks.push({id: item['id'], status: item['status']});
  }
  return {run, generation, type, checks};
}
export async function runWorkloads<T extends object>(options: Options, authority: Grant, runtime: Managed<T>): Promise<Resolution> {
  const processes = runtime.processes ?? runtimeProviders.get('native').open();
  if (!('stop' in processes)) throw new RunError('PROVIDER_CAPABILITY', 'Missing process provider.');
  const verifyListener = listenerVerifier(runtime.verifyListener);
  const events = runtime.events ?? createEvents();
  const unsubscribe = events.subscribe(async (update) => {
    const event = notification(update);
    if (event) await publishRunNotification({ event, root: options?.tree, machine: options?.machine });
  });
  try {
    const finished = await superviseRun(options, authority, {
    ...runtime, events, managed: true, processes,
    preflight: (plan, executables, mounts) => prepareRuntime(plan, executables, runtime.engine, mounts),
  }, (checked) => execute(checked, options, authority, runtime, processes, verifyListener));
    if (!('issues' in finished)) throw new RunError('RUN_START_FAILED', 'Managed run did not reconcile.');
    return finished;
  } finally {
    unsubscribe();
  }
}

// The steps of one managed run, in order. The stages in ./stages share their state through ctx.
async function execute(checked: Checked<Prepared>, options: Options, authority: Grant, runtime: Runtime,
  processes: Context['processes'], verifyListener: Context['verifyListener']): Promise<void> {
  const secretNames = collectPlanSecretNames(checked.plan);
  const resolvedSecrets = secretNames.length
    ? await resolveRunSecrets(secretNames, {
      root: checked.plan.inventory.tree.root,
      machine: options?.machine,
      signal: runtime.signal,
    })
    : new Map();
  const ctx = createContext(checked, options, authority, { ...runtime, resolvedSecrets }, processes, verifyListener);
  const { plan, run, order, workloads, builds, live, listeners, seeds, values, containers, cancel, signal, home, tmp } = ctx;
  let stopControl;
  let checkable = false;
  const control = startControl(ctx);
  const following = followContainers(ctx);

  try {
    stopControl = await openControl(run, signal, {
      check: async (batchSignal) => {
        if (!checkable) throw new RunError('CHECK_UNAVAILABLE', 'The run is not ready for checks.');
        return { checks: await executeChecks(ctx, batchSignal) };
      },
      status: () => ({ status: liveStatus(ctx) }),
      async extend(_signal, _replied, argument) {
        const seconds = Number(argument);
        const expiresAt = await run.extend((current) => {
          signal.throwIfAborted();
          return extendedExpiry(current, plan.instance, seconds, ctx.clock());
        });
        // The run may have begun to stop while the new expiry was being saved.
        signal.throwIfAborted();
        return { expiresAt };
      },
      exec: async (_signal, _replied, key) => ({ target: await authorizeExec(ctx, key) }),
      // Stops the run as a stop file does, once the reply that accepts the request has left.
      drain(_signal, replied) {
        void replied.then(() => cancel.abort());
        return { accepted: true };
      },
    });
    await Promise.all([mkdir(home, { mode: 0o700 }), mkdir(tmp, { mode: 0o700 })]);
    if (plan.identities?.length) await run.saveIdentities(values.identities);
    await launchListeners(ctx);
    await containers.prepare(order.filter(({ run }) => run === 'container'));
    const first = await signatures(ctx);
    ctx.lastWatch = first.watchesNow;
    await buildBatch(ctx, new Set(builds.map(({ id }) => id)), first.buildsNow, true);
    for (const workload of order) {
      if (workload.stage === 'build' || workload.stage === 'afterReady') continue;
      await checkDependencies(ctx, workload);
      await start(ctx, workload);
    }
    for (const [id, current] of live) await awaitReadiness(ctx, required(workloads, id), current);
    const failure = await health(ctx);
    if (failure) throw failure;
    const afterReady = order.filter(({ stage }) => stage === 'afterReady');
    for (const workload of afterReady) {
      await checkDependencies(ctx, workload);
      await start(ctx, workload);
    }
    if (afterReady.length) {
      const current = await health(ctx);
      if (current) throw current;
    }
    signal.throwIfAborted();
    const status = ctx.buildFailure ? 'degraded' : 'ready';
    checkable = true;
    await publish(ctx, status, ctx.buildFailure ? 'BUILD_FAILED' : null);
    if (!ctx.lastSummary) throw new RunError('RUN_START_FAILED', 'Missing readiness summary.');
    await ctx.onReady?.({
      version: runVersion, id: run.id, generation: run.generation, status,
      revision: plan.inventory.tree.kind === 'git' ? plan.inventory.tree.git.revision ?? null : null, ...ctx.lastSummary,
    });
    await captureContainerLogs(ctx);
    let probed = '';
    while (!signal.aborted) {
      await delay(ctx.pollMs, undefined, { signal });
      try {
        await reload(ctx);
      } catch (error) {
        if (signal.aborted) break;
        ctx.reloadFailure = error instanceof RunError ? error : new RunError(failureCode(error) ?? 'RELOAD_FAILED', 'Reload failed.');
      }
      const evidence = await health(ctx);
      const observed = evidence ? evidence.code + ' ' + evidence.step : '';
      if (observed !== probed && !signal.aborted) {
        probed = observed;
        run.emit('probe', { step: evidence?.step, outcome: evidence ? 'failed' : 'ready', code: evidence?.code });
      }
      const buildReason = ctx.buildFailure?.code === 'BUILD_RESTORE_PENDING' ? ctx.buildFailure.code
        : ctx.buildFailure && 'BUILD_FAILED';
      const reason = buildReason ?? ctx.reloadFailure?.code ?? evidence?.code;
      await publish(ctx, reason === 'RESOURCE_UNKNOWN' || reason === ownershipCode && evidence?.unavailable
        ? 'unknown' : reason ? 'degraded' : 'ready', reason, evidence?.step);
      await captureContainerLogs(ctx);
    }
  } catch (error) {
    if (!signal.aborted) {
      await publish(ctx, 'failed', failureCode(error) ?? 'RUN_START_FAILED', error instanceof RunError ? error.step : undefined).catch(() => {});
      throw error;
    }
    if (seeds.size && !ctx.lastSummary) await publish(ctx, 'starting', 'RUN_CANCELLED');
  } finally {
    cancel.abort();
    await Promise.all([stopControl?.(), ...[...listeners.values()].map(({ close }) => close())]);
    await control;
    await Promise.all([captureContainerLogs(ctx, true), following.close()]);
  }
  if (ctx.controlFailure) throw ctx.controlFailure;
}
