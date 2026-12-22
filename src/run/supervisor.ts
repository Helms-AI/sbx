import { newIdentity } from '../domain/identity.ts';
import type { PlanRequest } from '../plan/compiler.ts';
import type { Authority, ApprovedPlan } from '../trust/contracts.ts';
import type { Catalog } from '../providers/registry.ts';
import type { RuntimeFactory } from '../plugins/runtime-port.ts';
import type { CreationEngine, Run } from './controller.ts';
import type { Publication } from './docker-contracts.ts';
import type { Events, RunEvent } from './events.ts';
import type { RunRecord } from './journal.ts';
import { failureCode, type Reason, type Resolution, type Recovery, type RecoveryEngine } from './recovery.ts';
import { mkdir, realpath } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { DiscoveryError } from '../errors.ts';
import { openRunStore } from '../store/index.ts';
import { withApprovedPlan } from '../trust/index.ts';
import { callControl } from './control.ts';
import { RunError } from './errors.ts';
import { eligible, expiryReason, reconcile } from './recovery.ts';
import { createEvents, runEmitter } from './events.ts';
import { runVersion, scopedTree, selectRun } from './store.ts';
import { launchContainers } from './containers.ts';
import { lifetimeOf } from './lifetime.ts';
import { openEventLog, openRunLog } from './logs.ts';
import { openOutput, type OutputWriter } from './output.ts';
import { reopenProvider } from './providers.ts';

import { issue, journalController, move } from './controller.ts';

const drainTimeout = 2_000;

interface Service<TIntent extends object, TPrepared> {
  store: string;
  engine?: (CreationEngine<TIntent> & RecoveryEngine) | undefined;
  processes?: Recovery['processes'];
  clock?: () => number;
  managed?: boolean;
  createStore?: boolean;
  ttlSeconds?: number | undefined;
  preflight?(plan: ApprovedPlan['plan'], executables: ApprovedPlan['executables'], mounts: ApprovedPlan['mounts']): TPrepared | Promise<TPrepared>;
  events?: Pick<Events<RunEvent>, 'publish'>;
}
export interface Checked<TPrepared> extends Omit<ApprovedPlan, 'report' | 'mounts'> {
  run: Run;
  prepared: TPrepared | undefined;
  log: ReturnType<typeof openRunLog> | undefined;
  output?: OutputWriter | undefined;
}
interface Started<T> { record: RunRecord; result: T }
interface Containers { publications: (Publication & {workload: string})[] }
interface Cleanup extends Pick<Recovery, 'engine' | 'processes'> {
  legacy?(): Recovery | Promise<Recovery>;
  registry?: Catalog<RuntimeFactory>;
}
interface Target extends Cleanup { store: string; tree?: string; id?: string }
interface Collection extends Target { apply?: boolean; clock?: () => number }
interface Unresolved { id: string; issues: {code: string; message: string}[] }
export interface Report {
  version: 1;
  apply: boolean;
  candidates: {id: string; reason: Reason}[];
  results: (Resolution | Unresolved)[];
}

export async function superviseRun<TIntent extends object, TPrepared, TResult>(options: PlanRequest, authority: Authority, {
  store: path, engine, processes, clock = Date.now, managed = false, preflight, createStore = false, events: observers, ttlSeconds: requested,
 }: Service<TIntent, TPrepared>, effect: (checked: Checked<TPrepared>) => Promise<TResult> | TResult):
  Promise<Started<TResult> | Resolution> {
  return withApprovedPlan(options, authority, async ({ plan, executables, plugins, mounts, imageGrants }) => {
    // Refused before anything is recorded. The approved plan itself stays as it was reviewed.
    const ttlSeconds = lifetimeOf(plan.instance, requested);
    const prepared = await preflight?.(plan, executables, mounts);
    const { root: tree } = plan.inventory.tree;
    const git = 'git' in plan.inventory.tree ? plan.inventory.tree.git : undefined;
    const grantStore = await realpath(authority.grantStore);
    const store = await openRunStore(path, {
      initialize: true, create: createStore, roots: [tree, git?.commonDir, grantStore].filter((root) => root !== undefined),
    });
    const createdAt = clock();
    const { expireWhenTreeVanishes } = plan.instance;
    if (!store.id) throw new RunError('RUN_STORE_INVALID', 'The run store has no identity.');
    const record: RunRecord = {
      version: runVersion, id: newIdentity('run'), storeId: store.id, generation: newIdentity('generation'), tree,
      revision: git?.revision ?? null, createdAt, expiresAt: ttlSeconds === undefined ? null : createdAt + ttlSeconds * 1000,
      expireWhenTreeVanishes, status: 'starting', engine: null, resources: [], processes: [],
    };
    // The instance behind each port, as this machine resolved it. Cleanup reopens it from here.
    if (authority.providers) record.providers = authority.providers;
    if (managed) record.managed = true;
    return store.lock(record.id, async () => {
      await store.save(record);
      const events = createEvents();
      if (observers) events.subscribe(observers.publish);
      const emit = runEmitter(events, record, clock);
      const controller = journalController(store, record, engine, emit, plan);
      let log;
      let eventLog;
      let output;
      try {
        if (managed) {
          log = openRunLog(controller.run.logPath);
          output = openOutput(store.outputPath(record.id), [
            ...plan.workloads.filter(({ active }) => active), ...plan.jobs.filter(({ status }) => status !== 'inactive'),
          ].map(({ id }) => id), clock);
          eventLog = openEventLog(store.eventsPath(record.id));
          if (!eventLog) throw new RunError('RUN_LOG_INVALID', 'Could not open the run event log.');
          events.subscribe(eventLog.append);
          await mkdir(controller.run.workPath, { mode: 0o700 });
        }
        emit('status', { from: null, to: 'starting', reason: null });
        const result = await effect({ plan, executables, plugins, imageGrants, run: controller.run, prepared, log, output });
        await controller.close();
        if (managed) return await reconcile(store, record, { engine, processes, emit, sender: true });
        await move(store, record, 'unknown', emit);
        return { record, result };
      } catch (error) {
        await controller.close().catch(() => {});
        const failure = error instanceof RunError || error instanceof DiscoveryError
          ? error : new RunError('RUN_START_FAILED', 'The run stopped during startup.');
        try {
          const { issues } = await reconcile(store, record, { engine, processes, emit, sender: true }, 'failed');
          Object.assign(failure, {issues});
        } catch {
          Object.assign(failure, {issues: [issue('REMOVE_FAILED')]});
        }
        Object.assign(failure, {runId: record.id});
        if (record.summary?.['seeds']) Object.assign(failure, {seeds: record.summary['seeds']});
        if (managed) Object.assign(failure, {log: controller.run.logPath});
        throw failure;
      } finally {
        log?.close();
        output?.close();
        eventLog?.close();
      }
    }, true);
  });
}

export function startDockerRun<TIntent extends object>(options: PlanRequest, authority: Authority,
  runtime: Service<TIntent, never> & {engine: import('./containers.ts').Engine}): Promise<Started<Containers> | Resolution> {
  return superviseRun(options, authority, runtime, ({ plan, run }) => launchContainers(plan, run, runtime.engine));
}

// Cleanup follows the journal, not today's settings: it reopens the providers the run recorded. A
// runtime the caller hands in is an explicit override. `legacy` supplies the runtimes for a record
// written before providers were journaled. The engine identity is checked before anything is removed.
async function withRecorded<T>(record: RunRecord, { engine, processes, registry, legacy }: Cleanup,
  effect: (runtime: Recovery) => Promise<T>): Promise<T> {
  const recorded = record.providers ?? {};
  const opened: {close(): void}[] = [];
  function open(port: 'runtime' | 'processes'): ReturnType<typeof reopenProvider> {
    const binding = recorded[port];
    if (!binding) return undefined;
    const runtime = reopenProvider(binding, registry);
    if (runtime && 'close' in runtime) opened.push(runtime);
    return runtime;
  }
  try {
    const old = (engine === undefined && !recorded.runtime) || (processes === undefined && !recorded.processes)
      ? await legacy?.() : undefined;
    const backend = engine ?? (recorded.runtime ? open('runtime') : old?.engine);
    const children = processes ?? (recorded.processes ? open('processes') : old?.processes);
    if ((backend && !('identify' in backend)) || (children && 'identify' in children)) {
      throw new RunError('PROVIDER_CAPABILITY', 'The recorded runtime cannot fill this port.');
    }
    return await effect({engine: backend, processes: children});
  } finally {
    for (const runtime of opened) runtime.close?.();
  }
}

export async function downRun({ store: path, tree: input, id: requested, ...providers }: Target): Promise<Resolution> {
  const tree = await scopedTree(input);
  const store = await openRunStore(path, { roots: [tree] });
  const record = await selectRun(store, tree, requested);
  const { id } = record;
  const drain = () => store.lock(id, async () => {
    const current = await store.read(id);
    return withRecorded(current, providers, (runtime) => reconcile(store, current, runtime));
  });
  try {
    return await drain();
  } catch (error) {
    if (failureCode(error) !== 'RUN_BUSY' || !record.managed) throw error;
  }
  // A live supervisor holds the lock. Ask it to stop over its control endpoint. Without an authenticated
  // acceptance in time, leave the stop file it also watches. Either way the wait below is the same.
  const deadline = Date.now() + 20_000;
  const accepted = await callControl(store, record, 'drain', drainTimeout)
    .then(({statusCode, result}) => statusCode === 200 && result['accepted'] === true, () => false);
  if (!accepted) await store.requestStop(id);
  while (true) {
    try {
      return await drain();
    } catch (error) {
      if (failureCode(error) !== 'RUN_BUSY' || Date.now() >= deadline) throw error;
    }
    await delay(100);
  }
}

export async function collectRuns({ store: path, tree: input, apply = false, clock = Date.now, ...providers }: Collection): Promise<Report> {
  const tree = await scopedTree(input);
  const store = await openRunStore(path, { roots: [tree] });
  const report: Report = { version: runVersion, apply, candidates: [], results: [] };
  for (const id of await store.ids()) {
    try {
      if ((await store.read(id)).tree !== tree) continue;
      await store.lock(id, async () => {
        const record = await store.read(id);
        if (record.status === 'stopped') return;
        await withRecorded(record, providers, async (opened) => {
          const runtime = { ...opened, clock, workPath: store.workPath };
          const reason = await eligible(record, clock, runtime);
          if (!reason) return;
          report.candidates.push({ id, reason });
          if (apply) report.results.push(await reconcile(store, record, runtime));
        });
      });
    } catch (error) {
      if (failureCode(error) === 'RUN_BUSY') {
        const active = await store.read(id);
        const reason = active.managed && await expiryReason(active, clock);
        if (!reason) continue;
        report.candidates.push({ id, reason });
        if (!apply) continue;
        try {
          report.results.push(await downRun({ store: path, tree, id, ...providers }));
          continue;
        } catch (downError) {
          error = downError;
        }
      }
      report.results.push({ id, issues: [{ code: failureCode(error) ?? 'RUN_FAILED', message: 'Could not read or reconcile this run.' }] });
    }
  }
  return report;
}
