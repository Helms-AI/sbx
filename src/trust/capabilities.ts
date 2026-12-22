import type { SourceLocation } from '../errors.ts';
import type { Plan, Workload, Value, Generated } from '../plan/contracts.ts';
import type { Pin } from '../plugins/store.ts';
import type { RuntimeRecord } from '../wiring/bindings.ts';
import type { Capability, Kind, Mount, Request, Scope } from './contracts.ts';
import type { Executable } from './identity.ts';

type Location = SourceLocation;
type Image = Omit<NonNullable<Workload['imageSource']>, 'context'> & {context?: {sha256: string; directory?: string; files: number; bytes: number} | undefined};
type Binding = {port: number | string | Value; bind?: string; protocol?: string; scheme?: string; tls?: string; hostLabel?: string};
function required<T>(value: T | undefined): T {
  if (value === undefined) deny('TRUST_POLICY', 'Missing compiled capability input.');
  return value;
}
function commandName(value: string | Value | undefined): string {
  if (typeof value !== 'object' || value.kind !== 'literal' || typeof value.value !== 'string') {
    deny('TRUST_EXECUTABLE', 'A host command must start with a literal executable.');
  }
  return value.value;
}
import { join } from 'node:path';
import { projectPath } from '../plan/config.ts';
import { treeMount } from '../plan/workloads.ts';
import { walkPlan } from '../plan/walk.ts';
import { deny, digest, outsideCheckouts, resolveExecutable } from './identity.ts';

const denialCodes: Partial<Record<Kind, string>> = {
  persistentVolume: 'TRUST_PERSISTENT_VOLUME',
  frontend: 'TRUST_FRONTEND', seed: 'TRUST_SEED', image: 'TRUST_IMAGE', mount: 'TRUST_MOUNT', build: 'TRUST_BUILD', path: 'TRUST_PATH', input: 'TRUST_INPUT',
  executable: 'TRUST_EXECUTABLE', plugin: 'TRUST_PLUGIN', network: 'TRUST_NETWORK', alias: 'TRUST_NETWORK',
  publication: 'TRUST_NETWORK', endpoint: 'TRUST_NETWORK', listener: 'TRUST_NETWORK', route: 'TRUST_NETWORK',
  engineOptions: 'TRUST_ENGINE_OPTIONS', imageSource: 'TRUST_IMAGE_SOURCE', secret: 'TRUST_SECRET', exec: 'TRUST_EXEC',
};

/**
 * The row that approves an image source's pull or build for one workload: the plug-in by version and
 * hash, what it does, that it reaches the network, and for a build the digest of the context it is
 * handed. Nothing else implies this row: not `engineOptions`, and not a setting in the repo.
 */
export function imageSourceRow(id: string, { source, version, sha256, capability, context }: Image): Capability<'imageSource'> {
  return {
    kind: 'imageSource', id,
    scope: { source, version, sha256, capability, network: true, ...(context && { context: context.sha256 }) },
  };
}

export async function resolveCapabilities(plan: Plan, executableDirs: readonly string[], checkoutRoots: readonly string[],
  runtime?: RuntimeRecord): Promise<Request[]> {
  const { capabilities, inputs } = plan;
  const root = plan.inventory.tree.root;
  const workloads = new Map(plan.workloads.map((workload) => [workload.id, workload]));
  const checks = new Map(plan.checks.map((check) => [check.id, check]));
  const jobs = new Set(capabilities.jobs.map(({ id }) => id));
  const rows: Request[] = [];
  const resolvedExecutables = new Map<string, Executable>();

  function add<T>(kind: Kind, id: string | null, scope: Scope, location?: Location, opaque?: T): void {
    const capability: Capability = { kind, id, scope };
    if (opaque !== undefined) capability.detail = digest(opaque);
    rows.push({ capability, location });
  }

  async function pathAt(path: string, type: 'file' | 'directory' | 'path', location: Location, future = false): Promise<string> {
    const canonical = await projectPath(root, path, type, location, { future });
    if (canonical !== path) deny('TRUST_PATH', 'A resolved path changed during preflight.', location);
    return canonical;
  }

  async function hostCommand<T>(id: string, phase: string, command: string, argv: T, location: Location): Promise<void> {
    if (!resolvedExecutables.has(command)) {
      resolvedExecutables.set(command, await resolveExecutable(command, executableDirs, checkoutRoots, location));
    }
    add('executable', id, { phase, ...required(resolvedExecutables.get(command)) }, location);
    add('command', id, { phase }, location, argv);
  }

  function endpoint(kind: 'listener' | 'endpoint', id: string, descriptor: Binding, location: Location): void {
    const { port, ...scope } = descriptor;
    if (typeof port === 'object' && port.kind === 'reference') {
      const input = required(inputs[port.field]);
      const allowed = input.values.length ? input.values : [input.default].filter((value) => value !== undefined);
      if (!allowed.length) deny('TRUST_NETWORK', 'A port input requires a default or finite allowed values.', location);
      add(kind, id, { ...scope, port: { input: port.field, domain: port.domain } }, location,
        { allowed, default: input.default });
      return;
    }
    add(kind, id, { ...scope, port: typeof port === 'object' ? port.kind === 'literal' ? port.value : deny('TRUST_NETWORK', 'Invalid port.', location) : port }, location);
  }

  // The evaluator and the JSON it produced. A different tool, source or output needs a new review.
  if (plan.frontend) {
    const { type, ...scope } = plan.frontend;
    outsideCheckouts(scope.tool.path, checkoutRoots, 'TRUST_FRONTEND');
    add('frontend', type, {...scope, tool: {...scope.tool}}, { file: scope.file, line: 1, column: 1 });
  }
  if (capabilities.network) add('network', null, capabilities.network);
  add('lifetime', null, {
    ttlSeconds: plan.instance.ttlSeconds, expireWhenTreeVanishes: plan.instance.expireWhenTreeVanishes,
    // Named only when declared, so an earlier grant still covers a plan without it.
    ...(plan.instance.maxTtlSeconds !== undefined && { maxTtlSeconds: plan.instance.maxTtlSeconds }),
  });

  // A plug-in the plan uses is pinned by version and by the hash of its whole directory.
  const { source } = plan.inventory;
  if (source.kind === 'plugin') {
    add('plugin', source.reader, { kind: 'reader', version: source.version, sha256: source.sha256, reads: source.reads });
  }

  // So is every other plug-in the plan used: a recipe pack, a seeder or a check runner.
  for (const { name, kind, version, sha256 } of plan.plugins ?? []) add('plugin', name, { kind, version, sha256 });

  for (const id of plan.identities ?? []) add('identity', id, { domain: 'example.test' });

  for (const [id, input] of Object.entries(inputs)) {
    if (input.value !== undefined) {
      const permitted = input.values.length ? input.values : (input.default !== undefined ? [input.default] : []);
      if (!permitted.includes(input.value)) {
        deny('TRUST_INPUT', `Input "${id}" value is outside the approved grant.`, input.location);
      }
    }
    if (input.type !== 'file') {
      add('input', id, { type: input.type }, input.location, { default: input.default, values: input.values });
      continue;
    }
    for (const path of new Set([input.default, ...input.values])) {
      if (path === undefined) continue;
      if (typeof path !== 'string') deny('TRUST_INPUT', 'Expected a file path.', input.location);
      await pathAt(path, 'file', input.location);
      add('path', id, { use: 'fileInput' }, input.location, path);
    }
  }

  for (const { id, image, imageSource, build, ports, storage, networkAliases, mount: tree } of capabilities.containers) {
    const { location, argv, argvData, entrypoint } = required(workloads.get(id));
    if (image) add('image', id, { image }, location);
    // A plan on the preloaded source adds no row, so its grant is unchanged.
    if (imageSource?.capability) rows.push({ capability: imageSourceRow(id, imageSource), location });
    if (build) {
      if (typeof build === 'string') deny('TRUST_BUILD', 'The build context is unresolved.', location);
      const context = await pathAt(build.context, 'directory', location);
      const dockerfile = await pathAt(build.dockerfile ?? join(context, 'Dockerfile'), 'file', location);
      add('build', id, { context, dockerfile }, location);
    }
    for (const { location: at, ...port } of ports) add('publication', id, port, at);
    for (const { location: at, ...mount } of storage) {
      if (mount.lifetime === 'persistent') {
        if (!runtime?.type || !runtime.instance) {
          deny('TRUST_PERSISTENT_VOLUME', 'Persistent storage needs a named runtime provider.', at);
        }
        // Grants can span profiles and linked checkouts. Retained data cannot.
        add('persistentVolume', id, {
          project: root, profile: plan.profile.name, provider: runtime.type, instance: runtime.instance,
          source: mount.source, target: mount.target, readOnly: mount.readOnly ?? false, noCopy: mount.noCopy,
        }, at, runtime);
      } else {
        add('mount', id, mount, at);
      }
    }
    if (tree) {
      // The one host path a container may see. The row names the real directory, so a grant for
      // one checkout never covers the same path in another.
      if (await treeMount(root, tree.path, tree.location) !== tree.path || tree.readOnly !== true) {
        deny('TRUST_MOUNT', 'A resolved mount path changed during preflight.', tree.location);
      }
      add('mount', id, { kind: 'tree', host: join(root, tree.path), target: tree.target, readOnly: true }, tree.location);
    }
    for (const alias of networkAliases ?? []) add('alias', id, { alias }, location);
    add('command', id, { phase: 'container' }, location, { argv: argvData ?? argv, entrypoint });
    // While the run lives, `exec` can start any command here, and a terminal.
    if (required(workloads.get(id)).origin !== 'job') add('exec', id, { command: 'any', confinement: 'container' }, location);
  }

  for (const { id, cwd, executable, endpoint: binding, watch } of capabilities.native) {
    const workload = required(workloads.get(id));
    if (workload.origin === 'job' && !jobs.has(id)) continue;
    const { location, argvData } = workload;
    add('path', id, { use: 'cwd', path: await pathAt(required(cwd), 'directory', location) }, location);
    for (const path of required(watch)) {
      add('path', id, { use: 'watch', path: await pathAt(path, 'path', location, true) }, location);
    }
    if (binding) endpoint('endpoint', id, binding, location);
    await hostCommand(id, 'native', executable, argvData, location);
    if (workload.origin !== 'job') add('exec', id, { command: 'any', confinement: 'none' }, location);
  }

  for (const { id, stage, enabledBy, onFailure, timeoutMs, consumers, ...job } of capabilities.jobs) {
    const { location, dependencies } = required(workloads.get(id));
    add('job', id, { stage, enabledBy, onFailure, timeoutMs, consumers }, location);
    if (job.seed) {
      const { tables, ...settings } = job.seed;
      const needs = dependencies.map(({ location, ...edge }) => edge);
      add('seed', id, { ...settings, needs, tables: Object.fromEntries(Object.entries(tables).map(([name, rule]) =>
        [name, rule.skip === undefined ? rule : { skip: true }])) }, location, tables);
    }
    for (const field of ['inputs', 'exclude', 'outputs'] as const) {
      for (const path of job[field] ?? []) {
        add('path', id, { use: `job.${field}`, path: await pathAt(path, 'path', location, true) }, location);
      }
    }
  }

  for (const { id, tls, location, ...binding } of capabilities.listeners) {
    endpoint('listener', id, { ...binding, tls: tls === 'off' ? 'off' : tls.provider ? 'provider' : 'files' }, location);
    if (tls !== 'off' && tls.provider) {
      await hostCommand(id, 'certificateProvider', commandName(tls.provider.argv[0]), tls.provider.argv, location);
    } else if (tls !== 'off') {
      for (const [field, path] of Object.entries(tls)) {
        if (typeof path !== 'string') deny('TRUST_PATH', 'Invalid certificate path.', location);
        add('path', id, { use: `tls.${field}`, path: await pathAt(path, 'file', location) }, location);
      }
    }
  }

  for (const { id, location, ...route } of capabilities.routes) add('route', id, route, location);

  for (const { id, probe } of capabilities.probes) {
    const workload = required(workloads.get(id));
    if (workload.origin === 'job' && !jobs.has(id)) continue;
    const { location } = workload;
    add('probe', id, { kind: 'kind' in probe ? probe.kind : 'compose' }, location, probe);
    if (workload.run === 'native' && 'argv' in probe && probe.argv) {
      await hostCommand(id, 'probe', commandName(probe.argv[0]), probe.argv, location);
    }
  }

  for (const { id, executable, authenticated, mutating, url } of capabilities.checks) {
    const { location, argv, method, environment, timeoutMs, runner } = required(checks.get(id));
    add('check', id, { method, authenticated, mutating, timeoutMs, ...(runner && { runner }) }, location, url);
    if (executable !== undefined && typeof executable !== 'string') deny('TRUST_EXECUTABLE', 'Invalid executable.', location);
    if (executable !== undefined) await hostCommand(id, 'check', executable, argv, location);
    const seenCheckSecrets = new Set<string>();
    const recordCheckSecrets = (val: Value | Generated | undefined, loc: Location) => {
      const refs = val?.kind === 'reference' ? [val] : val?.kind === 'template' ? val.parts.filter((p) => typeof p !== 'string') : [];
      for (const part of refs) {
        if (part.phase === 'secret' && !seenCheckSecrets.has(part.field)) {
          seenCheckSecrets.add(part.field);
          add('secret', id, { phase: 'check', name: part.field }, loc);
        }
      }
    };
    for (const item of argv ?? []) recordCheckSecrets(item, location);
    for (const [key, value] of Object.entries(environment)) {
      recordCheckSecrets(value, location);
      add('environment', id, { phase: 'check', key }, location, value);
    }
  }

  // The rows above follow the capability scopes in grant order and await path checks, so they stay
  // explicit loops. This last pass reads every workload and needs no lookup, so it uses the plan walk.
  walkPlan(plan, {
    workload(workload) {
      if (!workload.active || (workload.run !== 'native' && workload.run !== 'container') ||
          (workload.origin === 'job' && !jobs.has(workload.id))) return;
      const seenSecrets = new Set<string>();
      const recordSecrets = (val: Value | Generated | undefined, loc: Location) => {
        const refs = val?.kind === 'reference' ? [val] : val?.kind === 'template' ? val.parts.filter((p) => typeof p !== 'string') : [];
        for (const part of refs) {
          if (part.phase === 'secret' && !seenSecrets.has(part.field)) {
            seenSecrets.add(part.field);
            add('secret', workload.id, { phase: 'workload', name: part.field }, loc);
          }
        }
      };
      for (const item of [...(workload.argvData ?? []), ...(workload.probe && 'argv' in workload.probe ? workload.probe.argv ?? [] : [])]) {
        if (typeof item !== 'string') recordSecrets(item, workload.location);
      }
      for (const { key, action, value, location } of workload.environment) {
        if (action !== 'drop') {
          recordSecrets(value, location);
          add('environment', workload.id, { phase: 'workload', key, action }, location, value);
        }
      }
      for (const [key, { value, sensitive, location }] of Object.entries(workload.outputValues ?? {})) {
        add('output', workload.id, { key, sensitive, type: value.domain }, location, value);
      }
      // A plan without engine options adds no row, so its grant is unchanged.
      for (const [engine, options] of Object.entries(workload.engineOptions ?? {})) {
        add('engineOptions', workload.id, { engine }, workload.location, options);
      }
    },
  });
  return rows;
}

export function requireCapabilities(requests: readonly Request[], approved: readonly Capability[]): void {
  const allowed = new Set(approved.map(digest));
  for (const { capability, location } of requests) {
    if (!allowed.has(digest(capability))) {
      const { kind } = capability;
      deny(denialCodes[kind] ?? 'TRUST_CAPABILITY', `The ${kind} capability is outside the approved grant.`, location);
    }
  }
}

/** The tree mounts among checked capability rows, as the run hands them to an engine. */
export function approvedMounts(capabilities: readonly Capability[]): Mount[] {
  return capabilities.flatMap(({kind, id, scope}) => {
    if (kind !== 'mount' || scope['kind'] !== 'tree' || scope['readOnly'] !== true) return [];
    const {host, target} = scope;
    if (!id || typeof host !== 'string' || typeof target !== 'string') deny('TRUST_MOUNT', 'Invalid tree mount.');
    return [{id, source: host, target}];
  });
}

/** The pulls and builds a grant approved, as the image source checks them before it starts a plug-in. */
export const approvedImageSources = (capabilities: readonly Capability[]): Capability[] => capabilities.filter(({ kind }) => kind === 'imageSource');

/** The plug-in versions a grant approved, as the plug-in host takes them. */
export function approvedPlugins(capabilities: readonly Capability[]): Pin[] {
  return capabilities.filter(({ kind }) => kind === 'plugin')
    .map(({ id, scope: { version, sha256 } }) => {
      if (!id || typeof version !== 'string' || typeof sha256 !== 'string') deny('TRUST_POLICY', 'Invalid plugin pin.');
      return { name: id, version, sha256 };
    });
}

export function summarizeCapabilities(capabilities: readonly Capability[]): Capability[] {
  return capabilities.map(({ detail, ...capability }) =>
    detail === undefined ? capability : { ...capability, detail: '[redacted]' });
}
