// A stand-in for Apple's `container`. A test copies this file behind a `#!node` line, with STATE_FILE replaced by the
// path of a JSON file that holds the networks, machines and images. Each call is appended to `calls`. The engine
// inside a machine is a Docker API that the test serves itself: `run` links the published socket to it. The machine of one
// container, whose name ends in `-<n>`, gets the engine at `<engine>-<n>`.
// Faults a test can set: `service: 'stopped'`, `busyPorts: <n>` fails that many runs, `deadEngine: true` never links the
// socket, `replies` answers a command with another value, `denies` makes commands fail, `late` adds machines after the next list, `tamper: true` saves another image than the one asked for, `failRun: true` makes a machine and then fails.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from 'node:fs';

export interface Machine { labels: Record<string, string>; state: string; ports: string[]; socket: string; network: string; argv: string[] }
export interface State {
  calls: { argv: string[]; env: object }[];
  networks: Record<string, { labels: Record<string, string>; created: string }>;
  machines: Record<string, Machine>;
  images: Record<string, { index: string; arm64?: string }>;
  engine: string; version: string; service: string; appRoot: string;
  busyPorts?: number; pullFails?: string; wide?: boolean; deadEngine?: boolean; tamper?: boolean; failRun?: boolean; garbage?: boolean;
  late?: Record<string, Machine>; replies?: Record<string, unknown>; denies?: string[];
}
const file = 'STATE_FILE';
// Machines start side by side, and each command reads and writes the whole file.
for (let tries = 0; ; tries++) {
  try { mkdirSync(file + '.lock'); break; } catch (error) {
    if (tries > 2_000) throw error;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  }
}
process.on('exit', () => rmdirSync(file + '.lock'));
// eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- the test that starts this program writes the file
const state = JSON.parse(readFileSync(file, 'utf8')) as State;
const save = () => writeFileSync(file, JSON.stringify(state));
const argv = process.argv.slice(2);
state.calls.push({ argv, env: { ...process.env } });
save();
const print = (value: unknown) => process.stdout.write(state.garbage ? '{' : JSON.stringify(value));
function fail(message: string): never { process.stderr.write('Error: ' + message + '\n'); process.exit(1); }
const values = (flag: string) => argv.flatMap((item, index) => (argv[index - 1] === flag ? [item] : []));
const labels = () => Object.fromEntries(values('--label').map((item): [string, string] => {
  const [key = '', value = ''] = item.split('=');
  return [key, value];
}));
const last = argv.at(-1) ?? '';

if (state.service !== 'running' && argv[0] !== 'system') fail('XPC connection error: Connection invalid');
const network = (name: string) => ({
  id: name, configuration: { name, labels: state.networks[name]?.labels, creationDate: state.networks[name]?.created }, status: {},
});
// The machine of container <n> has the address 192.168.65.<n + 2>.
const addressOf = (name: string) => '192.168.65.' + (2 + Number(/-(\d+)$/.exec(name)?.[1] ?? 0));
const machine = (name: string) => {
  const found = state.machines[name];
  assert.ok(found);
  return { id: name, status: { state: found.state, networks: [{ ipv4Address: addressOf(name) + '/24' }] }, configuration: {
    labels: found.labels, networks: [{ network: found.network }],
    publishedSockets: [{ hostPath: found.socket, containerPath: '/var/run/docker.sock' }],
    publishedPorts: found.ports.map((item) => {
      const [, hostAddress, hostPort, containerPort, proto] = /^(.+):(\d+):(\d+)\/(tcp|udp)$/.exec(item) ?? [];
      return { hostAddress: state.wide ? '0.0.0.0' : hostAddress, hostPort: Number(hostPort), containerPort: Number(containerPort), proto, count: 1 };
    }),
  } };
};
const verb = argv[0] === 'image' || argv[0] === 'network' || argv[0] === 'system' ? argv.slice(0, 2).join(' ') : argv[0];
if (state.denies?.includes(verb ?? '')) fail('internal error');
if (state.replies && Object.hasOwn(state.replies, verb ?? '')) {
  print(state.replies[verb ?? '']);
} else if (verb === 'system status') {
  print({ status: state.service, server: { version: state.version }, paths: { appRoot: state.appRoot, installRoot: '/usr/local/' } });
} else if (verb === 'network create') {
  if (last.length > 63) fail('invalid network name: ' + last);
  if (state.networks[last]) fail(`network ${last} already exists`);
  state.networks[last] = { labels: labels(), created: new Date(Object.keys(state.networks).length * 1000).toISOString() };
  save();
} else if (verb === 'network ls') {
  print(Object.keys(state.networks).map(network));
} else if (verb === 'network inspect') {
  if (!state.networks[last]) fail('network not found: ' + last);
  print([network(last)]);
} else if (verb === 'network delete') {
  if (Object.values(state.machines).some((item) => item.network === last)) fail('network is in use');
  Reflect.deleteProperty(state.networks, last);
  save();
} else if (verb === 'run') {
  const [name = ''] = values('--name');
  const [socket = ''] = (values('--publish-socket')[0] ?? '').split(':');
  if (name.length > 63) fail(`container ID ${name} is not a valid container ID`);
  if (state.machines[name]) fail(`container ${name} already exists`);
  state.machines[name] = { labels: labels(), state: 'running', ports: values('--publish'), socket, network: values('--network')[0] ?? '', argv };
  const busy = state.busyPorts ?? 0;
  // The real command leaves no machine behind when a port is taken.
  if (busy) { state.busyPorts = busy - 1; Reflect.deleteProperty(state.machines, name); }
  save();
  if (busy) fail('bind(descriptor:ptr:bytes:): Address already in use (errno: 48)');
  if (state.failRun) fail('the virtual machine could not be started');
  if (!state.deadEngine) symlinkSync(state.engine + (/-\d+$/.exec(name)?.[0] ?? ''), socket);
} else if (verb === 'ls') {
  print(Object.keys(state.machines).map(machine));
  if (state.late) { Object.assign(state.machines, state.late); delete state.late; save(); }
} else if (verb === 'inspect') {
  if (!state.machines[last]) fail('container not found: ' + last);
  print([machine(last)]);
} else if (verb === 'delete') {
  const found = state.machines[last];
  if (!found) fail('container not found: ' + last);
  if (existsSync(found.socket)) rmSync(found.socket);
  Reflect.deleteProperty(state.machines, last);
  save();
} else if (verb === 'image inspect') {
  const name = /[./].*\//.test(last) ? last : 'docker.io/library/' + last;
  const found = state.images[name];
  if (!found) fail('image not found: ' + last);
  const other = { digest: 'sha256:' + 'd'.repeat(64), platform: { os: 'linux', architecture: 'amd64' } };
  print([{ id: found.index, configuration: { name }, variants: [other,
    ...(found.arm64 ? [{ digest: found.arm64, platform: { os: 'linux', architecture: 'arm64', variant: 'v8' } }] : [])] }]);
} else if (verb === 'image pull') {
  if (state.pullFails) fail(state.pullFails);
  if (last.endsWith('0'.repeat(64))) fail('notFound: manifest unknown');
  state.images[last] = { index: last.split('@')[1] ?? '', arm64: 'sha256:' + 'e'.repeat(64) };
  save();
} else if (verb === 'image save') {
  const [output] = values('--output');
  assert.ok(output);
  // The archive names a new index, and the index names the one variant that was saved.
  const variant = state.tamper ? 'sha256:' + 'f'.repeat(64) : state.images[last]?.arm64;
  const index = JSON.stringify({ manifests: [{ digest: variant }] });
  const id = createHash('sha256').update(index).digest('hex');
  const entry = (name: string, text: string) => {
    const header = Buffer.alloc(512);
    header.write('./' + name, 0);
    header.write(text.length.toString(8).padStart(11, '0'), 124);
    return Buffer.concat([header, Buffer.from(text.padEnd(Math.ceil(text.length / 512) * 512, '\0'))]);
  };
  writeFileSync(output, Buffer.concat([entry('oci-layout', '{}'), entry('blobs/sha256/' + id, index),
    entry('index.json', JSON.stringify({ manifests: [{ digest: 'sha256:' + id }] })), Buffer.alloc(1024)]));
} else fail('unknown command ' + argv.join(' '));
