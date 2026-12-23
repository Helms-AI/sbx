import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import test from 'node:test';
import { join } from 'node:path';
import { engineImage, checkIntent, machineName, parseImage } from '../src/run/apple/intents.ts';
import { appleBackend } from '../src/run/apple/index.ts';
import { archiveId } from '../src/run/apple/images.ts';
import type { AppleApi, AppleIntent, NetworkIntent } from '../src/run/apple/contracts.ts';
import type { ResourceRequest } from '../src/run/docker-contracts.ts';
import type { EndpointRequest, Member, WorkloadRequest } from '../src/run/runtime-contracts.ts';
import { runtimeProviders } from '../src/run/providers.ts';
import { createMachine } from '../src/machines/template.ts';
import { enrollTrust, reviewTrust } from '../src/trust/index.ts';
import { engineFlags, resolveProviders } from '../src/wiring/index.ts';
import { objectName } from '../src/run/store.ts';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import { appleService, busybox } from './apple-engine.ts';
import { field, json, objectField, textField } from './json.mts';

const run = '11111111-1111-4111-8111-111111111111';
const named = () => {
  const token = randomUUID();
  return { name: objectName({ id: runIdOf(run) }, { token }), marks: { 'io.sandbox.run': run, 'io.sandbox.object': token } };
};
type RunId = Parameters<typeof objectName>[0]['id'];
const runIdOf = (value: string) => value as RunId;
const endpoint = (target: number, protocol: 'tcp' | 'udp' = 'tcp'): EndpointRequest => ({ target, protocol, host: '127.0.0.1', port: 'auto' });
const plan = async (engine: AppleApi, request: ResourceRequest): Promise<AppleIntent> => {
  const [intent] = await engine.plan([request]);
  assert.ok(intent);
  return intent;
};
const networkPlan = async (engine: AppleApi, request: ResourceRequest): Promise<NetworkIntent> => {
  const intent = await plan(engine, request);
  assert.ok(intent.kind === 'network');
  return intent;
};
const make = async (engine: AppleApi, request: ResourceRequest) => {
  const made = await engine.create(await plan(engine, request));
  return { ...made, labels: request.marks };
};
const networkRequest = (members?: Member[]): ResourceRequest => ({ kind: 'network', ...named(), ...(members && { members }) });
const lamp = (network: string, extra: Partial<WorkloadRequest> = {}): WorkloadRequest => ({
  kind: 'workload', ...named(), image: `docker.io/library/busybox:1.37#${busybox}`, argv: ['serve'], env: { LAMP: 'lit' },
  network: { id: network, aliases: ['lamp'] }, endpoints: [endpoint(8093)], ...extra,
});
const code = (value: string) => ({ code: value });
const required = <T,>(value: T | undefined): T => { assert.ok(value !== undefined); return value; };
/** One machine for each member. */
const apart = (members: Member[]): ResourceRequest => ({ kind: 'network', ...named(), isolation: 'vm-per-container', members });

void test('a run gets one machine on a network of its own, and nothing of it is left after removal', async (t) => {
  const f = await appleService(t);
  const engine = f.open();
  const network = await make(engine, networkRequest());
  const volume = await make(engine, { kind: 'volume', ...named(), network: { id: network.id } });
  const container = await make(engine, lamp(network.id, { mounts: [{ volume: volume.id, target: '/data' }] }));
  const [published] = await engine.start(container.id, container);
  const machine = (await f.read()).machines[network.id];
  assert.ok(machine && published);
  // Only this Mac's loopback is published, and the caller learns that port and not the one inside.
  assert.ok(machine.ports.length > 0 && machine.ports.every((item) => item.startsWith('127.0.0.1:')));
  assert.ok(machine.ports.some((item) => item.startsWith(`127.0.0.1:${published.port}:`)));
  assert.deepEqual([published.host, published.target, published.protocol], ['127.0.0.1', 8093, 'tcp']);
  // No folder of this Mac, no credentials and no virtualization reach the machine.
  assert.ok(!machine.argv.some((arg) => ['--volume', '-v', '--mount', '--ssh', '--virtualization', '--env', '--dns'].includes(arg)));
  assert.equal(machine.network, network.id);
  assert.deepEqual(machine.labels, network.labels);
  assert.ok((await f.read()).calls.every(({ env }) => !('HOME' in env) && !('PATH' in env)));
  const [folder] = await readdir(f.home);
  assert.ok(folder);
  assert.equal((await stat(join(f.home, folder))).mode & 0o777, 0o700);
  assert.deepEqual(await readdir(join(f.home, folder)), ['s'], 'the image archive is not kept');

  // sbx compares these with what `start` reported for as long as the run lives.
  assert.deepEqual((await engine.inspect('container', container.id))?.ports,
    [{ IP: '127.0.0.1', PrivatePort: 8093, Type: 'tcp', PublicPort: published.port }]);

  // Another command works from the recorded IDs alone.
  const later = f.open();
  assert.equal((await later.inspect('container', container.id))?.running, true);
  assert.equal((await later.state(container.id, container))?.running, true);
  assert.equal(await later.logs(container.id, container), 'shine\n');
  assert.equal((await later.usage(container.id, container))?.processes, 1);
  for (const [kind, item] of [['network', network], ['volume', volume], ['container', container]] as const) {
    assert.deepEqual((await later.find(kind, item.labels)).map(({ id }) => id), [item.id]);
  }
  await later.remove('container', container.id, container);
  await later.remove('volume', volume.id, volume);
  await later.remove('network', network.id, network);
  await later.remove('network', network.id, network);
  const { networks, machines } = await f.read();
  assert.deepEqual([networks, machines, await readdir(f.home)], [{}, {}, []]);
  assert.equal(await later.inspect('container', container.id), null);
  assert.equal(await later.logs(container.id, container), '');
});

void test('the machine is sized for every workload of the run, before the first one starts', async (t) => {
  const engine = (await appleService(t)).open();
  const size = async (members?: Member[]) => required((await networkPlan(engine, networkRequest(members))).machines[0]);
  const small = await size([{ endpoints: [endpoint(80)] }]);
  assert.deepEqual([small.memoryMiB, small.tcp, small.udp], [2048, 2, 0]);
  const large = await size([
    { endpoints: [endpoint(80), endpoint(53, 'udp')], engineOptions: { memory: '1536m', cpus: 1 } },
    { endpoints: [], engineOptions: { memory: '1g' } }, { endpoints: [] },
  ]);
  assert.ok(large.memoryMiB > 2048 && large.memoryMiB <= 512 + 1536 + 1024 + 512);
  assert.deepEqual([large.tcp, large.udp], [2, 2]);
  await assert.rejects(size([{ endpoints: Array.from({ length: 300 }, (_, index) => endpoint(index + 1)) }]), code('ENGINE_REQUEST'));
});

void test('workloads get reserved ports, reuse them after a removal, and are refused when none is left', async (t) => {
  const f = await appleService(t);
  const engine = f.open();
  const network = await make(engine, networkRequest([{ endpoints: [endpoint(8093)] }]));
  const [first, second] = [await make(engine, lamp(network.id)), await make(engine, lamp(network.id))];
  const ports = [...await engine.start(first.id, first), ...await engine.start(second.id, second)].map(({ port }) => port);
  assert.equal(new Set(ports).size, 2);
  const before = f.docker.items.size;
  await assert.rejects(make(engine, lamp(network.id)), { code: 'ENGINE_PUBLICATION', refused: true });
  assert.equal(f.docker.items.size, before);
  await engine.remove('container', first.id, first);
  const third = await make(engine, lamp(network.id));
  assert.equal((await engine.start(third.id, third))[0]?.port, ports[0]);
  // One image is saved and loaded once for each machine.
  assert.equal(f.docker.requests.filter((item) => item.includes('/images/load')).length, 1);
  f.docker.faults.port = 1;
  await assert.rejects(engine.start(third.id, third), code('ENGINE_PUBLICATION'));
});

void test('a port stays with its container when the connection to the machine is replaced', async (t) => {
  const f = await appleService(t);
  const engine = f.open();
  const network = await make(engine, networkRequest([{ endpoints: [endpoint(8093)] }]));
  const first = await make(engine, lamp(network.id));
  const [held] = await engine.start(first.id, first);
  f.docker.drop();
  assert.equal((await engine.inspect('container', first.id))?.running, true);
  const second = await make(engine, lamp(network.id));
  const [given] = await engine.start(second.id, second);
  assert.ok(held && given);
  assert.notEqual(given.port, held.port);
});

void test('each container gets a machine of its own, and knows the others by name', async (t) => {
  const f = await appleService(t);
  const engine = f.open();
  const network = await make(engine, apart([{ endpoints: [endpoint(8093)] }, { endpoints: [] }]));
  const [first, second] = [network.id + '-0', network.id + '-1'];
  const { machines } = await f.read();
  assert.deepEqual(Object.keys(machines).sort(), [first, second]);
  for (const machine of Object.values(machines)) assert.deepEqual([machine.network, machine.labels], [network.id, network.labels]);
  assert.deepEqual([machines[first]?.ports.length, machines[second]?.ports.length], [2, 0]);

  const volume = await make(engine, { kind: 'volume', ...named(), network: { id: network.id, machine: 0 } });
  // The first container knows the second before that one exists. Its own names stay its own.
  const one = await make(engine, lamp(network.id, { mounts: [{ volume: volume.id, target: '/data' }],
    network: { id: network.id, machine: 0, aliases: ['lamp', 'light'], peers: [{ machine: 1, aliases: ['moth', 'light'] }] } }));
  const two = await make(engine, lamp(network.id, { endpoints: [],
    network: { id: network.id, machine: 1, aliases: ['moth'], peers: [{ machine: 0, aliases: ['lamp'] }] } }));
  assert.deepEqual([one.id.split('/')[0], two.id.split('/')[0], volume.id.split('/')[0]], [first, second, first]);
  const hosts = f.guests.map(({ items }) => [...items.values()].filter(({ group }) => group === 'containers').map(({ body }) => body.HostConfig?.ExtraHosts));
  assert.deepEqual(hosts, [[['moth:192.168.65.3']], [['lamp:192.168.65.2']]]);
  assert.equal(f.docker.items.size, 0);
  assert.equal((await engine.start(one.id, one))[0]?.host, '127.0.0.1');
  assert.deepEqual(await engine.start(two.id, two), []);

  // Another command finds and removes everything from the recorded marks and IDs alone.
  const later = f.open();
  for (const [kind, item] of [['network', network], ['volume', volume], ['container', one], ['container', two]] as const) {
    assert.deepEqual((await later.find(kind, item.labels)).map(({ id }) => id), [item.id]);
  }
  assert.equal((await later.find('container', { 'io.sandbox.run': run })).length, 2);
  await f.update((state) => { required(state.machines[second]).state = 'stopped'; });
  assert.equal(await f.open().inspect('container', two.id), null);
  assert.equal((await f.open().inspect('container', one.id))?.running, true);
  await assert.rejects(make(f.open(), lamp(network.id, { network: { id: network.id, machine: 0, aliases: ['lamp'], peers: [{ machine: 1, aliases: ['moth'] }] } })),
    { code: 'OWNERSHIP_MISMATCH', refused: true });
  await later.remove('network', network.id, network);
  const left = await f.read();
  assert.deepEqual([left.networks, left.machines, await readdir(f.home)], [{}, {}, []]);
});

void test('a volume or a container stays in its own machine', async (t) => {
  const engine = (await appleService(t)).open();
  const id = machineName('x');
  const volume = `${id}-1/${named().name}`;
  await plan(engine, lamp(id, { network: { id, machine: 1, aliases: [] }, mounts: [{ volume, target: '/data' }] }));
  for (const request of [
    lamp(id, { network: { id, machine: 0, aliases: [] }, mounts: [{ volume, target: '/data' }] }),
    ...[-1, 1.5, 64, NaN].map((machine) => lamp(id, { network: { id, machine, aliases: [] } })),
    lamp(id + '-1'),
    lamp(id, { network: { id, machine: 0, aliases: [], peers: [{ machine: 0, aliases: ['moth'] }] } }),
    lamp(id, { network: { id, machine: 0, aliases: [], peers: [{ machine: 1, aliases: ['moth:1.1.1.1 x'] }] } }),
    { kind: 'volume', ...named(), network: { id, machine: 64 } } as const,
  ]) await assert.rejects(plan(engine, request), code('ENGINE_REQUEST'), JSON.stringify(request));
});

void test('machines for single containers are small, and together never take more than half of this Mac', async (t) => {
  const engine = (await appleService(t)).open();
  const sizes = async (members: Member[]) => (await networkPlan(engine, apart(members))).machines.map(({ memoryMiB, tcp }) => [memoryMiB, tcp]);
  assert.deepEqual(await sizes([{ endpoints: [endpoint(80)] }, { endpoints: [], engineOptions: { memory: '768m' } }]), [[1024, 2], [1280, 0]]);
  await assert.rejects(sizes([]), code('ENGINE_REQUEST'));
  await assert.rejects(sizes(Array.from({ length: 65 }, () => ({ endpoints: [], engineOptions: { memory: '1k' } }))), code('ENGINE_REQUEST'));
  await assert.rejects(sizes([{ endpoints: [] }, { endpoints: [], engineOptions: { memory: '8000g' } }]), { code: 'ENGINE_REQUEST', message: /half of this Mac/ });
});

void test('a machine that appears while a run network is removed goes too', async (t) => {
  const f = await appleService(t);
  const engine = f.open();
  const network = await make(engine, apart([{ endpoints: [] }, { endpoints: [] }]));
  await f.update((state) => {
    const name = network.id + '-1';
    state.late = { [name]: required(state.machines[name]) };
    Reflect.deleteProperty(state.machines, name);
  });
  await engine.remove('network', network.id, network);
  const { networks, machines } = await f.read();
  assert.deepEqual([networks, machines, await readdir(f.home)], [{}, {}, []]);
});

void test('a machine that cannot get its first ports starts on others, and a list that is no list is refused', async (t) => {
  const f = await appleService(t);
  await f.update({ busyPorts: 1 });
  const network = await make(f.open(), apart([{ endpoints: [endpoint(80), endpoint(53, 'udp')] }]));
  assert.equal((await f.read()).machines[network.id + '-0']?.ports.length, 4);
  await f.update({ replies: { ls: {} } });
  await assert.rejects(f.open().find('container', network.labels), code('ENGINE_RESPONSE'));
  await assert.rejects(f.open().remove('network', network.id, network), code('ENGINE_RESPONSE'));
  // An address that is not one leaves the others without a way to call it.
  await f.update((state) => { state.replies = { inspect: [{ status: { state: 'running', networks: [{ ipv4Address: 'x' }] },
    configuration: { labels: network.labels, publishedPorts: [] } }] }; });
  await assert.rejects(make(f.open(), lamp(network.id, { endpoints: [], network: { id: network.id, machine: 0, aliases: [], peers: [{ machine: 1, aliases: ['moth'] }] } })),
    code('OWNERSHIP_MISMATCH'));
});

void test('when one of several machines fails, the others are found and removed', async (t) => {
  const f = await appleService(t);
  await f.guests[1].close();
  const request = apart([{ endpoints: [] }, { endpoints: [] }]);
  await assert.rejects(make(f.open({ bootMs: 6_000 }), request), (error: unknown) => error instanceof Error && !('refused' in error && error.refused));
  const engine = f.open();
  const [left] = await engine.find('network', request.marks);
  assert.ok(left);
  // A machine that someone else marked stops the removal before anything is deleted.
  await f.update((state) => { required(state.machines[left.id + '-1']).labels = {}; });
  await assert.rejects(engine.remove('network', left.id, { ...left, labels: request.marks }), code('OWNERSHIP_MISMATCH'));
  assert.equal(Object.keys((await f.read()).machines).length, 2);
  await f.update((state) => { required(state.machines[left.id + '-1']).labels = request.marks; });
  await engine.remove('network', left.id, { ...left, labels: request.marks });
  const { networks, machines } = await f.read();
  assert.deepEqual([networks, machines], [{}, {}]);
});

void test('a taken port starts the machine again, and other failures do not', async (t) => {
  const f = await appleService(t);
  await f.update({ busyPorts: 2 });
  const network = await make(f.open(), networkRequest());
  assert.equal((await f.read()).calls.filter(({ argv }) => argv[0] === 'run').length, 3);
  await f.open().remove('network', network.id, network);
  await f.update({ busyPorts: 3 });
  await assert.rejects(make(f.open(), networkRequest()), code('ENGINE_OPERATION'));
});

void test('a machine that never got an engine is still found by its marks and removed', async (t) => {
  const f = await appleService(t);
  for (const fault of [{ deadEngine: true, failRun: false }, { deadEngine: false, failRun: true }]) {
    await f.update(fault);
    const request = networkRequest();
    await assert.rejects(make(f.open({ bootMs: fault.deadEngine ? 1_500 : 20_000 }), request),
      (error: unknown) => error instanceof Error && !('refused' in error && error.refused));
    const engine = f.open();
    const [left, ...others] = await engine.find('network', request.marks);
    assert.ok(left && !others.length);
    await engine.remove('network', left.id, { ...left, labels: request.marks });
    const { networks, machines } = await f.read();
    assert.deepEqual([networks, machines], [{}, {}]);
  }
});

void test('a machine that ended took its objects with it, and one whose engine is silent did not', async (t) => {
  const f = await appleService(t);
  const engine = f.open();
  const network = await make(engine, networkRequest());
  const container = await make(engine, lamp(network.id));
  await engine.start(container.id, container);
  // A connection can break while the machine runs. A read opens another one.
  f.docker.drop();
  assert.equal((await engine.inspect('container', container.id))?.running, true);
  await f.docker.close();
  await assert.rejects(engine.inspect('container', container.id), code('ENGINE_UNAVAILABLE'));
  await assert.rejects(engine.find('container', container.labels), code('ENGINE_UNAVAILABLE'));
  await f.update((state) => { for (const machine of Object.values(state.machines)) machine.state = 'stopped'; });
  assert.equal(await engine.inspect('container', container.id), null);
  assert.equal(await engine.state(container.id, container), null);
  assert.deepEqual(await engine.find('container', container.labels), []);
  await assert.rejects(engine.exec(container.id, container, ['true']), code('OWNERSHIP_MISMATCH'));
  await assert.rejects(engine.attach(container.id, container, { argv: ['true'], env: [], tty: false, signal: AbortSignal.timeout(1000) }, () => {}), code('OWNERSHIP_MISMATCH'));
  await engine.follow(container.id, container, { signal: AbortSignal.timeout(1000), live: false }, () => assert.fail('no output'));
  await engine.remove('container', container.id, container);
  await engine.remove('network', network.id, network);
  assert.deepEqual((await f.read()).machines, {});
});

void test('a network, a machine or a claim with other marks is never touched', async (t) => {
  const f = await appleService(t);
  const engine = f.open();
  const network = await make(engine, networkRequest());
  const container = await make(engine, lamp(network.id));
  const mismatch = code('OWNERSHIP_MISMATCH');
  for (const claim of [{ ...network, stamp: 'other' }, { ...network, labels: { ...network.labels, 'io.sandbox.object': 'x' } }, { ...network, id: 'x' }]) {
    await assert.rejects(f.open().remove('network', network.id, claim), mismatch);
  }
  await assert.rejects(engine.remove('container', container.id, { ...container, id: 'x' }), mismatch);
  await assert.rejects(engine.state(container.id, { ...container, id: 'x' }), mismatch);
  for (const id of ['x', 'x/y', container.id + '/z']) await assert.rejects(engine.inspect('container', id), mismatch);
  await assert.rejects(engine.inspect('network', 'default'), mismatch);
  await f.update((state) => { const machine = state.machines[network.id]; if (machine) machine.labels = {}; });
  await assert.rejects(f.open().inspect('container', container.id), mismatch);
  await assert.rejects(f.open().remove('network', network.id, network), mismatch);
  assert.ok((await f.read()).machines[network.id]);
});

void test('a machine that publishes beyond loopback is refused', async (t) => {
  const f = await appleService(t);
  await f.update({ wide: true });
  await assert.rejects(make(f.open(), networkRequest()), code('ENGINE_PUBLICATION'));
});

void test('an image is used only as the exact variant that was approved', async (t) => {
  const f = await appleService(t);
  const engine = f.open();
  const { id } = await engine.image('busybox:1.37');
  assert.deepEqual(parseImage(id), { name: 'docker.io/library/busybox:1.37', digest: busybox });
  await assert.rejects(engine.image('absent:1'), code('IMAGE_NOT_LOCAL'));
  await assert.rejects(engine.image('docker.io/library/intel:1'), code('IMAGE_NOT_LOCAL'));
  const network = await make(engine, networkRequest());
  await f.update({ tamper: true });
  // Nothing was created, so the journal may forget the intent.
  await assert.rejects(make(engine, lamp(network.id, { image: id })), { code: 'IMAGE_UNVERIFIED', refused: true });
  await f.update({ tamper: false });
  f.docker.faults.load = 500;
  await assert.rejects(make(engine, lamp(network.id, { image: id })), { code: 'IMAGE_LOAD', refused: true });
  const archive = join(f.base, 'x.tar');
  await writeFile(archive, 'not an archive'.padEnd(1024, '\0'));
  await assert.rejects(archiveId(archive, busybox), code('IMAGE_UNVERIFIED'));

  // The engine for the machine is never pulled by a run.
  await f.update((state) => { Reflect.deleteProperty(state.images, engineImage); });
  await assert.rejects(f.open().image('busybox:1.37'), (error: unknown) => error instanceof Error && error.message.includes(engineImage));
  await assert.rejects(make(f.open(), networkRequest()), { code: 'IMAGE_NOT_LOCAL', refused: true });
});

void test('a pull names one digest, and each failure has a reason', async (t) => {
  const f = await appleService(t);
  const engine = f.open();
  const name = 'docker.io/library/hello-world';
  const digest = 'sha256:' + '9'.repeat(64);
  const pull = (wanted: string) => engine.pull({ name, digest: wanted }, { signal: AbortSignal.timeout(20_000) }, () => {});
  await pull(digest);
  assert.equal((await engine.image(`${name}:latest@${digest}`)).id, (await engine.image(`${name}@${digest}`)).id);
  await assert.rejects(pull('sha256:' + '0'.repeat(64)), code('IMAGE_PULL_FAILED'));
  await f.update({ pullFails: 'connection refused' });
  await assert.rejects(pull(digest), code('IMAGE_PULL_FAILED'));
});

void test('the service is recognised by its own status, and named by the store it keeps', async (t) => {
  const f = await appleService(t);
  const engine = f.open();
  const identity = await engine.identify();
  assert.match(identity, /^apple:[a-f0-9]{64}$/);
  await f.update({ version: '1.9.3' });
  assert.equal(await engine.identify('fresh'), identity);
  await f.update({ appRoot: '/Users/other/container/' });
  assert.notEqual(await engine.identify('fresh'), identity);
  assert.equal(await engine.identify(), identity);
  for (const [change, expected] of [[{ version: '1.7.9' }, 'ENGINE_UNSUPPORTED'], [{ version: '0.9.0' }, 'ENGINE_UNSUPPORTED'],
    [{ version: 'x' }, 'ENGINE_RESPONSE'], [{ version: '2.0.0', service: 'stopped' }, 'ENGINE_UNAVAILABLE']] as const) {
    await f.update(change);
    await assert.rejects(f.open().identify(), code(expected));
  }
  await assert.rejects(f.open().inspect('network', machineName('x')), code('ENGINE_UNAVAILABLE'));
  await assert.rejects(f.open({ platform: 'linux/x64' }).identify(), code('ENGINE_UNSUPPORTED'));
  await f.update({ service: 'running', garbage: true });
  await assert.rejects(f.open().find('network', { a: 'b' }), code('ENGINE_RESPONSE'));
});

void test('an answer that is not what the command gives is never believed', async (t) => {
  const f = await appleService(t);
  const engine = f.open();
  const network = await make(engine, networkRequest([{ endpoints: [endpoint(8093)] }]));
  const container = await make(engine, lamp(network.id));
  const id = network.id;
  const image = (value: object) => ({ 'image inspect': [value] });
  const machine = (publishedPorts: unknown) => ({ inspect: [{ status: { state: 'running' }, configuration: { labels: network.labels, publishedPorts } }] });
  const port = { hostAddress: '127.0.0.1', hostPort: 1, containerPort: 1, proto: 'tcp' };
  type Opened = ReturnType<typeof f.open>;
  const cases: [Record<string, unknown>, (opened: Opened) => Promise<unknown>][] = [
    [{ 'network inspect': {} }, (opened) => opened.inspect('network', id)],
    [{ 'network inspect': [{}, {}] }, (opened) => opened.inspect('network', id)],
    [{ 'network inspect': [{ id }] }, (opened) => opened.inspect('network', id)],
    [{ 'network inspect': [{ id: 1, configuration: { creationDate: 'then' } }] }, (opened) => opened.inspect('network', id)],
    [{ 'network inspect': [{ id, configuration: { creationDate: '' } }] }, (opened) => opened.inspect('network', id)],
    [{ 'network ls': {} }, (opened) => opened.find('network', network.labels)],
    [image({}), (opened) => opened.image('busybox:1.37')],
    [image({ configuration: { name: 'x' } }), (opened) => opened.image('busybox:1.37')],
    [machine(undefined), (opened) => opened.inspect('container', container.id)],
    [machine([{ ...port, hostPort: '1' }]), (opened) => opened.inspect('container', container.id)],
    [machine([{ ...port, containerPort: null }]), (opened) => opened.inspect('container', container.id)],
    [machine([{ ...port, proto: 6 }]), (opened) => opened.inspect('container', container.id)],
    [{ 'system status': { status: 'running' } }, (opened) => opened.identify()],
    [{ 'system status': { status: 'running', server: { version: '1.8.0' }, paths: { appRoot: '' } } }, (opened) => opened.identify()],
    [{ 'system status': { status: 'running', server: { version: '1.8.0' }, paths: {} } }, (opened) => opened.identify()],
  ];
  for (const [replies, ask] of cases) {
    await f.update({ replies });
    await assert.rejects(ask(f.open()), code('ENGINE_RESPONSE'), JSON.stringify(replies));
  }
  // An empty answer is a missing object. Labels that are not text are not marks.
  await f.update({ replies: { 'network inspect': [] } });
  assert.equal(await f.open().inspect('network', id), null);
  await f.update({ replies: { 'network inspect': [{ id, configuration: { creationDate: 'then', labels: { a: 'b', c: 1 } } }] } });
  assert.deepEqual((await f.open().inspect('network', id))?.labels, { a: 'b' });
  await f.update({ replies: { 'network inspect': [{ id, configuration: { creationDate: 'then' } }] } });
  assert.deepEqual((await f.open().inspect('network', id))?.labels, {});
  await assert.rejects(engine.find('network', {}), code('ENGINE_RESPONSE'));
});

void test('a command that fails leaves the objects in the journal, and says what could not be done', async (t) => {
  const f = await appleService(t);
  const network = await make(f.open(), networkRequest());
  const refused = code('ENGINE_OPERATION');
  await f.update({ denies: ['network inspect'] });
  await assert.rejects(f.open().inspect('network', network.id), refused);
  await f.update({ denies: ['image save'] });
  await assert.rejects(make(f.open(), lamp(network.id)), { code: 'ENGINE_OPERATION', refused: true });
  await f.update({ denies: ['delete'] });
  await assert.rejects(f.open().remove('network', network.id, network), refused);
  await f.update({ denies: ['network delete'] });
  await assert.rejects(f.open().remove('network', network.id, network), refused);
  await f.update({ denies: ['network create'] });
  await assert.rejects(make(f.open(), networkRequest()), { code: 'ENGINE_OPERATION', refused: false });
  await f.update({ denies: [] });
  await f.open().remove('network', network.id, network);
  // Removing it again is not an error.
  await f.open().remove('network', network.id, network);
  assert.deepEqual((await f.read()).networks, {});
  // The name is taken: this call made nothing, so the journal may forget it.
  const engine = f.open();
  const intent = await plan(engine, networkRequest());
  await engine.create(intent);
  await assert.rejects(engine.create(intent), { code: 'ENGINE_OPERATION', refused: true });
});

void test('a workload waits for nothing once its machine or the network inside is gone', async (t) => {
  const f = await appleService(t);
  const engine = f.open();
  const network = await make(engine, networkRequest([{ endpoints: [endpoint(53, 'udp')] }]));
  const volume = await make(engine, { kind: 'volume', ...named(), network: { id: network.id } });
  assert.match(volume.id, new RegExp(`^${network.id}/`));
  const container = await make(engine, lamp(network.id, { endpoints: [endpoint(53, 'udp')], mounts: [{ volume: volume.id, target: '/data' }] }));
  assert.equal((await engine.start(container.id, container))[0]?.protocol, 'udp');
  await engine.remove('container', container.id, container);
  await engine.remove('volume', volume.id, volume);
  assert.equal(await engine.inspect('volume', volume.id), null);
  for (const [id, item] of f.docker.items) if (item.group === 'networks') f.docker.items.delete(id);
  await assert.rejects(make(engine, lamp(network.id)), { code: 'OWNERSHIP_MISMATCH', refused: true });
  await engine.remove('network', network.id, network);
  await assert.rejects(make(engine, lamp(network.id)), { code: 'OWNERSHIP_MISMATCH', refused: true });
  assert.equal(await engine.usage(container.id, container), null);
  assert.equal(await engine.logs(container.id, container), '');
});

void test('an archive must hold the approved variant and nothing else', async (t) => {
  const f = await appleService(t);
  const path = join(f.base, 'y.tar');
  const entry = (name: string, text: string, size = text.length.toString(8)) => {
    const header = Buffer.alloc(512);
    header.write(name, 0);
    header.write(size, 124);
    return Buffer.concat([header, Buffer.from(text.padEnd(Math.ceil(text.length / 512) * 512, '\0'))]);
  };
  const archive = async (...entries: Buffer[]) => { await writeFile(path, Buffer.concat([...entries, Buffer.alloc(1024)])); return archiveId(path, busybox); };
  const index = (...digests: unknown[]) => JSON.stringify({ manifests: digests.map((digest) => ({ digest })) });
  const other = 'sha256:' + 'e'.repeat(64);
  assert.equal(await archive(entry('blobs', '', ''), entry('index.json', index(busybox))), busybox);
  for (const entries of [
    [entry('index.json', '{')], [entry('index.json', '{}')], [entry('index.json', index(busybox, other))], [entry('index.json', index('sha256:x'))],
    [entry('index.json', index(1))], [entry('index.json', index(other))], [entry('index.json', index(busybox), 'zz')],
    [entry('index.json', index(other)), entry('blobs/sha256/' + 'e'.repeat(64), index(busybox, other))],
  ]) await assert.rejects(archive(...entries), code('IMAGE_UNVERIFIED'));
  await assert.rejects(archiveId(join(f.base, 'none.tar'), busybox), { code: 'ENOENT' });
});

void test('a start stops when the machine ends early, or what answers in it is not the engine', async (t) => {
  const f = await appleService(t);
  f.docker.faults.id = '';
  await assert.rejects(make(f.open(), networkRequest()), code('ENGINE_RESPONSE'));
  delete f.docker.faults.id;
  const request = networkRequest();
  await f.update({ replies: { inspect: [{ status: { state: 'stopped' }, configuration: { labels: request.marks, publishedPorts: [] } }] } });
  await assert.rejects(make(f.open(), request), code('ENGINE_OPERATION'));
  await f.update({ replies: { 'network inspect': [] } });
  await assert.rejects(make(f.open(), networkRequest()), code('ENGINE_RESPONSE'));
});

void test('a change is sent once, also when the engine or the service goes away', async (t) => {
  const f = await appleService(t);
  const engine = f.open();
  const network = await make(engine, networkRequest());
  const container = await make(engine, lamp(network.id, { env: {}, network: { id: network.id, aliases: [] }, endpoints: [] }));
  assert.deepEqual(await engine.start(container.id, container), []);
  const starts = () => f.docker.requests.filter((item) => item.endsWith('/start')).length;
  assert.equal(starts(), 1);
  await f.docker.close();
  await assert.rejects(engine.start(container.id, container), code('ENGINE_UNAVAILABLE'));
  assert.equal(starts(), 1);
  await assert.rejects(engine.follow(container.id, container, { signal: AbortSignal.timeout(2_000), live: false }, () => {}), code('ENGINE_UNAVAILABLE'));
  await f.update({ service: 'stopped' });
  const [name = '', digest = ''] = engineImage.split('@');
  await assert.rejects(f.open().pull({ name, digest }, { signal: AbortSignal.timeout(20_000) }, () => {}), code('ENGINE_UNAVAILABLE'));
});

void test('a pull that brings no variant for this Mac is not believed', async (t) => {
  const f = await appleService(t);
  const [name = '', digest = ''] = engineImage.split('@');
  await f.update({ replies: { 'image inspect': [{ configuration: { name: engineImage }, variants: [{ digest, platform: { os: 'linux', architecture: 'amd64' } }] }] } });
  await assert.rejects(f.open().pull({ name, digest }, { signal: AbortSignal.timeout(20_000) }, () => {}), code('IMAGE_UNVERIFIED'));
});

void test('a workload is refused once its run network is gone, and an unknown port is shown as it is', async (t) => {
  const f = await appleService(t);
  const engine = f.open();
  const network = await make(engine, networkRequest());
  const container = await make(engine, lamp(network.id));
  await engine.start(container.id, container);
  f.docker.faults.port = 1;
  assert.deepEqual((await engine.inspect('container', container.id))?.ports, [{ IP: '0.0.0.0', PrivatePort: 8093, Type: 'tcp', PublicPort: 1 }]);
  await f.update({ networks: {} });
  await assert.rejects(make(engine, lamp(network.id)), { code: 'OWNERSHIP_MISMATCH', refused: true });
});

void test('a request of another kind or without its own name is not planned', async (t) => {
  const engine = (await appleService(t)).open();
  const planned = async (request: unknown): Promise<void> => { await Reflect.apply(engine.plan, engine, [[request]]); };
  await assert.rejects(planned({ ...named(), kind: 'pod' }), code('ENGINE_REQUEST'));
  await assert.rejects(planned({ ...networkRequest(), name: 'default' }), code('ENGINE_REQUEST'));
  await assert.rejects(async () => { await Reflect.apply(engine.inspect, engine, ['container', 7]); }, code('OWNERSHIP_MISMATCH'));
});

void test('a program that prints without end or is not a program is stopped', async (t) => {
  const f = await appleService(t);
  const program = (file: string, text: string, mode: number) => writeFile(join(f.base, file), text, { mode });
  await program('loud', `#!${process.execPath}\nconst line = 'x'.repeat(1 << 20); for (let i = 0; i < 12; i++) process.stdout.write(line);\n`, 0o755);
  await program('broken', '#!/nonexistent/interpreter\n', 0o755);
  await program('plain', 'text', 0o644);
  const open = (file: string) => appleBackend({ container: join(f.base, file) }, undefined, { platform: 'darwin/arm64', callMs: 20_000 });
  await assert.rejects(open('loud').identify(), code('ENGINE_RESPONSE'));
  await assert.rejects(open('broken').identify(), code('ENGINE_UNAVAILABLE'));
  for (const file of ['plain', 'none']) await assert.rejects(open(file).identify(), code('ENGINE_CONTAINER'));
});

void test('a path that leaves no room for a socket is refused', async (t) => {
  const f = await appleService(t);
  const home = join(f.base, 'h'.repeat(90));
  await mkdir(home, { mode: 0o700 });
  await assert.rejects(make(f.open({ home }), networkRequest()), code('ENGINE_SOCKET'));
});

void test('the program is pinned, and must be named', async (t) => {
  const f = await appleService(t);
  await assert.rejects(f.open({}, { path: f.container, sha256: '0'.repeat(64) }).identify(), code('ENGINE_CONTAINER'));
  const { type, locations, executables, open } = runtimeProviders.get('apple');
  assert.deepEqual([type, locations, executables], ['apple', ['container'], ['container']]);
  const nameless = open({});
  assert.ok('identify' in nameless);
  await assert.rejects(nameless.inspect('network', machineName('x')), code('ENGINE_CONTAINER'));
});

void test('the folder for engine sockets must be private', async (t) => {
  const f = await appleService(t);
  await chmod(f.home, 0o755);
  await assert.rejects(make(f.open(), networkRequest()), code('ENGINE_SOCKET'));
});

void test('an intent that the plan did not make is refused before anything starts', async (t) => {
  const f = await appleService(t);
  const engine = f.open();
  const network = await networkPlan(engine, networkRequest());
  const id = machineName(network.name);
  const workload = await plan(engine, lamp(id));
  assert.ok(workload.kind === 'workload');
  assert.deepEqual([checkIntent(network), checkIntent(workload)], [network, workload]);
  const forged: unknown[] = [
    { ...network, engineImage: 'docker.io/library/other:1' }, { ...network, machines: [{ ...network.machines[0], cpus: 0 }] }, { ...network, machines: [] },
    { ...network, machines: [...network.machines, ...network.machines] }, { ...network, isolation: 'none' }, { ...network, mount: '/' },
    { ...network, labels: { 'a b': 'c' } }, { ...workload, machine: 'default' }, { ...workload, machine: machineName('other') },
    { ...workload, peers: [{ machine: id, aliases: ['moth'] }] }, { ...workload, peers: 'moth' },
    { ...workload, image: `x#sha256:${'0'.repeat(64)}` }, { ...workload, name: named().name }, { ...workload, extra: true }, {}, null,
  ];
  const create = async (intent: unknown): Promise<void> => { await Reflect.apply(engine.create, engine, [intent]); };
  for (const intent of forged) await assert.rejects(create(intent), code('ENGINE_REQUEST'), JSON.stringify(intent));
  for (const request of [lamp('host'), lamp(id, { endpoints: [{ ...endpoint(80), port: 80 }] }), lamp(id, { image: busybox }),
    lamp(id, { mount: { source: '/etc', target: '/host' } }), lamp(id, { engineOptions: { platform: 'linux/amd64' } }),
    lamp(id, { mounts: [{ volume: `${machineName('other')}/${named().name}`, target: '/x' }] }), { kind: 'volume', ...named() } as const]) {
    await assert.rejects(plan(engine, request));
  }
  assert.equal((await f.read()).calls.length, 0);
});

const launcher = fileURLToPath(new URL('../bin/sbx.ts', import.meta.url));
const busyboxReference = `docker.io/library/busybox@${busybox}`;
const web = (image = 'busybox:1.37') => ({ lamp: {
  run: 'container', workload: { image, endpoint: { port: 8093, scheme: 'http' } },
  argv: ['httpd', '-f', '-p', '8093', '-h', '/etc'], engineOptions: { apple: { memory: '64m', pidsLimit: 64 } },
} });
async function project(t: TestContext, container: string, instance: object, services: object = web()) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-apple-')));
  const [tree, store, grants, config] = [join(base, 'tree'), join(base, 'runs'), join(base, 'grants'), join(base, 'config')];
  await Promise.all([tree, store, grants, join(config, 'sbx')].map((path) => mkdir(path, { recursive: true, mode: 0o700 })));
  await writeFile(join(config, 'sbx', 'config.yaml'), JSON.stringify({ apiVersion: 'sbx.config/v1alpha1',
    providers: { vm: { type: 'apple', container } }, bindings: { runtime: 'vm' } }));
  const overlay = (settings: object) => writeFile(join(tree, 'sandbox.yaml'),
    JSON.stringify({ apiVersion: 'sandbox/v1alpha2', source: { kind: 'overlay' }, instance: settings, services }));
  await overlay(instance);
  // `tree` can be another one, such as a machine's.
  async function cliIn(root: string, ...args: string[]) {
    const first = args[0] ?? '';
    const child = spawn(process.execPath, [launcher, ...args.slice(0, 2), '--tree', root,
      ...(['trust', 'validate', 'image'].includes(first) ? [] : ['--run-store', store]),
      ...(['up', 'trust', 'image'].includes(first) ? ['--grant-store', grants] : []), ...args.slice(2)],
    { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, XDG_CONFIG_HOME: config } });
    let [out, err] = ['', ''];
    child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { err += chunk.toString(); });
    await once(child, 'close');
    return { code: child.exitCode, out, err };
  }
  const approve = async (root = tree) => {
    const review = await cliIn(root, 'trust', 'review');
    assert.equal(review.code, 0, review.err);
    // `trust enroll` asks a person at a terminal. The library takes the same review.
    const { records } = await resolveProviders({ tree: root, configHome: config });
    await enrollTrust({ tree: root }, { launcher, grantStore: grants, providers: records }, textField(json(review.out), 'reviewId'));
    return json(review.out);
  };
  // Hooks run in the order they were added, so one hook ends every run before it removes the journals.
  t.after(async () => {
    for (const file of (await readdir(store)).filter((name) => /^[0-9a-f-]{36}\.json$/.test(name))) {
      const record = json(await readFile(join(store, file), 'utf8'));
      if (field(record, 'status') !== 'stopped') await cliIn(textField(record, 'tree'), 'down', textField(record, 'id'));
    }
    await rm(base, { recursive: true, force: true });
  });
  const cli = (...args: string[]) => cliIn(tree, ...args);
  const up = async (root = tree) => {
    const started = await cliIn(root, 'up', '--detach');
    assert.equal(started.code, 0, started.err);
    return { id: textField(json(started.out), 'id'), ready: json(started.out) };
  };
  return { base, tree, store, cli, cliIn, approve, overlay, up };
}

void test('the review shows how the containers of the plan share machines', async (t) => {
  const f = await appleService(t);
  const p = await project(t, f.container, { ttlSeconds: 60 });
  const review = await p.approve();
  const runtime = objectField(objectField(review, 'providers'), 'runtime');
  assert.deepEqual(field(runtime, 'isolation'), { mode: 'shared-vm', engineImage });
  assert.ok(field(field(runtime, 'executables'), 'container'));
  await p.overlay({ ttlSeconds: 60, isolation: 'shared-vm' });
  const declared = await p.approve();
  assert.match(JSON.stringify(field(declared, 'capabilities')), /"isolation":"shared-vm"/);
  assert.notEqual(field(declared, 'reviewId'), field(review, 'reviewId'));
  assert.equal((await p.cli('validate')).code, 0);
  await p.overlay({ ttlSeconds: 60, isolation: 'vm-per-container' });
  const separate = objectField(objectField(await p.approve(), 'providers'), 'runtime');
  assert.deepEqual(field(separate, 'isolation'), { mode: 'vm-per-container', engineImage });
  assert.equal((await p.cli('validate')).code, 0);
});

void test('an engine without virtual machines never runs a plan that asks for one', async (t) => {
  const f = await appleService(t);
  for (const isolation of ['shared-vm', 'vm-per-container']) {
    const p = await project(t, f.container, { isolation });
    // The socket leads nowhere: the refusal comes before the engine is asked anything.
    const socket = join(p.base, 'none');
    const { records } = await resolveProviders({ tree: p.tree, configHome: join(p.base, 'config'), flags: engineFlags({ 'docker-socket': socket }) });
    const authority = { launcher, grantStore: join(p.base, 'grants'), providers: records };
    await enrollTrust({ tree: p.tree }, authority, (await reviewTrust({ tree: p.tree }, authority)).reviewId);
    const refused = await p.cli('up', '--detach', '--docker-socket', socket);
    assert.notEqual(refused.code, 0);
    assert.match(refused.err, /PROVIDER_CAPABILITY/);
  }
});

void test('without the engine image, a pull says so before it downloads anything else', async (t) => {
  const f = await appleService(t);
  await f.update({ images: {} });
  const engine = f.open();
  const [name = '', digest = ''] = engineImage.split('@');
  const pull = (target: { name: string; digest: string }) => engine.pull(target, { signal: new AbortController().signal }, () => {});
  await assert.rejects(pull({ name: 'docker.io/library/busybox', digest: busybox }), { code: 'IMAGE_NOT_LOCAL', message: new RegExp(`sbx image pull ${engineImage}`) });
  assert.equal((await f.read()).calls.filter(({ argv }) => argv[1] === 'pull').length, 0);
  await pull({ name, digest });
  await pull({ name: 'docker.io/library/busybox', digest: busybox });
  assert.equal((await f.read()).calls.filter(({ argv }) => argv[1] === 'pull').length, 2);
});

// The command itself opens the engine, which exists only on a Mac with Apple silicon.
const mac = { skip: `${process.platform}/${process.arch}` !== 'darwin/arm64' && 'needs a Mac with Apple silicon' };
void test('image pull takes the engine image and the images of the approved plan, and no other', mac, async (t) => {
  const f = await appleService(t);
  const p = await project(t, f.container, { ttlSeconds: 60 }, web(busyboxReference));
  await p.approve();
  await f.update({ images: {} });
  for (const reference of [engineImage, busyboxReference]) {
    const pulled = await p.cli('image', 'pull', reference);
    assert.equal(pulled.code, 0, pulled.err);
    const line = json(pulled.out.trim().split('\n').at(-1) ?? '');
    assert.deepEqual([field(line, 'type'), field(line, 'reference'), field(line, 'pulled')], ['result', reference, true]);
  }
  assert.match((await p.cli('image', 'pull', 'docker.io/library/other@' + busybox)).err, /TRUST_IMAGE/);
});

// The tests below start real virtual machines. See test/conformance.test.mts for what they need.
const real = { skip: process.env['SBX_TEST_APPLE'] !== '1' && 'set SBX_TEST_APPLE=1 to use Apple\'s container on this Mac', timeout: 240_000 };
const command = process.env['SBX_TEST_CONTAINER'] ?? '/usr/local/bin/container';
const output = async (program: string, ...args: string[]) => {
  const child = spawn(program, args, { stdio: ['ignore', 'pipe', 'ignore'] });
  let text = '';
  child.stdout.on('data', (chunk: Buffer) => { text += chunk.toString(); });
  await once(child, 'close');
  return text;
};
const realEngine = (t: TestContext) => {
  const engine = runtimeProviders.get('apple').open({ container: command });
  t.after(() => { if ('close' in engine) engine.close(); });
  assert.ok('find' in engine);
  return engine;
};
const nothingLeft = async (engine: ReturnType<typeof realEngine>, id: string) => {
  for (const kind of ['container', 'volume', 'network'] as const) assert.deepEqual(await engine.find(kind, { 'io.sandbox.run': id }), [], kind);
};

void test('two sandboxes run in machines that cannot reach each other, and down removes them after both supervisors were killed', real, async (t) => {
  const p = await project(t, command, { ttlSeconds: 600 });
  await p.approve();
  const engine = realEngine(t);
  const start = async () => {
    const { id, ready } = await p.up();
    const [host, port] = [field(ready, 'endpoints', 0, 'host'), Number(field(ready, 'endpoints', 0, 'port'))];
    assert.equal(host, '127.0.0.1');
    assert.equal((await fetch(`http://127.0.0.1:${port}/hostname`)).status, 200);
    assert.match((await p.cli('status', id)).out, /"isolation": ?"shared-vm"/);
    const [machine] = await engine.find('network', { 'io.sandbox.run': id });
    const address = String(field(json(await output(command, 'inspect', machine?.id ?? '')), 0, 'status', 'networks', 0, 'ipv4Address')).split('/')[0] ?? '';
    assert.match(address, /^192\.168\./);
    return { id, port, address };
  };
  const [first, second] = [await start(), await start()];
  const inside = (id: string, script: string) => p.cli('exec', id, '--workload', 'lamp', '--', 'sh', '-c', script);
  assert.equal((await inside(first.id, 'cat /sys/fs/cgroup/memory.max /sys/fs/cgroup/pids.max')).out, '67108864\n64\n');

  // The same probe reaches the first machine's own address, so silence from the second one means something.
  const probe = async (address: string) => {
    const { code: exit, out, err } = await inside(first.id, `for p in 64000 64001 2375; do nc -z -w 3 ${address} $p && echo open $p; done; echo done`);
    assert.equal(exit, 0, err);
    return out.trim().split('\n');
  };
  assert.deepEqual(await probe(first.address), ['open 64000', 'done']);
  assert.deepEqual(await probe(second.address), ['done']);

  const pids = (await output('pgrep', '-f', `up .*${p.store}`)).split('\n').filter(Boolean).map(Number);
  assert.ok(pids.length >= 2, 'both supervisors run');
  for (const pid of pids) process.kill(pid, 'SIGKILL');
  assert.equal((await engine.find('network', { 'io.sandbox.run': first.id })).length, 1);
  for (const { id } of [first, second]) {
    const down = await p.cli('down', id);
    assert.equal(down.code, 0, down.err);
    await nothingLeft(engine, id);
  }
});

void test('the containers of one sandbox share a machine, its network and a volume', real, async (t) => {
  const p = await project(t, command, { ttlSeconds: 600, isolation: 'shared-vm' }, {
    lamp: { run: 'container', workload: { image: 'busybox:1.37', endpoint: { port: 8093, scheme: 'http' }, storage: [{ source: 'paper', target: '/www' }],
      probe: { kind: 'argv', argv: ['test', '-f', '/www/index.html'] } },
    argv: ['sh', '-c', 'echo lit > /www/index.html; exec httpd -f -p 8093 -h /www'], engineOptions: { apple: { memory: '64m' } } },
    moth: { run: 'container', workload: { image: 'busybox:1.37', needs: ['lamp'], storage: [{ source: 'paper', target: '/seen', readOnly: true }] },
      argv: ['sleep', '600'] },
  });
  await p.approve();
  const engine = realEngine(t);
  const { id } = await p.up();
  assert.equal((await engine.find('network', { 'io.sandbox.run': id })).length, 1);
  const seen = await p.cli('exec', id, '--workload', 'moth', '--', 'sh', '-c', 'cat /seen/index.html; wget -qO- http://lamp:8093/');
  assert.deepEqual([seen.code, seen.out], [0, 'lit\nlit\n'], seen.err);
  const down = await p.cli('down', id);
  assert.equal(down.code, 0, down.err);
  await nothingLeft(engine, id);
});

void test('containers in machines of their own call each other by name, and another sandbox reaches none of them', real, async (t) => {
  const serve = (id: string, port: number, extra: object = {}) => ({ run: 'container',
    workload: { image: 'busybox:1.37', endpoint: { port, scheme: 'http' }, storage: [{ source: id + '-data', target: '/www' }], ...extra },
    argv: ['sh', '-c', `echo ${id} > /www/index.html; httpd -p 5432 -h /www; exec httpd -f -p ${port} -h /www`], engineOptions: { apple: { memory: '64m' } } });
  const p = await project(t, command, { ttlSeconds: 600, isolation: 'vm-per-container' }, { lamp: serve('lamp', 8093), moth: serve('moth', 8094, { needs: ['lamp'] }) });
  await p.approve();
  const engine = realEngine(t);
  const start = async () => {
    const { id, ready } = await p.up();
    const [network, ...others] = await engine.find('network', { 'io.sandbox.run': id });
    assert.ok(network && !others.length);
    const listed = json(await output(command, 'ls', '--format', 'json'));
    assert.ok(Array.isArray(listed));
    const addresses = listed.filter((item) => String(field(item, 'id')).startsWith(network.id + '-'))
      .map((item) => String(field(item, 'status', 'networks', 0, 'ipv4Address')).split('/')[0] ?? '');
    assert.equal(addresses.length, 2);
    assert.match((await p.cli('status', id)).out, /"isolation": ?"vm-per-container"/);
    return { id, ready, addresses };
  };
  const [first, second] = [await start(), await start()];
  for (const [index, name] of ['lamp', 'moth'].entries()) {
    const text = await (await fetch(`http://127.0.0.1:${Number(field(first.ready, 'endpoints', index, 'port'))}/`)).text();
    assert.equal(text, String(field(first.ready, 'endpoints', index, 'workload') ?? name) + '\n');
  }
  const inside = async (workload: string, script: string) => {
    const ran = await p.cli('exec', first.id, '--workload', workload, '--', 'sh', '-c', script);
    assert.equal(ran.code, 0, ran.err);
    return ran.out;
  };
  // The first container calls the one that started after it, also on a port that no endpoint declares.
  assert.equal(await inside('lamp', 'wget -T 5 -qO- http://moth:8094/; wget -T 5 -qO- http://moth:5432/; wget -T 5 -qO- http://lamp:8093/'), 'moth\nmoth\nlamp\n');
  assert.equal(await inside('moth', 'wget -T 5 -qO- http://lamp:5432/; cat /sys/fs/cgroup/memory.max'), 'lamp\n67108864\n');
  const probe = (address: string) => inside('lamp', `for p in 5432 8093 8094 64000 2375; do nc -z -w 3 ${address} $p && echo open $p; done; echo done`);
  // The same probe reaches the neighbour in this sandbox, so silence from the other sandbox means something.
  assert.match((await Promise.all(first.addresses.map(probe))).join(''), /open 5432/);
  for (const address of second.addresses) assert.equal(await probe(address), 'done\n');
  // A program on this Mac reaches published ports and nothing else. `nc` belongs to macOS, which lets it use the local network.
  const fromMac = async (address: string, port: number) => {
    const child = spawn('/usr/bin/nc', ['-z', '-G', '3', address, String(port)], { stdio: 'ignore' });
    await once(child, 'close');
    return child.exitCode === 0;
  };
  for (const address of first.addresses) assert.deepEqual([await fromMac(address, 64000), await fromMac(address, 5432)], [true, false]);
  for (const { id } of [first, second]) {
    const down = await p.cli('down', id);
    assert.equal(down.code, 0, down.err);
    await nothingLeft(engine, id);
  }
});

const realBusybox = 'docker.io/library/busybox@sha256:5b0da975d434fb4475a57a353c505122dffbe8b066b7414a3a4391e20bc41028';
void test('a blank machine runs from its template, and a command runs in it', real, async (t) => {
  const p = await project(t, command, { ttlSeconds: 600 });
  const { tree } = await createMachine({ store: join(p.base, 'machines'), name: 'blank', image: realBusybox });
  await p.approve(tree);
  for (const reference of [engineImage, realBusybox]) {
    const pulled = await p.cliIn(tree, 'image', 'pull', reference);
    assert.equal(pulled.code, 0, pulled.err);
  }
  const { id } = await p.up(tree);
  const ran = await p.cliIn(tree, 'exec', id, '--workload', 'machine', '--', 'sh', '-c', 'uname -sm; cat /sys/fs/cgroup/memory.max');
  assert.deepEqual([ran.code, ran.out], [0, 'Linux aarch64\n2147483648\n'], ran.err);
  const down = await p.cliIn(tree, 'down', id);
  assert.equal(down.code, 0, down.err);
  await nothingLeft(realEngine(t), id);
});
