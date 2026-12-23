import { createHash } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { lstat, mkdir, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { commandName } from '../../branding.ts';
import type { Isolation } from '../../plan/overlay.ts';
import { apiBackend } from '../docker.ts';
import type { DockerApi, Marks } from '../docker-contracts.ts';
import { RunError } from '../errors.ts';
import { field } from '../field.ts';
import { at, inspectOne, unexpected, type Command } from './command.ts';
import type { Limits, MachineSize, NetworkIntent } from './contracts.ts';
import { engineImage, guest, isMachine, machineOf, networkOf } from './intents.ts';

// The virtual machines of a run and the Docker engine in each. The engine's socket is the only way in, and it lives
// in a folder that only the operator can open.

const socketInside = '/var/run/docker.sock';
const loopback = '127.0.0.1';
const attempts = 3;
const sideBySide = 4;
/** Published ports inside a machine start here, above the ports that Linux gives to outgoing connections. */
const firstPort = 64_000;

// Limits on a container need control groups that are handed down before the engine starts. Without them the
// engine would accept a limit and not keep it, so the machine ends instead. `exec` makes the engine the first
// process: when it ends, the machine ends.
//
// The machine of a single container also passes on what the other machines of the run send to that container, on every
// port but the published ones. This Mac is the gateway of the run network, and it gets the published ports only. The
// engine has room for one private network, so the address of the container is known.
const containerAddress = '172.30.0.2';
const passOn = `mac=$(ip route | awk '$1 == "default" { print $3; exit }')
run=$(ip route | awk '$1 ~ "/" && / dev eth0 / { print $1; exit }')
[ -n "$mac" ] && [ -n "$run" ]
iptables -t nat -N RUN
iptables -t nat -A RUN -s $mac -j RETURN
for p in tcp udp; do
  iptables -t nat -A RUN -p $p ! --dport ${firstPort}:${firstPort + 511} -j DNAT --to-destination ${containerAddress}
done
iptables -t nat -A PREROUTING -i eth0 -s $run -j RUN
iptables -N DOCKER-USER
iptables -A DOCKER-USER -i eth0 -s $mac -j RETURN
iptables -A DOCKER-USER -i eth0 -s $run -d ${containerAddress} -j ACCEPT
`;
const bootScript = (isolation: Isolation) => `set -e
mount -o remount,rw /proc/sys
cd /sys/fs/cgroup
mkdir -p init
for i in 1 2 3; do for p in $(cat cgroup.procs); do echo $p > init/cgroup.procs 2>/dev/null || true; done; done
for c in cpu memory pids; do echo "+$c" > cgroup.subtree_control; done
cd /
${isolation === 'vm-per-container' ? passOn : ''}exec dockerd --feature containerd-snapshotter=true -H unix://${socketInside}${
  isolation === 'vm-per-container' ? ' --bip 172.30.1.1/24 --default-address-pool base=172.30.0.0/24,size=24' : ''}`;

/** A connection to the engine of a running machine. */
export interface Machine {
  engine: DockerApi;
  socket: string;
  /** The loopback port of this Mac for each port the machine publishes, by `<port>/<protocol>`. */
  published: ReadonlyMap<string, number>;
  /** What the engine calls each image that was loaded, by variant digest. */
  images: Map<string, string>;
  /** Its address on the run network. */
  address: string | undefined;
}

const mismatch = () => new RunError('OWNERSHIP_MISMATCH', 'A virtual machine with the recorded name carries other marks.');
export function marksOf(value: unknown): Marks {
  const labels = at(value, 'configuration', 'labels');
  if (!labels || typeof labels !== 'object') return {};
  return Object.fromEntries(Object.entries(labels).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}
export const sameMarks = (actual: Marks, expected: Marks): boolean => Object.entries(expected).every(([key, value]) => actual[key] === value);

/** The private folder of one run network, for the engine sockets of its machines. A Unix socket path has room for about 100 bytes, so its name is short. */
export function folderOf(name: string, home: string = join(homedir(), `.${commandName}-vms`)): string {
  return join(home, createHash('sha256').update(name).digest('hex').slice(0, 16));
}

/** The engine socket of a machine on this Mac. */
export function socketOf(machine: string, home?: string): string {
  const network = networkOf(machine);
  return join(folderOf(network, home), 's' + machine.slice(network.length + 1));
}

async function privateFolder(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  for (const folder of [join(path, '..'), path]) {
    const info = await lstat(folder);
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
      throw new RunError('ENGINE_SOCKET', `The folder for engine sockets must be yours alone, with mode 0700: ${folder}`);
    }
  }
  if (Buffer.byteLength(join(path, 's00')) > 100) throw new RunError('ENGINE_SOCKET', 'The path of your home folder is too long for an engine socket.');
}

// Loopback ports that are free now. They are held together, so no two are the same.
async function freePorts(count: number, udp: boolean): Promise<number[]> {
  const held = await Promise.all(Array.from({ length: count }, () => new Promise<{ port: number; close(done: () => void): void }>((resolve, reject) => {
    if (udp) {
      const socket = createSocket('udp4');
      socket.once('error', reject).bind(0, loopback, () => resolve({ port: socket.address().port, close: (done) => socket.close(done) }));
      return;
    }
    const server = createServer();
    server.once('error', reject).listen(0, loopback, () => {
      const address = server.address();
      if (!address || typeof address === 'string') return reject(unexpected());
      resolve({ port: address.port, close: (done) => server.close(done) });
    });
  })));
  await Promise.all(held.map(({ close }) => new Promise<void>((resolve) => close(resolve))));
  return held.map(({ port }) => port);
}

interface Ports { tcp: number[]; udp: number[] }
/** Ports for several machines, chosen together so that no two get the same. */
async function portsFor(sizes: MachineSize[]): Promise<Ports[]> {
  const total = (key: 'tcp' | 'udp') => sizes.reduce((sum, size) => sum + size[key], 0);
  const [streams, datagrams] = await Promise.all([freePorts(total('tcp'), false), freePorts(total('udp'), true)]);
  return sizes.map(({ tcp, udp }) => ({ tcp: streams.splice(0, tcp), udp: datagrams.splice(0, udp) }));
}
const publications = ({ tcp, udp }: Ports): string[] => [['tcp', tcp] as const, ['udp', udp] as const].flatMap(([protocol, ports]) =>
  ports.flatMap((port, index) => ['--publish', `${loopback}:${port}:${firstPort + index}/${protocol}`]));

const open = (socket: string): DockerApi => apiBackend(socket, {
  type: 'apple', label: 'The engine in the virtual machine', api: '/v1.48', ...guest,
  async identify(get) {
    const id = field(await get('/info'), 'ID');
    if (typeof id !== 'string' || !id) throw unexpected();
    return id;
  },
});

/** Reads one machine. Null when there is none. A machine that is not running has no engine. */
async function look(command: Command, name: string, expected: Marks): Promise<{ running: boolean; published: ReadonlyMap<string, number>; address: string | undefined } | null> {
  const found = await inspectOne(command, ['inspect', name]);
  if (found === null) return null;
  if (!sameMarks(marksOf(found), expected)) throw mismatch();
  const listed = at(found, 'configuration', 'publishedPorts');
  if (!Array.isArray(listed)) throw unexpected();
  const published = new Map<string, number>();
  for (const item of listed as unknown[]) {
    const [host, port, inside, protocol] = ['hostAddress', 'hostPort', 'containerPort', 'proto'].map((key) => field(item, key));
    if (host !== loopback) throw new RunError('ENGINE_PUBLICATION', 'The virtual machine publishes a port on an address other than 127.0.0.1.');
    if (typeof port !== 'number' || typeof inside !== 'number' || typeof protocol !== 'string') throw unexpected();
    published.set(`${inside}/${protocol}`, port);
  }
  const networks = at(found, 'status', 'networks');
  const text = Array.isArray(networks) ? field(networks[0], 'ipv4Address') : undefined;
  const address = typeof text === 'string' ? /^\d+(?:\.\d+){3}(?=\/|$)/.exec(text)?.[0] : undefined;
  return { running: at(found, 'status', 'state') === 'running', published, address };
}

/** Connects to a machine with these marks. Null when it is gone or has stopped. */
export async function connect(command: Command, name: string, marks: Marks, { home }: Limits): Promise<Machine | null> {
  const found = await look(command, name, marks);
  if (!found?.running) return null;
  const socket = socketOf(name, home);
  return { engine: open(socket), socket, published: found.published, images: new Map(), address: found.address };
}

/** Every machine of these run networks, running or not. */
export async function listMachines(command: Command, networks: readonly string[]): Promise<{ name: string; labels: Marks }[]> {
  const listed = await command.read(['ls', '--all', '--format', 'json']);
  if (!Array.isArray(listed)) throw unexpected();
  return listed.flatMap((item: unknown) => {
    const name = field(item, 'id');
    return isMachine(name) && networks.includes(networkOf(name)) ? [{ name, labels: marksOf(item) }] : [];
  });
}

async function removeMachine(command: Command, name: string): Promise<void> {
  const failed = await command.attempt(['delete', '--force', name]);
  if (failed && failed !== 'absent') throw new RunError('ENGINE_OPERATION', 'The virtual machine could not be removed.');
}

/** Removes the machines of a run network with these marks, and their folder. No machine is not an error. */
export async function removeMachines(command: Command, network: string, marks: Marks, { home }: Limits): Promise<void> {
  const found = await listMachines(command, [network]);
  if (!found.every(({ labels }) => sameMarks(labels, marks))) throw mismatch();
  for (const { name } of found) await removeMachine(command, name);
  await rm(folderOf(network, home), { recursive: true, force: true });
}

// Starts one machine and waits for its engine.
async function startMachine(command: Command, name: string, { labels, isolation }: NetworkIntent, size: MachineSize, first: Ports, limits: Limits): Promise<Machine> {
  const bootMs = limits.bootMs ?? 90_000;
  let ports: Ports | undefined = first;
  for (let attempt = 1; ; attempt++) {
    const failed = await command.attempt(['run', '--detach', '--progress', 'none', '--name', name, '--network', networkOf(name),
      ...Object.entries(labels).flatMap(([key, value]) => ['--label', `${key}=${value}`]),
      '--cpus', String(size.cpus), '--memory', `${size.memoryMiB}M`, '--cap-add', 'ALL',
      '--publish-socket', `${socketOf(name, limits.home)}:${socketInside}`, ...publications(ports ?? first),
      '--entrypoint', '/bin/sh', engineImage, '-c', bootScript(isolation)], { timeoutMs: bootMs });
    if (!failed) break;
    // Another program may take a free port first. Nothing of the failed machine may stay under this name.
    if (failed !== 'busy' || attempt === attempts) throw new RunError('ENGINE_OPERATION', 'The virtual machine could not be started.');
    if (await look(command, name, labels)) await removeMachine(command, name);
    await rm(socketOf(name, limits.home), { force: true });
    [ports] = await portsFor([size]);
  }
  for (const deadline = Date.now() + bootMs; ;) {
    const found = await connect(command, name, labels, limits);
    if (!found) throw new RunError('ENGINE_OPERATION', 'The engine in the virtual machine ended while it started.');
    // A client never reconnects, so each attempt has its own.
    try {
      await found.engine.identify();
      return found;
    } catch (error) {
      found.engine.close();
      if (!(error instanceof RunError) || error.code !== 'ENGINE_UNAVAILABLE') throw error;
      if (Date.now() >= deadline) throw new RunError('ENGINE_TIMEOUT', 'The engine in the virtual machine did not start in time.');
    }
    await delay(150);
  }
}

/** Starts every machine of a new run network, a few at a time, and waits for their engines. */
export async function startMachines(command: Command, network: string, intent: NetworkIntent, limits: Limits): Promise<Map<string, Machine>> {
  await privateFolder(folderOf(network, limits.home));
  const ports = await portsFor(intent.machines);
  const waiting = intent.machines.flatMap((size, index) => {
    const chosen = ports[index];
    return chosen ? [{ name: machineOf(network, intent.isolation === 'shared-vm' ? undefined : index), size, chosen }] : [];
  });
  const started = new Map<string, Machine>();
  const failures: unknown[] = [];
  // After a failure no other machine starts, and none is left starting when the failure is reported.
  await Promise.all(Array.from({ length: sideBySide }, async () => {
    for (let next = waiting.shift(); next && !failures.length; next = waiting.shift()) {
      try {
        started.set(next.name, await startMachine(command, next.name, intent, next.size, next.chosen, limits));
      } catch (error) {
        failures.push(error);
      }
    }
  }));
  if (failures.length) {
    for (const { engine } of started.values()) engine.close();
    throw failures[0];
  }
  return started;
}
