import { requiredCapabilities, meets, permitsCapability } from './capabilities.ts';
export { requiredCapabilities, meets };
import { Ajv, type ErrorObject, type ValidateFunction } from 'ajv';
import type { SourceLocation } from '../errors.ts';
import type { RuntimeFactory } from '../plugins/runtime-port.ts';
import type { Settings } from '../plugins/methods.ts';
import type { CapabilityPlan, RuntimeRecord } from '../wiring/bindings.ts';
import type { Catalog, Registry } from '../providers/registry.ts';
export type * from './runtime-contracts.ts';
import manifest from '../../package.json' with { type: 'json' };
import { DiscoveryError } from '../errors.ts';
import { createRegistry } from '../providers/registry.ts';
import { dockerEngineOptions } from './docker-intents.ts';
import { dockerBackend } from './docker.ts';
import { podmanBackend, podmanEngineOptions } from './podman.ts';
import { kubernetesBackend, kubernetesCapabilities, kubernetesEngineOptions, kubernetesSettings } from './kubernetes/index.ts';
import { appleBackend, appleCapabilities, appleEngineOptions, appleSettings } from './apple/index.ts';
import { engineImage } from './apple/intents.ts';
import { processAdapter } from './processes.ts';

/**
 * The runtime port. A runtime provider creates, starts, watches and removes one kind of workload.
 * The supervisor receives an opened provider and never names an engine.
 *
 * Rules every provider keeps:
 * - Return exact IDs and ownership marks. Never act on a name alone.
 * - Publish endpoints on 127.0.0.1 only.
 * - Pin the engine identity, and refuse a different engine during a run.
 * - Refuse privileged mode, host networking and host mounts. The one exception is the `mount` capability: a
 *   single read-only mount of the granted tree directory, which the core sends only when the grant names it.
 * - Take neutral resource requests. No request names an engine's own object, driver or option, except
 *   under `engineOptions`, which the engine checks against its own allow-list.
 * - `plan` reaches nothing. `create` makes exactly what an intent says, or refuses it.
 * - After a crash, `inspect` and `remove` work from the journal alone.
 * - `exec`, `logs`, `state`, `start` and `remove` confirm `expected` against the live object
 *   themselves. The core may call them outside the journal's queue, so the caller's earlier
 *   ownership check is not enough.
 *
 */

export const runtimeCapabilities = Object.freeze([
  'processes', 'containers', 'networks', 'volumes', 'scoped-volumes', 'images', 'publish', 'forward', 'exec', 'state', 'logs',
  'find', 'mount', 'persistent-volumes', 'shared-vm', 'vm-per-container',
]);

/** Methods an opened runtime must have, by the kind of workload it runs. */
export const runtimeMethods = Object.freeze({
  container: Object.freeze(['identify', 'plan', 'create', 'inspect', 'remove']),
  native: Object.freeze(['start', 'inspect', 'stop', 'forget']),
});

export const runtimeProviders: Registry<RuntimeFactory> = createRegistry<RuntimeFactory>('runtime', ['open']);

/** The version of every built-in provider type. */
export const builtinVersion = manifest.version;

const engineCapabilities = ['containers', 'networks', 'volumes', 'images', 'publish', 'exec', 'state', 'logs', 'find'];
// Docker alone mounts a tree directory. Podman sends its volumes as named binds, so its request check
// cannot tell them from a host path the same way. It does not declare `mount` until it has a check of its own.
const dockerCapabilities = [...engineCapabilities, 'mount', 'persistent-volumes'];
// Where the engine's API socket is. It is a location: only machine or private settings may set it.
const socketSettings = {
  type: 'object', additionalProperties: false,
  properties: { socket: { type: 'string', pattern: '^/[^\\u0000]*$' } },
};

function setting(options: Settings, name: string): string | undefined {
  const value = options[name];
  if (value === undefined || typeof value === 'string') return value;
  throw new DiscoveryError('PROVIDER_SETTINGS', 'Expected a string for ' + name + '.');
}

runtimeProviders.register({
  type: 'docker', version: builtinVersion, workloads: 'container', capabilities: dockerCapabilities,
  settings: socketSettings,
  locations: ['socket'],
  engineOptions: dockerEngineOptions,
  open: (options = {}) => ({ capabilities: () => [...dockerCapabilities], ...dockerBackend(setting(options, 'socket')) }),
});

// Podman serves the Docker API, so it is the Docker adapter with its own identity, options and proof of
// loopback publication. It has no default socket: a rootless service has one for each user.
runtimeProviders.register({
  type: 'podman', version: builtinVersion, workloads: 'container', capabilities: engineCapabilities,
  settings: socketSettings,
  locations: ['socket'],
  engineOptions: podmanEngineOptions,
  open: (options = {}) => ({ capabilities: () => [...engineCapabilities], ...podmanBackend(setting(options, 'socket') ?? '') }),
});

runtimeProviders.register({
  type: 'kubernetes', version: builtinVersion, workloads: 'container', capabilities: [...kubernetesCapabilities],
  settings: kubernetesSettings,
  locations: ['context', 'kubectl', 'kubeconfig'],
  executables: ['kubectl'],
  engineOptions: kubernetesEngineOptions,
  open: (settings, { executables } = {}) => ({
    capabilities: () => [...kubernetesCapabilities], ...kubernetesBackend(settings, executables?.['kubectl']),
  }),
});

// Apple's `container` gives every run its own virtual machine, or every container one, with a Docker engine inside.
runtimeProviders.register({
  type: 'apple', version: builtinVersion, workloads: 'container', capabilities: [...appleCapabilities],
  settings: appleSettings,
  locations: ['container'],
  executables: ['container'],
  engineOptions: appleEngineOptions,
  isolation: { defaultMode: 'shared-vm', engineImage },
  open: (settings, { executables } = {}) => ({
    capabilities: () => [...appleCapabilities], ...appleBackend(settings, executables?.['container']),
  }),
});

runtimeProviders.register({
  type: 'native', version: builtinVersion, workloads: 'native', capabilities: ['processes'],
  open: () => ({ type: 'native', capabilities: () => ['processes'], ...processAdapter() }),
});

const optionSchemas = new WeakMap<RuntimeFactory, ValidateFunction>();
const ajv = new Ajv({ allErrors: true, ownProperties: true, strict: true, strictRequired: false, strictTypes: false });

/** Checks a workload's `engineOptions.<type>` against the schema that provider type owns. Null when they fit. */
export function engineOptionErrors(provider: RuntimeFactory, options: object): readonly ErrorObject[] | null | undefined {
  let check = optionSchemas.get(provider);
  if (!check) {
    check = ajv.compile(provider.engineOptions ?? { type: 'object', additionalProperties: false });
    optionSchemas.set(provider, check);
  }
  return check(options) ? null : check.errors;
}

// An instance is located when it says where its engine is. A type that needs no location, such
// as native, is always located.
export function isLocated(provider: RuntimeFactory, options: Settings): boolean {
  const keys = provider.locations ?? [];
  return !keys.length || keys.some((key) => options[key] !== undefined);
}

// A scheme or a host and port. A plain path or a context name has no colon.
const remote = (value: Settings[string] | undefined): boolean => typeof value === 'string' && !/^(\/|unix:)/.test(value) && value.includes(':');

/**
 * Local engines only. A location that reads as a remote address, such as `tcp://` or `ssh://`, is
 * refused with `PROVIDER_REMOTE`. No setting allows one.
 */
export function requireLocal(provider: RuntimeFactory, options: Settings, at?: (key: string) => SourceLocation | undefined): void {
  const key = (provider.locations ?? []).find((name) => remote(options?.[name]));
  if (key === undefined) return;
  throw new DiscoveryError('PROVIDER_REMOTE', `The ${provider.type} provider reaches only an engine on this machine. ` +
    `Its "${key}" names a remote address.`, at?.(key));
}

interface RecordedProvider {
  type: string;
  options?: Settings;
  executables?: RuntimeRecord['executables'];
}

/** Opens the provider a run recorded, from the journal alone. An instance with no location opens nothing. */
export function reopenProvider({ type, options = {}, executables }: RecordedProvider,
  registry: Catalog<RuntimeFactory> = runtimeProviders): ReturnType<RuntimeFactory['open']> | undefined {
  const provider = registry.get(type);
  requireLocal(provider, options);
  if (!isLocated(provider, options)) return undefined;
  return executables ? provider.open(options, { executables }) : provider.open(options);
}

// Test engines may not list capabilities. Then a method's presence stands for it.
const methodFor: Readonly<Partial<Record<string, string>>> = { exec: 'exec', state: 'state', logs: 'logs', images: 'image', find: 'find', forward: 'forward' };

interface CapabilitySource { type?: string; capabilities?(): readonly string[] }
export function supports(engine: CapabilitySource | undefined, capability: string): boolean {
  if (!engine) return false;
  if (typeof engine.capabilities === 'function') return permitsCapability(engine.type, engine.capabilities(), capability);
  // Mounting a host directory is never assumed. An engine has it only by saying so.
  if (['mount', 'persistent-volumes', 'shared-vm', 'vm-per-container'].includes(capability)) return false;
  const method = methodFor[capability];
  return method ? typeof Reflect.get(engine, method) === 'function' : capability !== 'scoped-volumes';
}

export function missingCapabilities(plan: CapabilityPlan, engine?: CapabilitySource): ReturnType<typeof requiredCapabilities> {
  return requiredCapabilities(plan).filter((need) => !meets(need, (capability) => supports(engine, capability)));
}
