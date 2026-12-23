import type { Generation, Grant, Options, Runtime, Workload } from './contracts.ts';
import type { Checked } from '../supervisor.ts';
import type { Prepared } from '../preflight.ts';
import type { RunStatus } from '../journal.ts';
import { isData } from '../../data.ts';
import { RunError } from '../errors.ts';
import type { Context } from './contracts.ts';
import { join } from 'node:path';
import { containerLauncher } from '../containers.ts';
import { forwarders } from '../forwards.ts';
import { references, runtimeValues } from '../values.ts';

export const evidenceLifetime = 4_000;
export const timeout = (value: number | undefined, fallback: number): number => Math.min(value ?? fallback, 2 ** 31 - 1);
export const toObject = <T>(map: ReadonlyMap<string, T>): Record<string, T> => Object.fromEntries(map);

export function comparable(plan: Context['plan']): string {
  const { workloads, inputs, jobs, identities, instance, routes, checks, overlay } = plan;
  return JSON.stringify({ workloads, inputs, jobs, identities, instance, routes, checks, overlay, source: plan.inventory.source });
}

// The state that the stages of one managed run share. Every stage takes this object as its first argument.
export function createContext({ plan, executables, plugins, imageGrants, run, prepared, log, output }: Checked<Prepared>,
  options: Options, authority: Grant, runtime: Runtime, processes: Context['processes'],
  verifyListener: Context['verifyListener']): Context {
  if (!prepared || !log) throw new RunError('RUN_START_FAILED', 'Managed execution requires preflight and a private log.');
  const { root, order, workloads, jobs, paths, completed, watched, outputs, reloadClosure, builds, routeTargets } = prepared;
  const { engine, clock = Date.now, onReady, pollMs = 250 } = runtime;
  const endpoints: Context['endpoints'] = new Map();
  const live: Context['live'] = new Map();
  const fixtures: Context['fixtures'] = new Map();
  const listeners: Context['listeners'] = new Map();
  const seeds: Context['seeds'] = new Map();
  const jobStates: Context['jobStates'] = new Map([...jobs].map(([id, { status }]) => [id, { status }]));
  const values = runtimeValues(plan, workloads, endpoints, listeners, fixtures, runtime.secrets, runtime.resolvedSecrets);
  const passwords = [...Object.values(values.identities).map(({ password }) => password), ...values.secrets];
  const redact = (value: string) => passwords.reduce((text, password) => text.replaceAll(password, '[redacted]'), value);
  const cancel = new AbortController();
  const signal = runtime.signal ? AbortSignal.any([cancel.signal, runtime.signal]) : cancel.signal;
  // A workload that names an image plug-in gets its image from it. Every other one stays on the default source.
  const sourceFor = async (workload: Workload) => {
    const planned = workload.imageSource;
    if (!planned) return undefined;
    const {capability, ...identity} = planned;
    if (capability !== undefined && capability !== 'pull' && capability !== 'build') {
      throw new RunError('PROVIDER_CAPABILITY', 'Unsupported image capability.');
    }
    return (await import('../../plugins/image.ts')).pluginImageSource({
      ...workload, imageSource: {...identity, ...(capability && {capability})},
    }, {plugins, grants: imageGrants, root, ...(authority.imageSettings && {instances: authority.imageSettings}), signal});
  };
  const forward = engine?.forward?.bind(engine);
  const containers: Context['containers'] = engine ? containerLauncher(run, engine, values, undefined, prepared.mounts,
    forward ? forwarders({run, engine: {forward}, processes, signal}) : undefined, sourceFor, prepared.isolation) : {
      async prepare(workloads) { if (workloads.length) throw new RunError('ENGINE_UNAVAILABLE', 'Missing container engine.'); },
      async start() { throw new RunError('ENGINE_UNAVAILABLE', 'Missing container engine.'); },
      async restore() { throw new RunError('ENGINE_UNAVAILABLE', 'Missing container engine.'); },
    };
  const home = join(run.workPath, 'home');
  const tmp = join(run.workPath, 'tmp');
  const configuration = comparable(plan);
  const pins = JSON.stringify(executables);

  function carriesSensitive(data: Parameters<typeof references>[0], workload: Workload): boolean {
    return references(data).some(({ phase, field, target }) => {
      if (phase === 'identity') return field === 'password';
      if (phase === 'generated' || phase === 'secret') return true;
      if (phase === 'environment') {
        return carriesSensitive(workload.environment.find(({ key }) => key === field)?.value, workload);
      }
      if (phase !== 'output') return false;
      const provider = target && workloads.get(target);
      if (!provider) return true;
      const output = provider.outputValues?.[field];
      if (!output) return true;
      return output.sensitive || carriesSensitive(output.value, provider);
    });
  }
  const privateLogs = new Set(order.filter((workload) =>
    Object.values(workload.outputValues ?? {}).some(({ sensitive }) => sensitive) ||
    [...workload.environment.map(({ value }) => value), ...workload.argvData ?? [],
      ...workload.probe?.argv ?? []].some((data) => carriesSensitive(data, workload))).map(({ id }) => id));
  for (const id of privateLogs) output?.note(id, 'OUTPUT_WITHHELD');

  return {
    plan, plugins, run, log, output, options, authority, processes, verifyListener,
    root, order, workloads, jobs, paths, completed, watched, outputs, reloadClosure, builds, routeTargets,
    engine, clock, onReady, pollMs,
    endpoints, live, fixtures, listeners, seeds, jobStates, values, passwords, redact, containers,
    cancel, signal, home, tmp, configuration, pins, privateLogs,
    secretNames: (workload) => workload.environment.filter(({ value }) => carriesSensitive(value, workload)).map(({ key }) => key),
    failedBuilds: new Set(), pendingRestarts: new Set(), logCursors: new Map(),
    // Stages reassign the fields below while the run is live. Read and write them on the context:
    // a copy in a local variable goes stale.
    buildGeneration: 0, buildFailure: undefined, reloadFailure: undefined, lastSummary: undefined,
    lastBuild: new Map(), lastWatch: new Map(), pendingBuild: undefined, loggedAt: 0, controlFailure: undefined,
    state: 'starting',
  };
}

const workloadSummary = (live: Context['live']): Record<string, Generation> => toObject(new Map([...live].map(([id, current]) =>
  [id, { generation: current.generation, ...(current.child ? { pid: current.child.pid } : { id: current.id }) }])));

// What a live supervisor answers to a status request. It repeats what publish stores in the record,
// and never carries environment values, arguments, passwords or URLs.
interface LiveStatus {
  state: RunStatus; reason: string | null; step: string | undefined; generation: string; observedAt: number | undefined;
  buildGeneration: number; jobs: Record<string, import('./contracts.ts').JobState>; workloads: Record<string, Generation>;
}
export function liveStatus(ctx: Context): LiveStatus {
  const { reason = null, step, at } = ctx.lastSummary?.evidence ?? {};
  return {
    state: ctx.signal.aborted ? 'stopping' : ctx.state, reason, step, generation: ctx.run.generation, observedAt: at,
    buildGeneration: ctx.buildGeneration, jobs: toObject(ctx.jobStates), workloads: workloadSummary(ctx.live),
  };
}

export function publish(ctx: Context, status: RunStatus, reason: string | null = null, step?: string): Promise<void> {
  const { clock, endpoints, listeners, run, jobStates, seeds, live } = ctx;
  const observedAt = clock();
  ctx.state = status;
  ctx.lastSummary = {
    endpoints: [...endpoints.values()].flat(),
    listeners: [...listeners.values()].map(({ id, host, port, origin }) => ({ id, host, port, origin })),
    log: run.logPath, buildGeneration: ctx.buildGeneration, jobs: toObject(jobStates),
    ...(seeds.size && { seeds: toObject(seeds) }),
    workloads: workloadSummary(live),
    evidence: { at: observedAt, validUntil: observedAt + evidenceLifetime, generation: run.generation, reason, step },
  };
  const snapshot: unknown = JSON.parse(JSON.stringify(ctx.lastSummary));
  if (!isData(snapshot) || !snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    throw new RunError('RUN_STORE_INVALID', 'Invalid run summary.');
  }
  return run.update(status, snapshot);
}

export async function captureContainerLogs(ctx: Context, force = false): Promise<void> {
  const { engine, log, clock, run, privateLogs, redact, logCursors } = ctx;
  // An engine that can stream fills the output records itself. See followContainers.
  const records = engine?.follow ? undefined : ctx.output;
  if (!engine?.logs || (log.full && !records) || !force && clock() - ctx.loggedAt < 2_000) return;
  ctx.loggedAt = clock();
  for (const { kind, id, logical } of run.resources()) {
    if (kind !== 'container' || (log.full && !records) || privateLogs.has(logical)) continue;
    try {
      const raw = await run.inspectResource(kind, id, (expected) => engine.logs(id, expected));
      if (!raw) continue;
      const output = redact(raw);
      const last = logCursors.get(id);
      const overlap = last ? output.lastIndexOf(last) : -1;
      const added = overlap === -1 ? output : output.slice(overlap + (last?.length ?? 0));
      log.append(Buffer.from(added));
      if (last && overlap === -1) records?.note(logical, 'OUTPUT_INTERRUPTED');
      records?.write(logical, 'combined', Buffer.from(added));
      const lastLine = output.lastIndexOf('\n', output.length - (output.endsWith('\n') ? 2 : 1));
      logCursors.set(id, output.slice(lastLine + 1));
    } catch {
      // Diagnostics can be unavailable when the engine or logging driver is unavailable.
    }
  }
}

export function required<T>(map: ReadonlyMap<string, T>, key: string): T {
  const item = map.get(key);
  if (item === undefined) throw new RunError('RESOURCE_MISSING', 'Missing required run state.', {step: key});
  return item;
}
