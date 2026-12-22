import { permitsCapability } from '../run/capabilities.ts';
import type { SourceLocation } from '../errors.ts';
import type { Settings, SettingsLayer } from './contracts.ts';
import type * as Wire from './bindings.ts';
import type { RuntimeFactory } from '../plugins/runtime-port.ts';
import type { Catalog } from '../providers/registry.ts';
import { realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DiscoveryError } from '../errors.ts';
import { isWithin } from '../files.ts';
import { evidenceRegistry, runtimeRegistry } from '../plugins/runtime.ts';
import { isLocated, meets, reopenProvider, requireLocal, requiredCapabilities, runtimeProviders } from '../run/providers.ts';
import { executableIdentity } from '../trust/identity.ts';
import { readTree } from '../tree.ts';
import { machineSettings, optionErrors, readSettings, schemaLocation } from './settings.ts';

// The composition root. It turns settings into the provider each port uses and remembers where
// every choice came from. Commands ask here for an engine and never name a tool themselves.

/** Highest first. The first layer that binds a port decides it. */
export const layerOrder = Object.freeze(['flag', 'profile', 'private', 'shared', 'global', 'builtin']);

/** Bindable ports: the one container engine of a run, and native processes beside it. */
export const ports = Object.freeze({
  runtime: Object.freeze({ needs: 'containers', default: Object.freeze({ type: 'docker' }) }),
  processes: Object.freeze({ needs: 'processes', default: Object.freeze({ type: 'native' }) }),
});

/**
 * The evidence port is bound by type name: a platform source or an installed evidence plug-in. An
 * evidence source has no options, so it needs no instance.
 */
export const evidencePort = Object.freeze({
  name: 'evidence', default: Object.freeze({ type: process.platform === 'linux' ? 'linux' : 'darwin' }),
});

function fail(code: string, message: string, location?: SourceLocation): never {
  throw new DiscoveryError(code, message, location);
}
const untested = ({ type }: Wire.NamedProvider, location?: SourceLocation) => fail('PLUGIN_UNTESTED',
  `The plug-in "${type}" has not passed the conformance tests of its port. Run plugin test ${type}.`, location);
// A checkout can ask for a provider but cannot grant one. A plug-in is code the machine chose to run,
// so only machine or private settings may put one on a port.
const fromRepo = ({ layer, within }: Wire.Source) => layer === 'shared' || (layer === 'profile' && within === 'shared');
function machineOnly(provider: Wire.NamedProvider, port: string, source: Wire.Source) {
  if (!provider.plugin || !fromRepo(source)) return;
  fail('PLUGIN_BINDING', `Shared repo settings cannot bind the ${port} port to the plug-in "${provider.type}". ` +
    'Bind it in machine or private settings.', locationOf(source));
}
const sourceOf = (layer: SettingsLayer, location: SourceLocation): Wire.Source => ({ layer: layer.layer, ...location });
export const locationOf = ({ file, line, column }: Wire.Source): SourceLocation | undefined =>
  file === undefined ? undefined : { file, ...(line !== undefined && { line }), ...(column !== undefined && { column }) };

/** The flag layer for commands that take `--docker-socket`. */
export const engineFlags = (values: { 'docker-socket'?: string }): Wire.Flags => (values['docker-socket'] === undefined ? {} : {
  runtime: { type: 'docker', options: { socket: values['docker-socket'] }, flag: '--docker-socket' },
});

export { isLocated };

function readInstances(settings: Settings, registry: Catalog<RuntimeFactory>, flags: Wire.Flags) {
  const instances = new Map<string, Wire.Instance>();
  // A type whose options are all optional has a built-in instance under its own name.
  for (const type of registry.types()) {
    if (optionErrors(registry.get(type), {})) continue;
    instances.set(type, { name: type, type, options: {}, source: { layer: 'builtin' } });
  }
  // Only these two layers define instances, and both are machine-owned. The private file replaces a machine
  // instance of the same name.
  for (const layer of [settings.global, settings.private]) {
    if (!layer) continue;
    for (const [name, { type, ...options }] of Object.entries(layer?.data.providers ?? {})) {
      const at = (...keys: string[]) => layer.at('providers', name, ...keys);
      if (registry.has(type)) requireLocal(registry.get(type), options, (key: string) => at(key));
      const errors = registry.has(type) && optionErrors(registry.get(type), options);
      if (errors) {
        fail('INVALID_SETTINGS', `The options of "${name}" do not match the settings of the ${type} provider.`,
          schemaLocation(errors, at));
      }
      instances.set(name, { name, type, options, source: sourceOf(layer, at()) });
    }
  }
  for (const [type, name] of Object.entries(settings.global?.data.defaults ?? {})) {
    const location = settings.global?.at('defaults', type);
    if (!instances.has(name)) fail('PROVIDER_UNBOUND', `No provider instance is named "${name}".`, location);
    if (instances.get(name)?.type !== type) fail('INVALID_SETTINGS', `The instance "${name}" is not of type ${type}.`, location);
  }
  for (const { type, options, flag } of Object.values(flags)) {
    if (registry.has(type)) requireLocal(registry.get(type), options);
    instances.set(type, { name: type, type, options, source: { layer: 'flag', flag } });
  }
  return instances;
}

// Cleanup must work for a tree that is broken or gone, so its path is taken as given.
const treePath = (tree: string) => realpath(resolve(tree)).catch((error: unknown) => {
  if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return resolve(tree);
  throw error;
});

/**
 * Reads the settings layers for one command. `repo: false` reads nothing inside the tree, for
 * cleanup commands that must work whatever a checkout holds. The tree's private settings still
 * apply, because they are kept on the machine.
 */
export async function loadWiring(options: Wire.WiringOptions = {}): Promise<Wire.Wiring> {
  const { tree = process.cwd(), profile, flags = {}, pluginStore, registry: given, repo = true, ...machine } = options;
  const root = repo ? (await readTree(tree)).root : await treePath(tree);
  // Plug-ins come from the machine's store, never from the checkout. A caller's own registry has none.
  const plugins = { store: pluginStore ?? join(dirname(machineSettings(machine)), 'plugins'), roots: [root] };
  const registry = given?.snapshot?.() ?? given ?? await runtimeRegistry(plugins);
  const settings = await readSettings({ root, shared: repo, ...machine });
  return {
    root, profile: profile ?? null, flags, registry, evidence: await evidenceRegistry(plugins), settings,
    instances: readInstances(settings, registry, flags),
  };
}

function lookup<T>(table: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return table && Object.hasOwn(table, key) ? table[key] : undefined;
}

// Every layer's answer for one port, highest first.
function candidates({ settings, profile, flags }: Wire.Wiring, port: Wire.Slot): [Wire.Candidate, ...Wire.Candidate[]] {
  const files = [settings.private, settings.shared, settings.global].filter(layer => layer !== null);
  const found: Wire.Candidate[] = [];
  if (flags[port]) found.push({ binding: flags[port].type, source: { layer: 'flag', flag: flags[port].flag } });
  if (profile !== null) for (const layer of files) {
    const binding = lookup(lookup(layer.data.profiles, profile)?.bindings, port);
    if (binding !== undefined) {
      const location = layer.at('profiles', profile, 'bindings', port);
      found.push({ binding, source: { layer: 'profile', profile, within: layer.layer, ...location } });
    }
  }
  for (const layer of files) {
    const binding = lookup(layer.data.bindings, port);
    if (binding !== undefined) found.push({ binding, source: sourceOf(layer, layer.at('bindings', port)) });
  }
  const fallback: Wire.Candidate = {
    binding: (port === 'evidence' ? evidencePort : ports[port]).default, source: { layer: 'builtin' },
  };
  const [first, ...others] = found;
  return first ? [first, ...others, fallback] : [fallback];
}

/** Resolves one port to an instance, or throws a coded error at the binding that could not be met. */
export function resolvePort(wiring: Wire.Wiring, port: Wire.Port): Wire.BoundPort {
  const { settings, registry, instances } = wiring;
  const [{ binding, source }, ...overridden] = candidates(wiring, port);
  const location = locationOf(source);
  let name: string | undefined;
  if (typeof binding === 'string') name = binding;
  else {
    registry.get(binding.type, location);
    name = lookup(settings.global?.data.defaults, binding.type) ??
      (instances.get(binding.type)?.type === binding.type ? binding.type : undefined);
    if (name === undefined) {
      fail('PROVIDER_UNBOUND', `No ${binding.type} instance is set up on this machine. Define one under \`providers\` and ` +
        `name it under \`defaults.${binding.type}\` in machine settings.`, location);
    }
  }
  const instance = instances.get(name);
  if (!instance) {
    fail('PROVIDER_UNBOUND', `No provider instance is named "${name}". Define it in machine or private settings.`, location);
  }
  const provider = registry.get(instance.type, locationOf(instance.source) ?? location);
  machineOnly(provider, port, source);
  if (provider.untested) untested(provider, location);
  const capabilities = provider.capabilities.filter((name) =>
    permitsCapability(provider.plugin ? undefined : provider.type, provider.capabilities, name));
  if (!capabilities.includes(ports[port].needs)) {
    fail('PROVIDER_CAPABILITY', `The ${instance.type} provider "${name}" cannot fill the ${port} port: it lacks ` +
      `"${ports[port].needs}".`, location);
  }
  const supported = lookup(settings.shared?.data.supports, port);
  return {
    port, binding, source, instance, located: isLocated(provider, instance.options), capabilities,
    ...(supported && { supported: supported.includes(instance.type) }),
    overridden: overridden.map(({ source: { layer } }) => layer),
  };
}

/** Resolves the evidence port to a source type, or throws a coded error at the binding that names no source. */
export function resolveEvidence(wiring: Wire.Wiring): Wire.Evidence {
  const [{ binding, source }, ...overridden] = candidates(wiring, evidencePort.name);
  const location = locationOf(source);
  const provider = wiring.evidence.get(typeof binding === 'string' ? binding : binding.type, location);
  machineOnly(provider, evidencePort.name, source);
  if (provider.untested) untested(provider, location);
  return {
    port: evidencePort.name, binding, source, type: provider.type, provider,
    overridden: overridden.map(({ source: { layer } }) => layer),
  };
}

/**
 * The options of each instance that machine or private settings define, by name. A plug-in on a port
 * that settings do not bind, such as an image source, reads its own options here.
 */
export const instanceOptions = ({ instances }: Wire.Wiring): Record<string, Pick<Wire.Instance, 'type' | 'options'>> => Object.fromEntries([...instances.values()]
  .filter(({ source }) => ['global', 'private'].includes(source.layer))
  .map(({ name, type, options }) => [name, { type, options }]));

/** Opens an instance. An instance with no location opens nothing, as when no engine was accepted. */
export const openInstance = ({ registry }: Wire.Wiring, { type, options }: Pick<Wire.Instance, 'type' | 'options'>, executables?: Wire.Pins): Wire.Opened =>
  reopenProvider({ type, options, executables }, registry);

/**
 * Pins the programs an instance names, such as `kubectl`: the real path and the SHA-256 of each. A
 * program is never searched for, and it must live outside the tree.
 */
export async function pinExecutables({ registry, root }: Wire.Wiring,
  { name, type, options, source }: Wire.Instance): Promise<Wire.Pins | undefined> {
  const pins: Wire.Pins = {};
  for (const key of registry.get(type).executables ?? []) {
    const location = locationOf(source);
    if (typeof options[key] !== 'string') {
      fail('PROVIDER_EXECUTABLE', `The ${type} provider "${name}" needs "${key}": an absolute path to the program.`, location);
    }
    const identity = await executableIdentity(options[key], 'PROVIDER_EXECUTABLE', (real: string) => {
      if (isWithin(root, real)) fail('PROVIDER_EXECUTABLE', `The "${key}" of a provider must live outside the tree.`, location);
    }, location);
    pins[key] = { path: identity.path, sha256: identity.sha256 };
  }
  return Object.keys(pins).length ? pins : undefined;
}

/**
 * What a grant and a run journal keep of the instance bound to each port: its name, type and
 * version, and the options that reach it on this machine.
 */
type Recorded = { instance: Pick<Wire.Instance, 'name' | 'type' | 'options'> };
export const slots = ['runtime', 'processes'] as const;
function byPort<T>(select: (port: Wire.Port) => T): Record<Wire.Port, T> {
  return { runtime: select('runtime'), processes: select('processes') };
}

export function providerRecords(bound: Record<Wire.Port, Recorded>,
  registry: Catalog<RuntimeFactory> = runtimeProviders): Wire.Records {
  return byPort(port => {
    const { name, type, options } = bound[port].instance;
    const { version = null, isolation } = registry.get(type);
    return { instance: name, type, version, options: { ...options }, ...(isolation && { isolation }) };
  });
}

export function builtinProviders(registry: Catalog<RuntimeFactory> = runtimeProviders): Wire.Records {
  return providerRecords(byPort(port => {
    const { type } = ports[port].default;
    return { instance: { name: type, type, options: {} } };
  }), registry);
}

/**
 * Resolves every port. `flag > profile > private > shared > global > built-in`.
 * `plugins` lists the plug-ins that settings bound, by port, so that a grant can pin each one.
 * @returns {Promise<{runtime: object, processes: object, evidence: object, wiring: object, plugins: object[],
 *   open: (port: string) => object | undefined}>}
 */
export async function resolveProviders(options?: Wire.WiringOptions): Promise<Wire.Bound> {
  const wiring = await loadWiring(options);
  const bound = byPort(port => resolvePort(wiring, port));
  const evidence = resolveEvidence(wiring);
  const plugins: Wire.Bound['plugins'] = [];
  for (const port of [...slots, 'evidence'] as const) {
    const provider = port === 'evidence' ? evidence.provider : wiring.registry.get(bound[port].instance.type);
    if (provider.plugin) plugins.push({ port, ...provider.plugin });
  }
  const records = providerRecords(bound, wiring.registry);
  for (const port of slots) {
    const executables = await pinExecutables(wiring, bound[port].instance);
    if (executables) records[port].executables = executables;
  }
  function open(port: 'runtime'): Wire.Engine;
  function open(port: 'processes'): Wire.Processes;
  function open(port: 'evidence'): Wire.Listener;
  function open(port: Wire.Slot): Wire.Opened | Wire.Listener;
  function open(port: Wire.Slot): Wire.Opened | Wire.Listener {
    if (port === 'evidence') return evidence.provider.open();
    const runtime = openInstance(wiring, bound[port].instance, records[port].executables);
    return port === 'runtime' ? asEngine(runtime) : asProcesses(runtime);
  }
  return { ...bound, evidence, wiring, plugins, records, open };
}

export function asEngine(runtime: Wire.Opened): Wire.Engine {
  if (!runtime || 'identify' in runtime) return runtime;
  throw new TypeError('Expected a container runtime.');
}

export function asProcesses(runtime: Wire.Opened): Wire.Processes {
  if (!runtime || 'forget' in runtime) return runtime;
  throw new TypeError('Expected a process runtime.');
}

/** Fails with `PROVIDER_CAPABILITY` when the plan needs something a bound provider type cannot do. */
export function checkCapabilities(plan: Wire.CapabilityPlan, bound: Wire.CapabilityBindings): void {
  const needs: { capability: string; workload: string; port: Wire.Port; alternatives?: string[] }[] = [
    ...requiredCapabilities(plan).map((need) => ({ ...need, port: 'runtime' as const })),
    ...(plan.capabilities?.native ?? []).slice(0, 1)
      .map(({ id }) => ({ capability: 'processes', workload: id, port: 'processes' as const })),
  ];
  for (const { capability, workload, port, ...need } of needs) {
    const { instance, capabilities } = bound[port];
    if (meets({ capability, ...need }, (name: string) => permitsCapability(instance.type, capabilities, name))) continue;
    fail('PROVIDER_CAPABILITY', `The ${instance.type} provider "${instance.name}" cannot provide "${capability}", which ` +
      `"${workload}" needs.`, plan.workloads?.find(({ id }) => id === workload)?.location);
  }
}
