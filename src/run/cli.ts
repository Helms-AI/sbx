import { once } from 'node:events';
import type { CommandInput, Values } from '../commands/dispatch.ts';
import type { Flags, Instance, Opened, Engine } from '../wiring/bindings.ts';
import type { Recovery, Resolution } from './recovery.ts';
import type { Report } from './supervisor.ts';
import type { RunListing } from './query.ts';
import type { RunRecord } from './journal.ts';
import type { Data } from '../compose/yaml.ts';
import { asEngine, asProcesses } from '../wiring/index.ts';

type PlannedIntent = Awaited<ReturnType<NonNullable<Engine>['plan']>>[number];
interface RunValues extends Pick<Values, 'tree' | 'config' | 'compose' | 'input' | 'profile' | 'apply' | 'all' | 'watch' |
  'plugin-store' | 'since' | 'heartbeat' | 'usage' | 'run-store' | 'grant-store' | 'docker-socket' | 'ttl' | 'detach' | 'follow' | 'workload'> { seed?: number }
interface Selection { store: string; tree?: string; all?: boolean; id?: string }
type Cleanup = Report | (Resolution & {version: 1});
type Stopped = Pick<RunRecord, 'id' | 'generation' | 'status'> & {
  version: 1; revision: RunRecord['revision']; seeds: Data | undefined;
};
export type Result = RunListing | Cleanup | Stopped | undefined |
  Awaited<ReturnType<typeof readRunLogins | typeof readRunLog | typeof checkRun | typeof readRunStatus | typeof extendRun>>;
import { lstat } from 'node:fs/promises';
import { DiscoveryError } from '../errors.ts';
import { readOverlay } from '../plan/config.ts';
import { defaultGrantStore, defaultRunStore } from '../stores.ts';
import { engineFlags, instanceOptions, loadWiring, openInstance, resolvePort, resolveProviders } from '../wiring/index.ts';
import { checkRun } from './checks.ts';
import { startDetached } from './detach.ts';
import { RunError } from './errors.ts';
import { extendRun } from './extend.ts';
import { followRunLog } from './follow.ts';
import { readRunLogins } from './logins.ts';
import { readRunLog } from './logs.ts';
import { listRuns, runWorkloads } from './runtime.ts';
import { readRunStatus, watchRunEvents } from './status.ts';
import { watchRuns } from './watch.ts';
import { collectRuns, downRun } from './supervisor.ts';
import { runVersion, scopedTree } from './store.ts';

const absent = (path: string) => lstat(path).then(() => false, (error: unknown) => {
  if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return true;
  throw error;
});

// The default run store appears with the first `up`. A store the caller names must exist.
async function beforeFirstRun(command: string, values: RunValues): Promise<RunListing | Report> {
  if (!values.all) await scopedTree(values.tree);
  if (command === 'ls') return { version: runVersion, runs: [], pending: [] };
  if (command === 'gc') return { version: runVersion, apply: Boolean(values.apply), candidates: [], results: [] };
  throw new DiscoveryError('RUN_NOT_FOUND', 'No run has been recorded yet.');
}

// The same command line for the supervisor. `=` keeps a value that starts with a dash.
const detachedArguments = (values: RunValues): string[] => Object.entries(values)
  .filter(([name, value]) => name !== 'detach' && value !== undefined && value !== false)
  .flatMap(([name, value]) => (value === true ? [`--${name}`] : [value].flat().map((item) => `--${name}=${item}`)));

// A stream ends on Ctrl-C, or once its reader has gone away.
// Prints a line and waits while the reader of standard output is behind.
async function writeSlowly(write: CommandInput['out'], line: string, signal: AbortSignal): Promise<void> {
  write(line);
  if (process.stdout.writableNeedDrain && !signal.aborted) await once(process.stdout, 'drain', { signal }).catch(() => {});
}

async function untilInterrupted(stream: (signal: AbortSignal) => Promise<void>): Promise<void> {
  const stop = new AbortController();
  const cancel = () => stop.abort();
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  process.stdout.on('error', cancel);
  try {
    await stream(stop.signal);
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
    process.stdout.off('error', cancel);
  }
}

export async function runCommand(command: string, values: RunValues, id: string | undefined, launcher: CommandInput['launcher'],
  onReady: CommandInput['print'], write: CommandInput['out']): Promise<Result> {
  const options = { store: values['run-store'] ?? defaultRunStore(), ...(values.tree !== undefined && {tree: values.tree}), ...(values.all !== undefined && {all: values.all}), ...(id !== undefined && {id}) };
  if (command === 'watch') {
    await untilInterrupted((signal) => watchRuns({
      ...options, signal, write, mayBeAbsent: values['run-store'] === undefined, ...(values.since !== undefined && { since: values.since }),
      ...(values.heartbeat !== undefined && { heartbeatMs: Number(values.heartbeat) * 1_000 }),
      ...(values.usage !== undefined && { usageMs: Number(values.usage) * 1_000, behind: () => process.stdout.writableNeedDrain }),
    }));
    return;
  }
  if (command !== 'up' && values['run-store'] === undefined && await absent(options.store)) {
    return beforeFirstRun(command, values);
  }
  if (command === 'ls') return listRuns(options);
  if (command === 'logins') return readRunLogins(options);
  if (command === 'logs') {
    if (!id) throw new DiscoveryError('RUN_NOT_FOUND', 'Expected a run ID.');
    if (!values.follow) return readRunLog({ ...options, id });
    await untilInterrupted((signal) => followRunLog({
      ...options, id, signal, write: (line) => writeSlowly(write, line, signal), workload: values.workload, since: values.since,
    }));
    return;
  }
  if (command === 'check') return checkRun(options);
  if (command === 'extend') {
    if (!id) throw new DiscoveryError('RUN_NOT_FOUND', 'Expected a run ID.');
    return extendRun({ ...options, id, seconds: Number(values.ttl) });
  }
  if (command === 'status') {
    if (!values.watch) return readRunStatus(options);
    await untilInterrupted((signal) => watchRunEvents({ ...options, signal, write }));
    return;
  }

  if (command === 'up' && values.detach) {
    if (!launcher) throw new RunError('RUN_START_FAILED', 'Could not start the run supervisor.');
    await startDetached({ launcher, args: detachedArguments(values), write });
    return;
  }

  const flags = engineFlags(values);
  if (command !== 'up') return cleanUp(command, options, values, flags);
  // Only `up` reads the checkout's settings.
  const effectiveProfile = values.profile ?? await scopedTree(values.tree)
    .then((root) => readOverlay(root, values.config, { check: false }))
    .then(({ data }) => (data && typeof data === 'object' && !Array.isArray(data) && typeof data['defaultProfile'] === 'string' ? data['defaultProfile'] : undefined))
    .catch(() => undefined);
  const providers = await resolveProviders({
    tree: values.tree, profile: effectiveProfile, flags, pluginStore: values['plugin-store'],
  });
  const engine = providers.open('runtime');
  // The platform's own evidence source is the default. Another one is used only when settings bind it.
  const evidence = providers.evidence.source.layer === 'builtin' ? undefined : providers.open('evidence');
  const stop = new AbortController();
  const cancel = () => stop.abort();
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  try {
    let reported = false;
    const authority = {
      launcher, grantStore: values['grant-store'] ?? defaultGrantStore(), providers: providers.records,
      plugins: providers.plugins, pluginStore: values['plugin-store'], imageSettings: instanceOptions(providers.wiring),
    };
    const processes = providers.open('processes');
    const { record, issues } = await runWorkloads<PlannedIntent>(values, authority, {
      ...options, ...(engine && { engine }), ...(processes && { processes }), createStore: values['run-store'] === undefined,
      ...(values.ttl !== undefined && { ttlSeconds: Number(values.ttl) }),
      ...(evidence && { verifyListener: evidence.listenerOwned }),
      signal: stop.signal, onReady: (result) => { reported = true; onReady(result); },
    });
    const log = record.summary?.['log'];
    if (issues.length) throw new RunError('RUN_CLEANUP_PENDING', 'The run stopped with cleanup pending.',
      { runId: record.id, ...(typeof log === 'string' && { log }), issues });
    if (reported) return undefined;
    const { id, generation, revision, status } = record;
    return { version: runVersion, id, generation, revision, status, seeds: record.summary?.['seeds'] };
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
    engine?.close();
    await evidence?.close?.();
  }
}

// `down` and `gc` follow the journal: each run names the provider that made it, and that provider is
// reopened. `--docker-socket` overrides the recorded engine. The machine's settings must still parse,
// but their bindings are used only for a run recorded before providers were journaled. The
// checkout's settings are never read.
async function cleanUp(command: string, options: Selection, values: RunValues, flags: Flags): Promise<Cleanup> {
  const wiring = await loadWiring({
    tree: values.tree, profile: values.profile, flags, repo: false, pluginStore: values['plugin-store'],
  });
  const opened: NonNullable<Opened>[] = [];
  const open = (instance: Pick<Instance, 'type' | 'options'>) => {
    const runtime = openInstance(wiring, instance);
    if (runtime) opened.push(runtime);
    return runtime;
  };
  let bound: Recovery | undefined;
  const legacy = () => bound ??= {
    engine: asEngine(open(resolvePort(wiring, 'runtime').instance)), processes: asProcesses(open(resolvePort(wiring, 'processes').instance)),
  };
  try {
    const cleanup = { ...options, engine: flags.runtime && asEngine(open(flags.runtime)), registry: wiring.registry, legacy };
    return command === 'down'
      ? { version: runVersion, ...await downRun(cleanup) }
      : await collectRuns({ ...cleanup, apply: Boolean(values.apply) });
  } finally {
    for (const runtime of opened) if ('close' in runtime) runtime.close?.();
  }
}
