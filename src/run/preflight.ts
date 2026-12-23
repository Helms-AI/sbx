import type { SourceLocation } from '../errors.ts';
import type { Plan, Workload, Edge, Generated, PlannedJob, Value } from '../plan/contracts.ts';
import type { ApprovedPlan, Mount } from '../trust/contracts.ts';
import type { Engine } from './containers.ts';
import type { Isolation } from '../plan/overlay.ts';
export type Build = PlannedJob & {inputs: string[]; exclude: string[]; outputs: string[]};
export interface Prepared {
  root: string;
  order: Workload[];
  workloads: Map<string, Workload>;
  jobs: Map<string, PlannedJob>;
  paths: Map<string, string>;
  completed: Set<string>;
  watched: Set<string>;
  outputs: string[];
  reloadClosure(ids: Iterable<string>): Workload[];
  routeTargets: Map<string, string>;
  mounts: Map<string, Omit<Mount, 'id'>>;
  isolation?: Isolation;
  builds: Build[];
}
import { join, resolve } from 'node:path';
import { RunError } from './errors.ts';
import { isWithin } from '../files.ts';
import { validateContainer } from './containers.ts';
import { fixtureFields } from './exports.ts';
import { validateProbe } from './probes.ts';
import { supports } from './providers.ts';
import { references, unsupported } from './values.ts';

export const edgesOf = (workload: Workload): Edge[] => [...workload.dependencies, ...workload.references];
export const targetOf = (edge: Edge): string => edge.effectiveTarget ?? edge.target;
const managedEnv = new Set(['HOME', 'TMPDIR', 'TMP', 'TEMP', 'SBX_RUN_ID', 'SBX_HOST', 'SBX_PORT',
  'SBX_BUILD_STAGE', 'SBX_FIXTURE_EXPORTS', 'SBX_TLS_DIR', 'SBX_TLS_OUTPUT']);

// Publishing and restoring replace each output as a whole, so an output must not hold anything the run reads.
function protectSources(plan: Plan, root: string, workloads: Workload[], builds: Build[]): void {
  const {source} = plan.inventory;
  const sources = [
    plan.overlay, 'path' in source ? source.path : undefined, ...('files' in source ? source.files : []),
    ...plan.instance.listeners.flatMap(({ tls }) => tls === 'off' || tls.provider || !('cert' in tls) ? [] : [tls.cert, tls.key, tls.ca]),
    ...Object.values(plan.inputs).filter(({ type }) => type === 'file')
      .flatMap(({ default: path, value: chosen, values }) => [path, chosen, ...values]),
    ...workloads.flatMap(({ watch }) => watch ?? []),
    ...plan.inventory.workloads.flatMap(({environmentFiles}) => environmentFiles.map(({path}) => path)),
    ...builds.flatMap(({ id, inputs }) => [...inputs, workloads.find((workload) => workload.id === id)?.cwd]),
  ].filter((path): path is string => typeof path === 'string' && !!path).map((path) => resolve(root, path));
  for (const { id, outputs } of builds) {
    if (outputs.some((output) => sources.some((source) => isWithin(output, source)))) {
      unsupported('A build output cannot contain a build input or directory, a watched path, or a file the plan reads.',
        workloads.find((workload) => workload.id === id)?.location);
    }
  }
}

export function prepareRuntime(plan: Plan, executables: ApprovedPlan['executables'], engine?: Engine,
  granted: Mount[] = []): Prepared {
  const workloads = new Map(plan.workloads.filter(({ active, run }) => active && run && ['native', 'container', 'seed'].includes(run))
    .map((workload) => [workload.id, workload]));
  const jobs = new Map(plan.jobs.filter(({ status }) => status !== 'inactive').map((job) => [job.id, job]));
  const paths = new Map(executables.map(({ id, phase, path }) => [phase + ':' + id, path]));
  const root = plan.inventory.tree.root;
  const skipped = (id: string) => jobs.get(id)?.status === 'skipped';
  const scheduled = [...workloads.values()].filter(({ id }) => !skipped(id));
  const completed = new Set<string>();
  for (const workload of scheduled) {
    for (const edge of edgesOf(workload)) {
      const target = workloads.get(targetOf(edge));
      if (edge.condition === 'completedSuccessfully' && target?.run === 'container') completed.add(target.id);
    }
    if (workload.role === 'job' && workload.run === 'container') completed.add(workload.id);
  }

  function validateReferences(data: (Value | Generated | string | undefined)[], location: SourceLocation,
    run: string | undefined, inputOnly = false): void {
    for (const part of data.flatMap(references)) {
      if (inputOnly && part.phase !== 'input') unsupported('A certificate provider may only reference plan inputs.', location);
      if (part.phase === 'input' && plan.inputs[part.field]?.value === undefined && plan.inputs[part.field]?.default === undefined) {
        unsupported('Provide a default or --input value for each input the run uses.', location);
      }
      if (run === 'container' && part.phase === 'input' && plan.inputs[part.field]?.type === 'file') {
        unsupported('A host file input cannot be passed into a container without an approved mount.', location);
      }
      if (!['hostEndpoint', 'containerEndpoint', 'output'].includes(part.phase)) continue;
      const target = part.target && workloads.get(part.target);
      if (!target) unsupported('A missing or inactive workload cannot supply a live runtime value.', location);
      if (skipped(target.id) || completed.has(target.id) || target.role === 'job') {
        unsupported('A one-shot or skipped workload cannot supply a live runtime value.', location);
      }
    }
  }
  // An engine without the machines a plan asks for would run its containers with less separation than was approved.
  const isolation = plan.capabilities.network?.isolation;
  const contained = scheduled.find(({ run }) => run === 'container');
  if (isolation && contained && engine && !supports(engine, isolation)) {
    throw new RunError('PROVIDER_CAPABILITY', `The ${engine.type} engine cannot provide "${isolation}", which this plan asks for.`,
      { location: contained.location });
  }
  const usesHostProcesses = scheduled.some(({ run }) => run === 'native') ||
    plan.instance.listeners.some(({ tls }) => tls !== 'off' && tls.provider) || plan.checks.some(({ argv }) => argv);
  if (usesHostProcesses && !['darwin', 'linux'].includes(process.platform)) {
    unsupported('Native process groups require macOS or Linux.');
  }
  for (const { id, bind, port, tls, location } of plan.instance.listeners) {
    if (bind !== '127.0.0.1' || port !== 'auto') {
      unsupported('Listeners require automatically assigned ports on 127.0.0.1.', location);
    }
    if (tls === 'off' || !tls.provider) continue;
    if (!paths.has('certificateProvider:' + id)) unsupported('Resolve the certificate provider through the grant.', location);
    validateReferences(tls.provider.argv, location, 'native', true);
  }
  const routeTargets = new Map(plan.workloads.map(({ id, replacement }) => [id, replacement ?? id]));
  for (const { target, location } of plan.routes) {
    if (!target) continue;
    const workload = workloads.get(routeTargets.get(target) ?? target);
    if (!workload || workload.role === 'job' || skipped(workload.id) || completed.has(workload.id) ||
        workload.run === 'native' && workload.probe?.kind !== 'http' ||
        workload.run === 'container' && workload.ports.filter(({ protocol }) => protocol === 'tcp').length !== 1) {
      unsupported('A gateway route needs one live TCP publication or a native HTTP readiness probe.', location);
    }
  }
  if (plan.checks.length > 32) unsupported('Declare at most 32 checks per run.', plan.checks[32]?.location);
  for (const { id, argv, environment, url, location } of plan.checks) {
    if (argv && !paths.has('check:' + id)) unsupported('Resolve the check executable through the grant.', location);
    if (Object.keys(environment).some((key) => managedEnv.has(key))) {
      unsupported('A check cannot replace runtime-managed environment variables.', location);
    }
    validateReferences([url, ...argv ?? [], ...Object.values(environment)], location, 'check');
  }
  const outputs: string[] = [];
  const builds: Build[] = [];
  const mounts: Prepared['mounts'] = new Map();
  for (const workload of scheduled) {
    const { id, location, endpoint, probe } = workload;
    const job = jobs.get(id);
    if (job?.status === 'conditional') unsupported('Set a default for the conditional job input.', location);
    if (job?.seed) {
      if (completed.has(job.seed.database)) unsupported('The seed database container must keep running.', location);
      if (!supports(engine, 'exec')) unsupported('Seeding requires container exec on the accepted local engine.', location);
      continue;
    }
    if (workload.role === 'job' && endpoint) unsupported('A one-shot native job cannot publish an endpoint.', location);
    if (workload.role === 'job' && fixtureFields(workload).length) unsupported('Fixture exports require a long-running workload.', location);
    if (workload.run === 'container') {
      if (!engine) unsupported('Provide an explicitly accepted Docker socket for container workloads.', location);
      validateContainer(workload, engine);
      if (workload.mount) {
        // A host directory reaches a container only as the exact row the grant holds.
        const source = join(root, workload.mount.path);
        const mount = granted.find((row) => row.id === id && row.source === source && row.target === workload.mount?.target);
        if (!mount || !isWithin(root, source)) {
          throw new RunError('TRUST_MOUNT', 'The mount capability is outside the approved grant.', { location });
        }
        if (!supports(engine, 'mount')) unsupported('This engine cannot mount a directory of the tree.', location);
        mounts.set(id, { source, target: mount.target });
      }
      if ((completed.has(id) || probe?.kind === 'argv' || probe && !probe.kind && !probe.disabled &&
          probe.test?.[0] !== 'NONE') && !supports(engine, 'state')) unsupported('This engine cannot report workload state.', location);
      if (completed.has(id) && workload.ports.length) unsupported('A one-shot container cannot publish an endpoint.', location);
    } else {
      if (endpoint && (endpoint.bind !== '127.0.0.1' || endpoint.port !== 'auto' || endpoint.protocol !== 'tcp')) {
        unsupported('Native endpoints require automatically assigned TCP ports on 127.0.0.1.', location);
      }
      if (!paths.has('native:' + id) || probe?.kind === 'argv' && !paths.has('probe:' + id)) {
        unsupported('Resolve every host executable through the grant.', location);
      }
      if (workload.environment.some(({ key, action }) => action !== 'drop' && managedEnv.has(key))) {
        unsupported('Use the runtime-managed environment variables without declaring replacement values for them.', location);
      }
    }
    validateProbe(workload);
    const data = [
      ...workload.argvData ?? [], ...probe?.argv?.filter((arg) => typeof arg === 'object') ?? [], probe?.url,
      ...workload.environment.map(({ value }) => value),
      ...Object.values(workload.outputValues ?? {}).map(({ value }) => value),
    ];
    validateReferences(data, location, workload.run);
    for (const edge of edgesOf(workload)) {
      const target = workloads.get(targetOf(edge));
      if (edge.condition === 'healthy' && target && !skipped(target.id) &&
          (!target.probe || target.probe.disabled || target.probe.test?.[0] === 'NONE' || completed.has(target.id))) {
        unsupported('A healthy dependency requires a configured readiness probe.', edge.location);
      }
    }
    if (job?.stage === 'build') {
      const local = (key: 'inputs' | 'exclude' | 'outputs') => (job[key] ?? []).map((path) => join(root, path));
      const build = { ...job, inputs: local('inputs'), exclude: local('exclude'), outputs: local('outputs') };
      for (const output of build.outputs) {
        if (output === root || outputs.some((other) => isWithin(output, other) || isWithin(other, output))) {
          unsupported('Build outputs must be distinct, nonoverlapping paths below the checkout root.', location);
        }
        outputs.push(output);
      }
      builds.push(build);
    }
  }
  protectSources(plan, root, [...workloads.values()], builds);
  const order: Workload[] = [];
  const visited = new Set<string>();
  function visit(workload: Workload): void {
    if (skipped(workload.id) || visited.has(workload.id)) return;
    visited.add(workload.id);
    for (const edge of edgesOf(workload)) {
      const target = workloads.get(targetOf(edge));
      if (target) visit(target);
    }
    order.push(workload);
  }
  scheduled.forEach(visit);

  const watched = new Set(order.filter(({ watch, role }) => watch?.length && role !== 'job').map(({ id }) => id));
  const reloadRoots = new Set([...watched, ...builds.flatMap(({ consumers }) => consumers ?? [])]);
  function reloadClosure(ids: Iterable<string>): Workload[] {
    const selected = new Set(ids);
    for (const workload of order) {
      if (edgesOf(workload).some((edge) => selected.has(targetOf(edge)) &&
          (edge.restart || workload.references.includes(edge)))) selected.add(workload.id);
    }
    return order.filter(({ id }) => selected.has(id));
  }
  for (const workload of reloadClosure(reloadRoots)) {
    if (workload.run !== 'native' || workload.role === 'job') {
      unsupported('Reload consumers and restart dependents must be long-running native workloads.', workload.location);
    }
  }
  return {
    root, order, workloads, jobs, paths, completed, watched, outputs, reloadClosure, routeTargets, mounts, ...(isolation && { isolation }),
    builds: order.flatMap(({ id }) => builds.filter((build) => build.id === id)),
  };
}
