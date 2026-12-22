import { createHash } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { lstat, mkdir, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { commandName } from '../../branding.ts';
import { apiBackend } from '../docker.ts';
import type { DockerApi, Marks } from '../docker-contracts.ts';
import { RunError } from '../errors.ts';
import { field } from '../field.ts';
import { at, inspectOne, unexpected, type Command } from './command.ts';
import type { Limits, NetworkIntent } from './contracts.ts';
import { engineImage, guest } from './intents.ts';

// One virtual machine and the Docker engine in it. The engine's socket is the only way in, and it lives
// in a folder that only the operator can open.

const socketInside = '/var/run/docker.sock';
const loopback = '127.0.0.1';
const attempts = 3;

// Limits on a container need control groups that are handed down before the engine starts. Without them the
// engine would accept a limit and not keep it, so the machine ends instead. `exec` makes the engine the first
// process: when it ends, the machine ends.
const bootScript = `set -e
mount -o remount,rw /proc/sys
cd /sys/fs/cgroup
mkdir -p init
for i in 1 2 3; do for p in $(cat cgroup.procs); do echo $p > init/cgroup.procs 2>/dev/null || true; done; done
for c in cpu memory pids; do echo "+$c" > cgroup.subtree_control; done
cd /
exec dockerd --feature containerd-snapshotter=true -H unix://${socketInside}`;

/** A connection to the engine of a running machine. */
export interface Machine {
  engine: DockerApi;
  socket: string;
  /** The loopback port of this Mac for each port the machine publishes, by `<port>/<protocol>`. */
  published: ReadonlyMap<string, number>;
  /** The ports inside the machine that a container of this process holds, by container. */
  held: Map<string, string[]>;
  /** What the engine calls each image that was loaded, by variant digest. */
  images: Map<string, string>;
}

const mismatch = () => new RunError('OWNERSHIP_MISMATCH', 'A virtual machine with the recorded name carries other marks.');
export function marksOf(value: unknown): Marks {
  const labels = at(value, 'configuration', 'labels');
  if (!labels || typeof labels !== 'object') return {};
  return Object.fromEntries(Object.entries(labels).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}
export const sameMarks = (actual: Marks, expected: Marks): boolean => Object.entries(expected).every(([key, value]) => actual[key] === value);

/** The private folder of one machine. A Unix socket path has room for about 100 bytes, so its name is short. */
export function folderOf(name: string, home: string = join(homedir(), `.${commandName}-vms`)): string {
  return join(home, createHash('sha256').update(name).digest('hex').slice(0, 16));
}

async function privateFolder(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  for (const folder of [join(path, '..'), path]) {
    const info = await lstat(folder);
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
      throw new RunError('ENGINE_SOCKET', `The folder for engine sockets must be yours alone, with mode 0700: ${folder}`);
    }
  }
  if (Buffer.byteLength(join(path, 's')) > 100) throw new RunError('ENGINE_SOCKET', 'The path of your home folder is too long for an engine socket.');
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

// Ports inside the machine start here. The number means nothing outside it.
const firstPort = 20_000;
async function publications({ tcp, udp }: NetworkIntent['machine']): Promise<string[]> {
  const [streams, datagrams] = await Promise.all([freePorts(tcp, false), freePorts(udp, true)]);
  const flags = (ports: number[], protocol: string) => ports.flatMap((port, index) => ['--publish', `${loopback}:${port}:${firstPort + index}/${protocol}`]);
  return [...flags(streams, 'tcp'), ...flags(datagrams, 'udp')];
}

const open = (socket: string): DockerApi => apiBackend(socket, {
  type: 'apple', label: 'The engine in the virtual machine', api: '/v1.48', ...guest,
  async identify(get) {
    const id = field(await get('/info'), 'ID');
    if (typeof id !== 'string' || !id) throw unexpected();
    return id;
  },
});

/** Reads one machine. Null when there is none. A machine that is not running has no engine. */
async function look(command: Command, name: string, expected: Marks): Promise<{ running: boolean; published: ReadonlyMap<string, number> } | null> {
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
  return { running: at(found, 'status', 'state') === 'running', published };
}

/** Connects to the machine of a run network with these marks. Null when it is gone or has stopped. */
export async function connect(command: Command, name: string, marks: Marks, { home }: Limits): Promise<Machine | null> {
  const found = await look(command, name, marks);
  if (!found?.running) return null;
  const socket = join(folderOf(name, home), 's');
  return { engine: open(socket), socket, published: found.published, held: new Map(), images: new Map() };
}

/** Removes the machine with these marks and its folder. No machine is not an error. */
export async function removeMachine(command: Command, name: string, marks: Marks, { home }: Limits): Promise<void> {
  if (await look(command, name, marks)) {
    const failed = await command.attempt(['delete', '--force', name]);
    if (failed && failed !== 'absent') throw new RunError('ENGINE_OPERATION', 'The virtual machine could not be removed.');
  }
  await rm(folderOf(name, home), { recursive: true, force: true });
}

/** Starts the machine of a new run network and waits for its engine. */
export async function startMachine(command: Command, name: string, { labels, machine }: NetworkIntent, limits: Limits): Promise<Machine> {
  const folder = folderOf(name, limits.home);
  await privateFolder(folder);
  const bootMs = limits.bootMs ?? 90_000;
  for (let attempt = 1; ; attempt++) {
    const failed = await command.attempt(['run', '--detach', '--progress', 'none', '--name', name, '--network', name,
      ...Object.entries(labels).flatMap(([key, value]) => ['--label', `${key}=${value}`]),
      '--cpus', String(machine.cpus), '--memory', `${machine.memoryMiB}M`, '--cap-add', 'ALL',
      '--publish-socket', `${join(folder, 's')}:${socketInside}`, ...await publications(machine),
      '--entrypoint', '/bin/sh', engineImage, '-c', bootScript], { timeoutMs: bootMs });
    if (!failed) break;
    // Another program may take a free port first. Nothing of the failed machine may stay under this name.
    if (failed !== 'busy' || attempt === attempts) throw new RunError('ENGINE_OPERATION', 'The virtual machine could not be started.');
    await removeMachine(command, name, labels, limits);
    await privateFolder(folder);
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
