import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Ajv } from 'ajv';
import type {
  DockerIntent, Health, HealthRequest, IntentDialect, IntentPlanner, Marks, ResourceRequest, Settings,
  TreeBind, Tuning, WorkloadIntent, WorkloadRequest,
} from './docker-contracts.ts';
import { RunError } from './errors.ts';

// Docker's words live here and in docker.ts. The core asks for neutral resources. This module turns
// one request into an intent: the exact Docker API request that `create` will send. An engine that
// serves the same API, such as Podman, plans with a dialect that holds only what it does differently.

export const fullId = /^[a-f0-9]{64}$/;
export const objectName = /^workbench-run-[a-f0-9-]{36}-[a-f0-9-]{36}$/;
const imageId = /^sha256:[a-f0-9]{64}$/;
const loopback = '127.0.0.1';

const size = { type: 'string', pattern: '^[1-9][0-9]{0,5}[kmg]$' };
const count = { type: 'integer', minimum: 0, maximum: 2 ** 31 - 1 };
const ulimit = {
  type: 'object', additionalProperties: false, required: ['soft', 'hard'], properties: { soft: count, hard: count },
};

/**
 * `engineOptions.docker` for one workload. An allow-list of tuning that cannot weaken a safety rule:
 * it holds no way to name a privilege, a namespace, a capability, a host path, a device, a
 * publication or a label. Anything not listed is refused.
 */
export const dockerEngineOptions = Object.freeze({
  type: 'object', additionalProperties: false,
  properties: {
    memory: size,
    shmSize: size,
    cpus: { type: 'number', exclusiveMinimum: 0, maximum: 1024 },
    pidsLimit: { type: 'integer', minimum: 1, maximum: 4_194_304 },
    ulimits: {
      type: 'object', additionalProperties: false,
      properties: { core: ulimit, memlock: ulimit, nofile: ulimit, nproc: ulimit, stack: ulimit },
    },
    tmpfs: {
      type: 'object', maxProperties: 16,
      propertyNames: { pattern: '^(?:/(?!\\.{1,2}(?:/|$))[A-Za-z0-9._-]+)+$' },
      additionalProperties: { type: 'object', additionalProperties: false, properties: { size } },
    },
    platform: { type: 'string', pattern: '^linux/[a-z0-9]+(?:/[a-z0-9]+)?$' },
    stopSignal: { enum: ['SIGTERM', 'SIGINT', 'SIGQUIT', 'SIGHUP', 'SIGUSR1', 'SIGUSR2'] },
    user: { type: 'string', pattern: '^[a-z0-9_][a-z0-9_-]{0,31}(?::[a-z0-9_][a-z0-9_-]{0,31})?$' },
  },
});

function refuse(message: string): never { throw new RunError('ENGINE_REQUEST', message); }
const isMap = (value: unknown): value is object => typeof value === 'object' && value !== null && !Array.isArray(value);
const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item: unknown) => typeof item === 'string' && !item.includes('\0'));
const only = (value: unknown, keys: string[]): boolean => isMap(value) && Object.keys(value).every((key) => keys.includes(key));
const portNumber = (value: number): boolean => Number.isInteger(value) && value >= 1 && value <= 65535;
const bytes = (text: string): number => Number(text.slice(0, -1)) * 1024 ** ('kmg'.indexOf(text.slice(-1)) + 1);
function optional<K extends string, T>(key: K, value: T | undefined): Partial<Record<K, T>> {
  const result: Partial<Record<K, T>> = {};
  if (value !== undefined) result[key] = value;
  return result;
}

/** What Docker itself needs. Another engine's dialect replaces only the entries that differ. */
export const dockerDialect = Object.freeze<IntentDialect>({
  engine: 'docker', label: 'Docker', engineOptions: dockerEngineOptions,
  // Publications on the run network bind loopback even if a request names no address.
  networkOptions: Object.freeze({
    'com.docker.network.bridge.host_binding_ipv4': loopback,
    'com.docker.network.bridge.gateway_mode_ipv4': 'nat',
  }),
  health: (check) => check,
  mountField: 'Mounts',
  mountable: () => true,
  mounts: (list) => ({
    Mounts: list.map(({ volume, target, readOnly, noCopy }) => ({
      Type: 'volume', Source: volume, Target: target, ReadOnly: readOnly ?? false,
      VolumeOptions: { NoCopy: noCopy ?? false },
    })),
  }),
  safeMount: (mount) => typeof mount !== 'string' && mount?.Type === 'volume' && objectName.test(mount.Source),
  // The `mount` capability: one granted directory of the tree, as a read-only bind. An engine whose
  // dialect has no `treeBind` refuses every `mount` request.
  treeBind: ({ source, target }) => ({ Type: 'bind', Source: source, Target: target, ReadOnly: true }),
  mountTarget: (mount) => typeof mount === 'string' ? undefined : mount?.Target,
});

// The one host path a workload can be given: the granted directory of the tree, read-only. The core
// sends `mount` only for a workload whose grant names that exact directory. Neither end may be a
// place that holds the host's or the engine's own state.
const reserved = /^\/(?:proc|sys|dev|etc|run|var\/run)(?:\/|$)|\.sock$/;
const cleanPath = (path: string) => typeof path === 'string' && path.startsWith('/') && path !== '/' && !/[\x00-\x1f]/.test(path) &&
  posix.normalize(path) === path && !path.endsWith('/') && !reserved.test(path);
const treeMount = (mount: TreeBind) => only(mount, ['source', 'target']) && cleanPath(mount.source) && cleanPath(mount.target) &&
  /^(?:\/[A-Za-z0-9._-]+)+$/.test(mount.target);
const under = (target: string | undefined, mount: TreeBind) => target === mount.target || String(target).startsWith(mount.target + '/');

const hostEntry = /^[A-Za-z0-9][A-Za-z0-9_.-]*:\d{1,3}(?:\.\d{1,3}){3}$/;

/** The planner and the intent check of one engine that serves the Docker API. */
export function intentPlanner(dialect: IntentDialect): IntentPlanner {
  const { engine, label, bind = loopback } = dialect;
  const validOptions = new Ajv({ allErrors: true, ownProperties: true, strict: true, strictTypes: false })
    .compile<Tuning>(dialect.engineOptions);

  function labels(marks: Marks): Marks {
    if (!isMap(marks) || !Object.values(marks).every((value) => typeof value === 'string')) {
      refuse(`${label} needs the ownership marks of every object it creates.`);
    }
    return { ...marks };
  }

  function healthcheck(health: HealthRequest | undefined): Health {
    if (health === undefined) return { Test: ['NONE'] };
    const { argv, interval, timeout, startPeriod, startInterval, retries } = health;
    const times = [interval, timeout, startPeriod, startInterval, retries];
    if (!only(health, ['argv', 'interval', 'timeout', 'startPeriod', 'startInterval', 'retries']) || !strings(argv) ||
        !times.every((value) => value === undefined || (Number.isSafeInteger(value) && value >= 0))) {
      refuse(`${label} runs a health command given as an argv list, with times in nanoseconds.`);
    }
    return {
      Test: ['CMD', ...argv], ...optional('Interval', interval), ...optional('Timeout', timeout),
      ...optional('StartPeriod', startPeriod), ...optional('StartInterval', startInterval), ...optional('Retries', retries),
    };
  }

  // Each option has one place in the request. None of them is a field the request already sets.
  function tuning(options: unknown = {}): Settings {
    if (!validOptions(options)) {
      const issue = validOptions.errors?.[0];
      if (!issue) throw new RunError('ENGINE_OPTIONS', 'Invalid engine options.');
      const { instancePath, keyword, params } = issue;
      const field = [instancePath.slice(1), keyword === 'additionalProperties' ? params['additionalProperty'] : undefined]
        .filter(Boolean).join('/');
      throw new RunError('ENGINE_OPTIONS', `${label} does not accept the engine option "${field}".`);
    }
    const { memory, shmSize, cpus, pidsLimit, ulimits, tmpfs, platform, stopSignal, user } = options;
    return {
      platform,
      config: { ...optional('User', user), ...optional('StopSignal', stopSignal) },
      host: {
        ...optional('Memory', memory ? bytes(memory) : undefined),
        ...optional('NanoCpus', cpus && Math.round(cpus * 1e9)), ...optional('PidsLimit', pidsLimit),
        ...optional('ShmSize', shmSize ? bytes(shmSize) : undefined),
        ...optional('Ulimits', ulimits && Object.entries(ulimits).map(([Name, { soft, hard }]) => ({ Name, Soft: soft, Hard: hard }))),
        ...optional('Tmpfs', tmpfs && Object.fromEntries(Object.entries(tmpfs)
          .map(([target, { size: limit }]) => [target, limit ? `size=${bytes(limit)}` : '']))),
      },
    };
  }

  const workloadFields = ['kind', 'name', 'marks', 'image', 'argv', 'entrypoint', 'env', 'network', 'mounts', 'mount',
    'endpoints', 'health', 'engineOptions'];

  function workload(request: WorkloadRequest): WorkloadIntent {
    const { name, marks, image, argv, entrypoint, env = {}, network, mounts = [], endpoints = [], health } = request;
    if (!only(request, workloadFields)) refuse(`${label} was asked for a workload field it does not know.`);
    if (!imageId.test(image ?? '')) refuse(`${label} runs a workload from the exact ID of a local image.`);
    if (!only(network, ['id', 'aliases']) || !fullId.test(network.id ?? '') || !strings(network.aliases ?? [])) {
      refuse(`${label} attaches a workload to the run network by its exact ID, and to no other network.`);
    }
    if (![argv, entrypoint].every((list) => list === undefined || strings(list)) || !isMap(env)) {
      refuse(`${label} needs the command as argv lists and the environment as a map.`);
    }
    if (!Array.isArray(mounts) || !mounts.every((mount) => only(mount, ['volume', 'target', 'readOnly', 'noCopy']) &&
        objectName.test(mount.volume ?? '') && typeof mount.target === 'string' && mount.target.startsWith('/') &&
        dialect.mountable(mount))) {
      refuse(`${label} mounts only run volumes named by exact ID. A host path is refused.`);
    }
    const { mount } = request;
    if (mount !== undefined && (!dialect.treeBind || !treeMount(mount) || mounts.some(({ target }) => under(target, mount)))) {
      refuse(`${label} mounts ${dialect.treeBind ? 'one granted directory of the tree, read-only, at a target of its own' :
        'no directory of the tree'}. Any other host path is refused.`);
    }
    const attached = dialect.mounts(mounts);
    if (mount) {
      if (!dialect.treeBind || !('Mounts' in attached)) refuse('This engine cannot bind a tree.');
      attached.Mounts.push(dialect.treeBind(mount));
    }
    if (!Array.isArray(endpoints) || !endpoints.every((endpoint) => only(endpoint, ['target', 'protocol', 'host', 'port']) &&
        portNumber(endpoint.target) && ['tcp', 'udp'].includes(endpoint.protocol) && endpoint.host === loopback &&
        (endpoint.port === 'auto' || portNumber(endpoint.port)))) {
      refuse(`${label} publishes an endpoint on 127.0.0.1 only.`);
    }
    const bindings = Object.fromEntries(endpoints.map(({ target, protocol, port }) => [
      `${target}/${protocol}`, [{ HostIp: bind, HostPort: port === 'auto' ? '' : String(port) }],
    ]));
    if (Object.keys(bindings).length !== endpoints.length) refuse(`${label} publishes each workload port once.`);
    const { platform, config, host } = tuning(request.engineOptions);
    return {
      engine, kind: 'workload', name, ...optional('platform', platform),
      ...optional('mount', mount && { source: mount.source, target: mount.target }),
      body: {
        Image: image, Labels: labels(marks), ...optional('Cmd', argv), ...optional('Entrypoint', entrypoint),
        Env: Object.entries(env).map(([key, setting]) => `${key}=${setting}`),
        Healthcheck: dialect.health(healthcheck(health)),
        ExposedPorts: Object.fromEntries(Object.keys(bindings).map((key) => [key, {}])),
        HostConfig: {
          NetworkMode: network.id, PortBindings: bindings, ...attached, ...host,
        },
        // The command starts in the mounted directory, as it would in the repo.
        ...optional('WorkingDir', mount?.target),
        NetworkingConfig: { EndpointsConfig: { [network.id]: { NetworkID: network.id, Aliases: network.aliases ?? [] } } },
        ...config,
      },
      // Run values. The journal keeps a digest of each in place of the value.
      sealed: ['body.Cmd', 'body.Entrypoint', 'body.Env', 'body.Healthcheck'],
    };
  }

  const planners = {
    // The private network of one run.
    network: ({ name, marks }: Pick<ResourceRequest, 'name' | 'marks'>): DockerIntent => ({
      engine, kind: 'network', name,
      body: { Name: name, Driver: 'bridge', EnableIPv6: false, Labels: labels(marks), Options: { ...dialect.networkOptions } },
    }),
    volume: ({ name, marks }: Pick<ResourceRequest, 'name' | 'marks'>): DockerIntent => ({
      engine, kind: 'volume', name, body: { Name: name, Driver: 'local', Labels: labels(marks) },
    }),
    workload,
  };

  /** Turns one neutral resource request into this engine's intent for it. It reaches nothing. */
  function planIntent(request: ResourceRequest): DockerIntent {
    if (!isMap(request) || !Object.hasOwn(planners, request.kind)) refuse(`${label} creates a network, a volume or a workload.`);
    if (!objectName.test(request.name ?? '')) refuse(`${label} needs the exact run-scoped name of the object.`);
    if (request.kind !== 'workload' && !only(request, ['kind', 'name', 'marks'])) {
      refuse(`${label} was asked for a ${request.kind} field it does not know.`);
    }
    return request.kind === 'workload' ? workload(request) : planners[request.kind](request);
  }

  const hostFields = ['NetworkMode', 'PortBindings', dialect.mountField, 'Memory', 'NanoCpus', 'PidsLimit', 'ShmSize', 'Ulimits',
    'Tmpfs', ...(dialect.hosts ? ['ExtraHosts'] : [])];
  const bodyFields = ['Image', 'Labels', 'Cmd', 'Entrypoint', 'Env', 'Healthcheck', 'ExposedPorts', 'HostConfig',
    'NetworkingConfig', 'User', 'StopSignal', 'WorkingDir'];

  // A host path is in an intent only as the one read-only bind its own `mount` names, with the working
  // directory set to it. Without `mount`, no bind and no working directory pass.
  function safeMounts({ mount, body }: WorkloadIntent): boolean {
    const host = body.HostConfig;
    const entries = dialect.mountField === 'Mounts' && 'Mounts' in host ? host.Mounts
      : dialect.mountField === 'Binds' && 'Binds' in host ? host.Binds : undefined;
    if (!Array.isArray(entries)) return false;
    const others = entries.filter((entry) => !dialect.safeMount(entry));
    if (mount === undefined) return others.length === 0 && body.WorkingDir === undefined;
    return !!dialect.treeBind && !!dialect.mountTarget && treeMount(mount) && others.length === 1 &&
      isDeepStrictEqual(others[0], dialect.treeBind(mount)) && body.WorkingDir === mount.target &&
      !entries.some((entry) => entry !== others[0] && under(dialect.mountTarget?.(entry), mount));
  }

  // A workload intent cannot be planned again from itself, so its safety rules are checked field by field.
  function safeWorkload(intent: WorkloadIntent): boolean {
    const { body, platform } = intent;
    const host = body?.HostConfig;
    const network = host?.NetworkMode;
    return only(body, bodyFields) && only(host, hostFields) && imageId.test(body.Image) && isMap(body.Labels) &&
      fullId.test(network ?? '') && isDeepStrictEqual(Object.keys(body.NetworkingConfig?.EndpointsConfig ?? {}), [network]) &&
      body.NetworkingConfig.EndpointsConfig[network]?.NetworkID === network &&
      safeMounts(intent) &&
      (host.ExtraHosts === undefined || (Array.isArray(host.ExtraHosts) && host.ExtraHosts.every((entry) => hostEntry.test(entry)))) &&
      isMap(host.PortBindings) && Object.values(host.PortBindings).every((list) => Array.isArray(list) && list.length === 1 &&
        list[0]?.HostIp === bind && /^\d*$/.test(list[0].HostPort)) &&
      isDeepStrictEqual(Object.keys(body.ExposedPorts ?? {}), Object.keys(host.PortBindings)) &&
      (platform === undefined || validOptions({ platform }));
  }

  /**
   * Confirms that an intent is one `planIntent` could have made, before anything is sent. A network or
   * volume intent must equal the plan of its own name and marks. A workload intent must keep every
   * safety rule: an exact network, run volumes and at most the one named read-only tree mount, loopback
   * publications and no field off the list.
   */
  function checkIntent(intent: DockerIntent): DockerIntent {
    if (!intent) refuse('Missing intent.');
    const { engine: claimed, kind, name, body } = intent;
    const known = claimed === engine && Object.hasOwn(planners, kind) && objectName.test(name ?? '') && isMap(body);
    const safe = known && (kind === 'workload'
      ? only(intent, ['engine', 'kind', 'name', 'platform', 'mount', 'body', 'sealed']) && safeWorkload(intent)
      : isDeepStrictEqual(intent, planners[kind]({ name, marks: body.Labels })));
    if (!safe) throw new RunError('ENGINE_REQUEST', `${label} creates only what its own plan describes.`);
    return intent;
  }

  return { planIntent, checkIntent };
}

export const { planIntent, checkIntent } = intentPlanner(dockerDialect);
