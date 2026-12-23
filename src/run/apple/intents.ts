import { createHash } from 'node:crypto';
import { availableParallelism, totalmem } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { commandName } from '../../branding.ts';
import type { Isolation } from '../../plan/overlay.ts';
import { dockerDialect, dockerEngineOptions, fullId, intentPlanner, objectName } from '../docker-intents.ts';
import type { DockerIntent, ResourceRequest, WorkloadRequest } from '../docker-contracts.ts';
import { RunError } from '../errors.ts';
import { field } from '../field.ts';
import type { Member, NetworkRequest, VolumeRequest } from '../runtime-contracts.ts';
import type { AppleIntent, MachineSize, WorkloadIntent } from './contracts.ts';

// What sbx asks of Apple's `container`: one virtual machine for each run or for each workload, and in it an
// unprivileged Docker engine request for every volume and workload. Planning reaches nothing.

/** The engine that runs inside every virtual machine. The digest is part of sbx, so an approval of sbx pins it. */
export const engineImage = 'docker.io/library/docker@sha256:2a232a42256f70d78e3cc5d2b5d6b3276710a0de0596c145f627ecfae90282ac';

function refuse(message: string): never { throw new RunError('ENGINE_REQUEST', message); }

/** `engineOptions.apple` for one workload. Docker's allow-list without `platform`: the machine runs its own architecture only. */
const { platform: _platform, ...options } = dockerEngineOptions.properties;
export const appleEngineOptions = Object.freeze({ ...dockerEngineOptions, properties: options });

/** The rules for requests to the engine inside a machine. */
export const guest = intentPlanner({
  ...dockerDialect, engine: 'apple', label: 'The engine in the virtual machine', engineOptions: appleEngineOptions,
  // Apple forwards a loopback port of this Mac to the machine's own address, so the engine must listen there.
  // No other sandbox reaches that address: each run has an Apple network of its own.
  bind: '0.0.0.0', networkOptions: Object.freeze({}),
  treeBind: undefined, mountTarget: undefined, hosts: true,
});

// Apple's service takes names of at most 63 characters, and an object name is longer. The marks still hold the whole identity.
// The run network and the one machine of a run share a name. The machine of a single workload adds its index in the
// plan, so every later command finds the machines of a run network from its name alone.
const networkId = new RegExp(`^${commandName}-[a-f0-9]{40}$`);
const machineId = new RegExp(`^(${commandName}-[a-f0-9]{40})(?:-(?:0|[1-9]\\d?))?$`);
const maxMachines = 64;
export const machineName = (name: string): string => `${commandName}-${createHash('sha256').update(name).digest('hex').slice(0, 40)}`;
export const isNetwork = (id: unknown): id is string => typeof id === 'string' && networkId.test(id);
export const isMachine = (id: unknown): id is string => typeof id === 'string' && machineId.test(id);
/** The run network that a machine belongs to. */
export const networkOf = (machine: string): string => machineId.exec(machine)?.[1] ?? '';
/** The machine that holds a workload: the one of its run, or its own. */
export function machineOf(network: string, index?: number): string {
  if (!isNetwork(network)) refuse('An object joins the network of its run by exact ID, and no other network.');
  if (index === undefined) return network;
  if (!Number.isInteger(index) || index < 0 || index >= maxMachines) refuse('A workload has the machine of its place in the plan.');
  return `${network}-${index}`;
}

// An image as Apple names it, with the digest of its variant for this machine.
const imageId = /^([a-z0-9][^#\s]{0,511})#(sha256:[a-f0-9]{64})$/;
export function parseImage(id: string): { name: string; digest: string } {
  const [, name, digest] = imageId.exec(id) ?? [];
  if (!name || !digest) refuse('A workload runs from the exact ID of a local image.');
  return { name, digest };
}
export const formatImage = (name: string, digest: string): string => `${name}#${digest}`;

/** An object inside a machine: the machine's name, then the ID its engine gave. */
export function parseId(kind: 'container' | 'volume', id: string): { machine: string; inner: string } {
  const [machine = '', inner = '', ...rest] = typeof id === 'string' ? id.split('/') : [];
  if (rest.length || !isMachine(machine) || !(kind === 'volume' ? objectName : fullId).test(inner)) {
    throw new RunError('OWNERSHIP_MISMATCH', 'An exact recorded object ID is required.');
  }
  return { machine, inner };
}

// The engine gives its network an ID only once the machine runs. Until then a plan carries this one.
const standIn = (machine: string): string => createHash('sha256').update(machine).digest('hex');

const mebibyte = 1024 ** 2;
const guestMiB = 512;
const unlimitedMiB = 512;
const smallest = { 'shared-vm': 2048, 'vm-per-container': 1024 };
const maxPorts = 512;
function memoryOf(options: object | undefined): number {
  const text = field(options, 'memory');
  if (typeof text !== 'string' || !/^\d+[kmg]$/.test(text)) return unlimitedMiB;
  return Math.ceil(Number(text.slice(0, -1)) * 1024 ** ('kmg'.indexOf(text.slice(-1)) + 1) / mebibyte);
}

/** Room for these workloads: the limits they declare, plus the engine's own share. */
function sizeFor(members: Member[], isolation: Isolation): MachineSize {
  // A workload that is replaced overlaps the old one, so ports are reserved twice.
  const count = (wanted: string) => 2 * members.flatMap(({ endpoints }) => endpoints).filter(({ protocol }) => protocol === wanted).length;
  const [tcp, udp] = [count('tcp'), count('udp')];
  if (tcp + udp > maxPorts) refuse(`One virtual machine publishes at most ${maxPorts / 2} ports.`);
  const asked = members.reduce((sum, { engineOptions }) => sum + memoryOf(engineOptions), guestMiB);
  const cpus = members.reduce((most, { engineOptions }) => Math.max(most, Math.ceil(Number(field(engineOptions, 'cpus') ?? 0))), 4);
  return { cpus: Math.min(cpus, availableParallelism()), memoryMiB: Math.max(asked, smallest[isolation]), tcp, udp };
}

/** Machines never ask for more than half of this Mac: a shared one gets less room, and single ones are refused. */
function machinesFor(members: Member[] | undefined, isolation: Isolation): MachineSize[] {
  const half = Math.floor(totalmem() / mebibyte / 2);
  if (isolation === 'shared-vm') {
    const size = members ? sizeFor(members, isolation) : { ...sizeFor([], isolation), tcp: 32, udp: 4 };
    return [{ ...size, memoryMiB: Math.min(size.memoryMiB, Math.max(half, smallest[isolation])) }];
  }
  if (!members?.length || members.length > maxMachines) refuse(`A run has a virtual machine for each of 1 to ${maxMachines} containers.`);
  const sizes = members.map((member) => sizeFor([member], isolation));
  const total = sizes.reduce((sum, { memoryMiB }) => sum + memoryMiB, 0);
  if (total > half) {
    refuse(`A virtual machine for each container needs ${total} MiB of memory in total, and half of this Mac is ${half} MiB. ` +
      'Lower the memory limits, or use `isolation: shared-vm`.');
  }
  return sizes;
}

function network({ name, marks, members, isolation = 'shared-vm' }: NetworkRequest): AppleIntent {
  return { engine: 'apple', kind: 'network', name, labels: { ...marks }, isolation, engineImage, machines: machinesFor(members, isolation) };
}

function volume({ name, marks, network }: VolumeRequest): AppleIntent {
  if (!network) refuse('A volume lives in a virtual machine of its run network.');
  return { engine: 'apple', kind: 'volume', name, machine: machineOf(network.id, network.machine), request: guest.planIntent({ kind: 'volume', name, marks }) };
}

function workload(request: WorkloadRequest): AppleIntent {
  const { name, image, network: { id, machine: index, peers = [], ...network }, mounts = [], endpoints = [] } = request;
  const machine = machineOf(id, index);
  if (endpoints.some(({ port }) => port !== 'auto')) refuse('The loopback port of an endpoint is chosen when the virtual machine starts.');
  const inner = guest.planIntent({
    ...request, image: parseImage(image).digest, network: { ...network, id: standIn(machine) },
    mounts: mounts.map((mount) => {
      const { machine: holder, inner } = parseId('volume', mount.volume);
      if (holder !== machine) refuse('A volume in another virtual machine cannot be mounted.');
      return { ...mount, volume: inner };
    }),
  });
  const sealed = 'sealed' in inner ? inner.sealed.map((path) => 'request.' + path) : [];
  // A workload finds its own names in its own machine, also when another one shares them.
  const others = peers.map((peer) => ({ machine: machineOf(id, peer.machine), aliases: peer.aliases.filter((alias) => !network.aliases.includes(alias)) }));
  if (!safePeers(others, machine)) refuse('A workload calls the containers in other virtual machines of its run by plain names.');
  return { engine: 'apple', kind: 'workload', name, machine, image, request: inner, sealed, peers: others };
}

const hostName = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const safePeers = (peers: WorkloadIntent['peers'], own: string): boolean => Array.isArray(peers) && peers.every(({ machine, aliases, ...rest }) =>
  isMachine(machine) && machine !== own && networkOf(machine) === networkOf(own) && Object.keys(rest).length === 0 &&
  Array.isArray(aliases) && aliases.every((alias) => hostName.test(alias)));

/** Turns one neutral resource request into the intent for it. */
export function planIntent(request: ResourceRequest): AppleIntent {
  if (!objectName.test(request.name)) refuse('The exact run-scoped name of the object is required.');
  if (request.kind === 'network') return network(request);
  if (request.kind === 'volume') return volume(request);
  if (request.kind === 'workload') return workload(request);
  return refuse('Apple\'s container holds a network, a volume or a workload.');
}

function safeNetwork(intent: AppleIntent): boolean {
  if (intent.kind !== 'network') return false;
  const { labels, isolation, machines } = intent;
  const whole = (value: number, low: number, high: number) => Number.isInteger(value) && value >= low && value <= high;
  return !!labels && Object.entries(labels).every(([key, value]) => /^[A-Za-z0-9_.-]+$/.test(key) && /^[A-Za-z0-9_.-]*$/.test(String(value))) &&
    Object.hasOwn(smallest, isolation) && Array.isArray(machines) && whole(machines.length, 1, isolation === 'shared-vm' ? 1 : maxMachines) &&
    machines.every(({ cpus, memoryMiB, tcp, udp }) => whole(cpus, 1, 1024) && whole(memoryMiB, smallest[isolation], 2 ** 24) &&
      whole(tcp, 0, maxPorts) && whole(udp, 0, maxPorts)) &&
    isDeepStrictEqual(intent, {
      engine: 'apple', kind: 'network', name: intent.name, labels, isolation, engineImage,
      machines: machines.map(({ cpus, memoryMiB, tcp, udp }) => ({ cpus, memoryMiB, tcp, udp })),
    });
}

function safeInner(intent: AppleIntent): boolean {
  if (intent.kind === 'network' || !isMachine(intent.machine) || !intent.request) return false;
  const request = guest.checkIntent(intent.request);
  if (request.name !== intent.name || request.kind !== intent.kind) return false;
  if (intent.kind === 'volume') return Object.keys(intent).length === 5;
  return Object.keys(intent).length === 8 && request.kind === 'workload' && request.body.Image === parseImage(intent.image).digest &&
    request.body.HostConfig.NetworkMode === standIn(intent.machine) && request.body.HostConfig.ExtraHosts === undefined &&
    Object.values(request.body.HostConfig.PortBindings).every(([binding]) => binding?.HostPort === '') && safePeers(intent.peers, intent.machine);
}

/** Confirms that an intent is one `planIntent` could have made, before anything is started. */
export function checkIntent(intent: AppleIntent): AppleIntent {
  const known = intent?.engine === 'apple' && objectName.test(intent.name ?? '') && (safeNetwork(intent) || safeInner(intent));
  if (!known) refuse('Apple\'s container creates only what its own plan describes.');
  return intent;
}

/** The request for the engine, with what only the running machines know: the network, the loaded image, the ports and the other machines. */
export function resolved(intent: Extract<DockerIntent, { kind: 'workload' }>, found: { network: string; image: string; ports: ReadonlyMap<string, number>; hosts: string[] }): DockerIntent {
  const { body } = intent;
  const [endpoint] = Object.values(body.NetworkingConfig.EndpointsConfig);
  const { PortBindings } = body.HostConfig;
  return { ...intent, body: {
    ...body, Image: found.image,
    HostConfig: { ...body.HostConfig, ...(found.hosts.length && { ExtraHosts: found.hosts }), NetworkMode: found.network, PortBindings: Object.fromEntries(Object.entries(PortBindings).map(([key, list]) =>
      [key, list.map((binding) => ({ ...binding, HostPort: String(found.ports.get(key) ?? '') }))])) },
    NetworkingConfig: { EndpointsConfig: { [found.network]: { NetworkID: found.network, Aliases: endpoint?.Aliases ?? [] } } },
  } };
}
