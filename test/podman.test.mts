import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { commands, dispatch } from '../src/commands/index.ts';
import { createRegistry } from '../src/providers/registry.ts';
import { dockerEngineOptions } from '../src/run/docker-intents.ts';
import { doctor } from '../src/run/doctor.ts';
import { podmanBackend, podmanEngineOptions, podmanFloor } from '../src/run/podman.ts';
import { builtinVersion, engineOptionErrors, reopenProvider, runtimeProviders } from '../src/run/providers.ts';
import { downRun, superviseRun } from '../src/run/supervisor.ts';
import { checkTrust, enrollTrust, reviewTrust } from '../src/trust/index.ts';
import { engineFlags, resolveProviders } from '../src/wiring/index.ts';
import { testProviders } from '../src/wiring/report.ts';

import type { TestContext } from 'node:test';
import type { Runtime, RuntimeFactory } from '../src/plugins/runtime-port.ts';
import type { ResourceKind, WorkloadRequest, DockerApi, WorkloadIntent, ResourceRequest } from '../src/run/docker-contracts.ts';
import { createBody, filters, grantData, reviewData, testedData, listedData, journalData, workload as workloadData,
  startedData, isEngine, supervised, issues, downData, type Body, type Fixture } from './podman-contracts.ts';

interface Port { PrivatePort: number; Type: string; IP: string; PublicPort: number }
interface Item { group: string; id: string; labels: object; state: string; body: Body; ports?: Port[] }
interface Made { kind: ResourceKind; id: string; stamp?: string; labels: Record<string, string> }
interface Supervisor {
  run: { create(kind: string, name: string, options?: object): Promise<string>; startContainer(id: string): Promise<object[]> };
}

function acceptsWire(value: unknown): value is { create(input: unknown): Promise<unknown> } {
  return !!value && typeof value === 'object' && 'create' in value && typeof value.create === 'function';
}

function adapter(candidate: unknown): DockerApi {
  assert.ok(isEngine(candidate));
  return candidate;
}

const launcher = fileURLToPath(new URL('../bin/sbx.ts', import.meta.url));
const podman = runtimeProviders.get('podman');
const linux = { platform: 'linux' };
const onLinux = process.platform === 'linux';
const hex = (text: string) => createHash('sha256').update(text).digest('hex');
const head = 'apiVersion: sbx.config/v1alpha1\n';
const compose = 'services:\n  lamp:\n    image: busybox:1.37\n';

const name = 'workbench-run-11111111-1111-4111-8111-111111111111-44444444-4444-4444-8444-444444444444';
const marks = { 'io.sandbox.store': 's', 'io.sandbox.run': 'r', 'io.sandbox.generation': 'g', 'io.sandbox.object': 'o' };
const loopback = (target: number, port: number | 'auto' = 'auto') => ({ target, protocol: 'tcp', host: '127.0.0.1', port } as const);
const request = (extra: object = {}): WorkloadRequest => ({
  kind: 'workload', name, marks, image: 'sha256:' + 'a'.repeat(64), argv: ['serve'], env: { LAMP: 'lit' },
  network: { id: 'b'.repeat(64), aliases: ['lamp'] }, mounts: [{ volume: name, target: '/data' }],
  endpoints: [loopback(8080)], ...extra,
});

async function scratch(t: TestContext, prefix = 'sbx-podman-') {
  const base = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(() => rm(base, { recursive: true, force: true }));
  return base;
}

// A Podman service as the adapter sees it. `service` holds what a test changes: who answers, and
// which address a started container reports for its publications.
async function podmanDaemon(t: TestContext) {
  const socket = join(await scratch(t), 's');
  const overrides: { ports?: object | string | null; components?: object; brokenInfo?: boolean } = {};
  const service = {
    engine: 'Podman Engine', version: '6.2.1', libpod: true, rootless: true, remote: false, os: 'linux', hostname: 'bench',
    root: '/home/op/.local/share/containers/storage', libpodVersion: undefined, bind: '127.0.0.1', settled: undefined,
  };
  const objects = new Map<string, Item>();
  const requests: string[] = [];
  let created = 0;
  let port = 30_000;
  const server = createServer(async (incoming, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) { assert.ok(Buffer.isBuffer(chunk)); chunks.push(chunk); }
    const raw: unknown = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    assert.ok(incoming.url);
    const url = new URL(incoming.url, 'http://daemon.invalid');
    requests.push(`${incoming.method} ${url.pathname}`);
    const reply = (status: number, value?: object) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(value === undefined ? undefined : JSON.stringify(value));
    };
    const { engine, version, root } = service;
    if (url.pathname === '/v5.0.0/libpod/info') {
      if (overrides.brokenInfo) return response.end('{');
      return service.libpod ? reply(200, {
        host: { hostname: service.hostname, os: service.os, serviceIsRemote: service.remote, security: { rootless: service.rootless } },
        store: { graphRoot: root, runRoot: '/run/user/1000/containers', volumePath: root + '/volumes' },
        version: { Version: service.libpodVersion ?? version },
      }) : reply(404, { message: 'page not found' });
    }
    if (!url.pathname.startsWith('/v1.44/')) return reply(404, { message: 'page not found' });
    const path = url.pathname.slice('/v1.44'.length);
    if (path === '/version') {
      return reply(200, { Version: version, ApiVersion: '1.44', Os: service.os, Components: overrides.components ?? [{ Name: engine, Version: version }] });
    }
    // Podman answers `/info` with a new ID each time. The adapter must not name the engine by it.
    if (path === '/info') return reply(200, { ID: randomUUID(), OSType: 'linux', ServerVersion: version, OperatingSystem: 'fedora' });
    const [, group, item, action] = path.split('/').map(decodeURIComponent);
    assert.ok(group && item);
    if (group === 'images') return reply(200, { Id: 'sha256:' + hex(item), Os: 'linux', Config: {} });
    if (incoming.method === 'POST' && item === 'create') {
      const body = createBody(raw);
      const id = group === 'volumes' ? body.Name : hex('object-' + ++created);
      assert.ok(id);
      objects.set(id, { group, id, labels: body.Labels, state: 'created', body });
      return reply(201, group === 'volumes'
        ? { Name: id, Driver: 'local', CreatedAt: '2026-01-01T00:00:00Z', Labels: body.Labels } : { Id: id });
    }
    if (group === 'containers' && item === 'json') {
      const [id] = filters(JSON.parse(url.searchParams.get('filters') ?? 'null')).id;
      assert.ok(id);
      const found = objects.get(id);
      return reply(200, found?.group === 'containers'
        ? [{ Id: id, Labels: found.labels, State: found.state, Ports: found.ports ?? [] }] : []);
    }
    const found = objects.get(item);
    if (found?.group !== group) return reply(404, { message: 'absent' });
    if (action === 'start') {
      if (found.state === 'running') return reply(304);
      found.state = 'running';
      found.ports = Object.keys(found.body.HostConfig?.PortBindings ?? {}).map((key) => {
        const [target, protocol] = key.split('/');
        assert.ok(protocol);
        return { PrivatePort: Number(target), Type: protocol, IP: service.bind, PublicPort: port++ };
      });
      return reply(204);
    }
    if (action === 'stop') {
      found.state = 'exited';
      return reply(204);
    }
    if (action === 'json') {
      return reply(200, {
        Id: item, Config: { Labels: found.labels }, State: { Running: found.state === 'running', ExitCode: 0 },
        HostConfig: { PortBindings: found.body.HostConfig?.PortBindings ?? {} },
        NetworkSettings: { Ports: 'ports' in overrides ? overrides.ports : Object.fromEntries((found.ports ?? []).map(({ PrivatePort, Type, IP, PublicPort }) =>
          [`${PrivatePort}/${Type}`, [{ HostIp: service.settled ?? IP, HostPort: String(PublicPort) }]])) },
      });
    }
    if (incoming.method === 'DELETE') {
      objects.delete(item);
      return reply(204);
    }
    if (group === 'networks') return reply(200, { Id: item, Labels: found.labels });
    return reply(200, { Name: item, Labels: found.labels, CreatedAt: '2026-01-01T00:00:00Z' });
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { socket, service, objects, requests, overrides };
}

// Each call is a new command: its own connection, and no remembered identity.
async function identityOf(socket: string, options = linux) {
  const engine = podmanBackend(socket, options);
  try {
    return await engine.identify();
  } finally {
    engine.close();
  }
}

// The real provider type, opened as on Linux, so these tests run on every platform.
function linuxRegistry() {
  const registry = createRegistry<RuntimeFactory>('runtime', ['open']);
  registry.register({
    ...podman, open: (options = {}): Runtime => {
      assert.ok('socket' in options && typeof options['socket'] === 'string');
      const backend = podmanBackend(options['socket'], linux);
      return {
        ...backend, capabilities: () => [...podman.capabilities],
        async state(id, expected) {
          const state = await backend.state(id, expected);
          if (!state) return null;
          const { health, ...status } = state;
          return health === undefined ? status : { ...status, health };
        },
      };
    },
  });
  registry.register(runtimeProviders.get('docker'));
  registry.register(runtimeProviders.get('native'));
  return registry;
}

void test('Podman is recognised by its version and its own info endpoint, and named by its host and storage', async (t) => {
  const d = await podmanDaemon(t);
  const engine = podmanBackend(d.socket, linux);
  t.after(() => engine.close());
  assert.equal(engine.type, 'podman');
  const identity = await engine.identify();
  assert.match(identity, /^podman:rootless:[a-f0-9]{64}$/);
  // Two requests, once. `/info` and its random ID are never asked for.
  assert.equal(await engine.identify(), identity);
  assert.deepEqual(d.requests, ['GET /v1.44/version', 'GET /v5.0.0/libpod/info']);
  assert.equal(await identityOf(d.socket), identity);

  // A newer Podman on the same storage is the same engine.
  d.service.version = '7.0.3';
  assert.equal(await identityOf(d.socket), identity);
  assert.equal(await engine.identify('fresh'), identity);
  // Another host, another storage root or the other mode is another engine.
  const seen = new Set([identity]);
  for (const change of [{ hostname: 'lathe' }, { root: '/var/lib/containers/storage' }, { rootless: false }]) {
    const before = { ...d.service };
    Object.assign(d.service, change);
    const other = await identityOf(d.socket);
    assert.match(other, change.rootless === false ? /^podman:rootful:[a-f0-9]{64}$/ : /^podman:rootless:[a-f0-9]{64}$/);
    assert.equal(await engine.identify('fresh'), other);
    assert.equal(await engine.identify(), identity);
    seen.add(other);
    Object.assign(d.service, before);
  }
  assert.equal(seen.size, 4);
});

void test('another engine, an older Podman, a remote service and another platform are refused', async (t) => {
  const d = await podmanDaemon(t);
  d.overrides.components = {};
  await assert.rejects(identityOf(d.socket), { code: 'ENGINE_UNSUPPORTED' });
  delete d.overrides.components;
  d.overrides.brokenInfo = true;
  await assert.rejects(identityOf(d.socket), { code: 'ENGINE_RESPONSE' });
  delete d.overrides.brokenInfo;
  const original = { ...d.service };
  const [major, minor] = podmanFloor;
  assert.deepEqual([major, minor], [6, 2]);
  const refused = [
    { engine: 'Engine', version: '29.1.0', libpod: false }, // Docker Engine
    { engine: 'Engine', version: '29.1.0' },
    { libpod: false }, // claims the name, and is not Podman
    { version: `${major}.${minor - 1}.9` }, { version: `${major - 1}.7.0` }, { version: '4.9.4' }, { version: '6.2' },
    { version: ['6.2.1'] }, { version: 'v6.2.1' }, { version: undefined },
    { libpodVersion: '6.3.0' }, { remote: true }, { remote: undefined }, { os: 'windows' }, { rootless: 'yes' },
    { hostname: '' }, { root: undefined },
  ];
  for (const change of refused) {
    Object.assign(d.service, original, change);
    await assert.rejects(identityOf(d.socket), { code: 'ENGINE_UNSUPPORTED' }, JSON.stringify(change));
  }
  Object.assign(d.service, original, { version: `${major}.${minor}.0` });
  assert.match(await identityOf(d.socket), /^podman:rootless:/);

  // Off Linux a published port would land on another machine's loopback. Nothing is asked.
  d.requests.length = 0;
  for (const platform of ['darwin', 'win32', 'freebsd']) {
    await assert.rejects(identityOf(d.socket, { platform }), { code: 'ENGINE_UNSUPPORTED' }, platform);
  }
  assert.deepEqual(d.requests, []);
  if (!onLinux) {
    const real = adapter(podman.open({ socket: d.socket }));
    await assert.rejects(real.identify(), { code: 'ENGINE_UNSUPPORTED' });
    real.close();
  }

  // There is no default socket, and only an absolute path names one.
  for (const socket of [undefined, 'podman.sock', 'unix:///run/podman/podman.sock', '/run/\0']) {
    assert.throws(() => podman.open(socket === undefined ? {} : { socket }), { code: 'ENGINE_SOCKET' }, String(socket));
  }
  await assert.rejects(identityOf(join(tmpdir(), 'sbx-no-such-socket')), { code: 'ENGINE_UNAVAILABLE' });
});

void test('Podman plans the Docker request, with only its own differences', async (t) => {
  const engine = podmanBackend(join(tmpdir(), 'sbx-no-such-socket'), linux);
  t.after(() => engine.close());
  const docker = adapter(runtimeProviders.get('docker').open({ socket: join(tmpdir(), 'sbx-no-such-socket') }));
  t.after(() => docker.close());
  const health = { argv: ['true'], interval: 1e9, timeout: 2e9, startPeriod: 3e9, startInterval: 4e8, retries: 5 };
  const asked: ResourceRequest[] = [
    { kind: 'network', name, marks }, { kind: 'volume', name, marks },
    request({ health, mounts: [
      { volume: name, target: '/data' }, { volume: name, target: '/plates', readOnly: true, noCopy: true },
      { volume: name, target: '/spool', noCopy: true },
    ], engineOptions: { memory: '64m', user: 'nobody', stopSignal: 'SIGINT' } }),
  ];
  const [network, volume, workload] = await engine.plan(asked);
  const [dockerNetwork, dockerVolume, dockerWorkload] = await docker.plan(asked);

  assert.ok(network?.kind === 'network' && volume?.kind === 'volume' && workload?.kind === 'workload');
  assert.ok(dockerNetwork?.kind === 'network' && dockerVolume?.kind === 'volume' && dockerWorkload?.kind === 'workload');
  assert.ok('Mounts' in dockerWorkload.body.HostConfig);
  // A Podman network takes none of Docker's bridge options.
  assert.deepEqual(network, { ...dockerNetwork, engine: 'podman', body: { ...dockerNetwork.body, Options: {} } });
  assert.deepEqual(volume, { ...dockerVolume, engine: 'podman' });
  // Volumes are named binds, where Podman honours `nocopy`. A start interval is left out.
  const { Mounts: _mounts, ...dockerHost } = dockerWorkload.body.HostConfig;
  const { StartInterval: _interval, ...check } = dockerWorkload.body.Healthcheck;
  assert.deepEqual(workload, {
    ...dockerWorkload, engine: 'podman',
    body: {
      ...dockerWorkload.body, Healthcheck: check,
      HostConfig: { ...dockerHost, Binds: [`${name}:/data:rw`, `${name}:/plates:ro,nocopy`, `${name}:/spool:rw,nocopy`] },
    },
  });
  assert.deepEqual(workload.body.Healthcheck, { Test: ['CMD', 'true'], Interval: 1e9, Timeout: 2e9, StartPeriod: 3e9, Retries: 5 });
  assert.deepEqual(workload.body.HostConfig.PortBindings, { '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: '' }] });
  assert.deepEqual([workload.body.User, workload.body.StopSignal, workload.body.HostConfig.Memory], ['nobody', 'SIGINT', 64 * 1024 ** 2]);

  // The same refusals as Docker, and one more: a target that would split the bind.
  for (const change of [
    { network: { id: 'host', aliases: [] } }, { network: { id: 'podman', aliases: [] } }, { network: undefined },
    { mounts: [{ volume: '/etc', target: '/host' }] }, { mounts: [{ volume: name, target: '/data', bind: '/etc' }] },
    { mounts: [{ volume: name, target: '/data:/etc' }] }, { mounts: [{ volume: name, target: '/data:ro,z' }] },
    { endpoints: [{ ...loopback(80), host: '0.0.0.0' }] }, { endpoints: [{ ...loopback(80), host: '::' }] },
    { endpoints: [{ target: 80, protocol: 'tcp', port: 'auto' }] }, { endpoints: [{ ...loopback(80), hostIp: '0.0.0.0' }] },
    { image: 'busybox:latest' }, { privileged: true }, { marks: undefined }, { name: 'lamp' },
  ]) {
    await assert.rejects(engine.plan([request(change)]), { code: 'ENGINE_REQUEST' }, JSON.stringify(change));
  }
});

void test('engineOptions.podman is Docker\'s allow-list without platform, and holds nothing unsafe', async (t) => {
  const engine = podmanBackend(join(tmpdir(), 'sbx-no-such-socket'), linux);
  t.after(() => engine.close());
  assert.equal(podman.engineOptions, podmanEngineOptions);
  const { platform, ...shared } = dockerEngineOptions.properties;
  assert.ok(platform);
  assert.deepEqual(podmanEngineOptions.properties, shared);
  assert.equal(podmanEngineOptions.additionalProperties, false);
  const tuning = {
    memory: '512m', shmSize: '64m', cpus: 1.5, pidsLimit: 256, ulimits: { nofile: { soft: 1024, hard: 4096 } },
    tmpfs: { '/tmp': { size: '16m' }, '/run/lock': {} }, stopSignal: 'SIGINT', user: '1000:1000',
  };
  assert.equal(engineOptionErrors(podman, tuning), null);
  assert.equal(engineOptionErrors(podman, {}), null);
  const [intent] = await engine.plan([request({ engineOptions: tuning })]);
  assert.ok(intent?.kind === 'workload');
  const { body } = intent;
  assert.deepEqual(body.HostConfig.Tmpfs, { '/tmp': 'size=16777216', '/run/lock': '' });
  assert.deepEqual([body.HostConfig.NanoCpus, body.HostConfig.PidsLimit, body.HostConfig.ShmSize], [1.5e9, 256, 64 * 1024 ** 2]);

  const unsafe = [
    // Podman would run the local image whatever the platform says, so the option is not offered.
    { platform: 'linux/arm64' }, { platform: 'linux/amd64' },
    { privileged: true }, { Privileged: true }, { network: 'host' }, { networkMode: 'host' },
    { network: 'slirp4netns:allow_host_loopback=true' },
    { network: 'pasta' }, { pid: 'host' }, { ipc: 'host' }, { uts: 'host' }, { userns: 'host' }, { userns: 'keep-id' },
    { cgroupns: 'host' }, { pod: 'other' }, { capAdd: ['SYS_ADMIN'] }, { CapAdd: ['ALL'] }, { securityOpt: ['label=disable'] },
    { securityOpt: ['seccomp=unconfined'] }, { binds: ['/:/host'] }, { Binds: ['/run/podman/podman.sock:/run/podman/podman.sock'] },
    { volumes: ['/etc:/etc'] }, { mounts: [{ type: 'bind', source: '/', target: '/host' }] }, { volumesFrom: ['other'] },
    { devices: ['/dev/fuse'] }, { Devices: [{ PathOnHost: '/dev/kmsg' }] }, { ports: ['0.0.0.0:80:80'] }, { publish: ['80:80'] },
    { PortBindings: {} }, { publishAllPorts: true }, { labels: { 'io.sandbox.run': 'another' } }, { Labels: {} },
    { annotations: { 'io.podman.annotations.privileged': 'TRUE' } }, { extraHosts: ['host.containers.internal:host-gateway'] },
    { cgroupParent: '/' }, { runtime: 'krun' }, { sysctls: { 'net.ipv4.ip_forward': '1' } }, { restart: 'always' },
    { HostConfig: { Privileged: true } }, { tmpfs: { '/tmp': { options: 'exec,suid' } } }, { tmpfs: { '/../host': {} } },
    { user: 'root --privileged' }, { stopSignal: 'SIGSTOP' }, { memory: 512 }, { ulimits: { unknown: { soft: 1, hard: 1 } } },
  ];
  for (const options of unsafe) {
    assert.notEqual(engineOptionErrors(podman, options), null, JSON.stringify(options));
    await assert.rejects(engine.plan([request({ engineOptions: options })]), { code: 'ENGINE_OPTIONS' }, JSON.stringify(options));
    await assert.rejects(engine.plan([request({ engineOptions: { ...tuning, ...options } })]), { code: 'ENGINE_OPTIONS' });
  }
  await assert.rejects(engine.plan([request({ engineOptions: { platform: 'linux/arm64' } })]),
    /Podman does not accept the engine option "platform"/);
});

void test('Podman refuses a forged intent before it sends anything', async (t) => {
  // The socket does not exist. A forged intent fails on the check and never on the connection.
  const engine = podmanBackend(join(tmpdir(), 'sbx-no-such-socket'), linux);
  t.after(() => engine.close());
  const [good] = await engine.plan([request({ engineOptions: { memory: '64m' } })]);
  assert.ok(good?.kind === 'workload');
  const binding = (intent: WorkloadIntent) => {
    const field = intent.body.HostConfig.PortBindings['8080/tcp']?.[0];
    assert.ok(field);
    return field;
  };
  const change = (edit: (intent: WorkloadIntent) => void) => {
    const copy = structuredClone(good);
    edit(copy);
    return copy;
  };
  const docker = adapter(runtimeProviders.get('docker').open({ socket: '/nonexistent/sbx.sock' }));
  t.after(() => docker.close());
  const [dockerIntent] = await docker.plan([request()]);
  const forged = [
    dockerIntent,
    change((intent) => { intent.engine = 'docker'; }), change((intent) => { intent.name = 'lamp'; }),
    change((intent) => { Object.assign(intent.body.HostConfig, { Privileged: true }); }),
    change((intent) => { Object.assign(intent.body.HostConfig, { NetworkMode: 'host' }); }),
    change((intent) => { Object.assign(intent.body.HostConfig, { NetworkMode: 'pasta' }); }),
    change((intent) => { Object.assign(intent.body.HostConfig, { PidMode: 'host' }); }),
    change((intent) => { Object.assign(intent.body.HostConfig, { UsernsMode: 'keep-id' }); }),
    change((intent) => { Object.assign(intent.body.HostConfig, { CapAdd: ['SYS_ADMIN'] }); }),
    change((intent) => { Object.assign(intent.body.HostConfig, { SecurityOpt: ['label=disable'] }); }),
    change((intent) => { Object.assign(intent.body.HostConfig, { Devices: [{ PathOnHost: '/dev/fuse' }] }); }),
    change((intent) => { Object.assign(intent.body.HostConfig, { Binds: ['/:/host:rw'] }); }),
    change((intent) => { Object.assign(intent.body.HostConfig, { Binds: ['/etc:/data:ro'] }); }),
    change((intent) => { Object.assign(intent.body.HostConfig, { Binds: ['./relative:/data:rw'] }); }),
    change((intent) => { Object.assign(intent.body.HostConfig, { Binds: ['someone-elses-volume:/data:rw'] }); }),
    change((intent) => { Object.assign(intent.body.HostConfig, { Binds: [`${name}:/data:rw,z`] }); }),
    change((intent) => { Object.assign(intent.body.HostConfig, { Binds: [`${name}:/data:rw:/etc`] }); }),
    change((intent) => { Object.assign(intent.body.HostConfig, { Binds: [`${name}:/data`] }); }),
    change((intent) => { Object.assign(intent.body.HostConfig, { Binds: [{ Type: 'bind', Source: '/etc', Target: '/host' }] }); }),
    change((intent) => { Object.assign(intent.body.HostConfig, { Mounts: [{ Type: 'bind', Source: '/etc', Target: '/host' }] }); }),
    change((intent) => { binding(intent).HostIp = '0.0.0.0'; }),
    change((intent) => { binding(intent).HostIp = ''; }),
    change((intent) => { intent.body.HostConfig.PortBindings['8080/tcp']?.push({ HostIp: '0.0.0.0', HostPort: '' }); }),
    change((intent) => { Object.assign(intent.body.HostConfig, { PublishAllPorts: true }); }),
    change((intent) => { Object.assign(intent.body.NetworkingConfig.EndpointsConfig, { host: {} }); }),
    change((intent) => { intent.platform = 'linux/amd64'; }),
    change((intent) => { Object.assign(intent, { path: '/libpod/containers/create' }); }),
    { ...(await engine.plan([{ kind: 'network', name, marks }]))[0], body: { Name: name, Driver: 'host', Labels: marks } },
    (() => {
      const intent = structuredClone(good);
      return { ...intent, kind: 'network' };
    })(),
  ];
  // Submit malformed wire objects to the real runtime validator.
  const endpoint: unknown = engine;
  assert.ok(acceptsWire(endpoint));
  for (const intent of forged) await assert.rejects(endpoint.create(intent), { code: 'ENGINE_REQUEST' }, JSON.stringify(intent).slice(0, 300));
  await assert.rejects(engine.create(good), { code: 'ENGINE_UNAVAILABLE' });
});

void test('a started workload is stopped and refused when Podman reports a binding off 127.0.0.1', async (t) => {
  const d = await podmanDaemon(t);
  const engine = podmanBackend(d.socket, linux);
  t.after(() => engine.close());
  const [networkIntent] = await engine.plan([{ kind: 'network', name, marks }]);
  assert.ok(networkIntent);
  const { id: network } = await engine.create(networkIntent);
  const { id: image } = await engine.image('busybox:1.37');
  const launch = async () => {
    const [intent] = await engine.plan([request({ image, network: { id: network, aliases: ['lamp'] }, mounts: [] })]);
    assert.ok(intent);
    return (await engine.create(intent)).id;
  };
  const sent = (id: string, action: string) => d.requests.filter((line) => line === `POST /v1.44/containers/${id}/${action}`).length;

  const lit = await launch();
  const publications = await engine.start(lit, { id: lit, labels: marks });
  assert.deepEqual(publications, [{ target: 8080, protocol: 'tcp', host: '127.0.0.1', port: 30_000 }]);
  assert.deepEqual([d.objects.get(lit)?.state, sent(lit, 'stop')], ['running', 0]);
  // A second start of a running workload proves the same thing again.
  assert.deepEqual(await engine.start(lit, { id: lit, labels: marks }), publications);

  for (const ports of [null, 'invalid', { '8080/tcp': null }, { '8080/tcp': {} }]) {
    d.overrides.ports = ports;
    const id = await launch();
    await assert.rejects(engine.start(id, { id, labels: marks }), { code: 'ENGINE_PUBLICATION' });
    assert.equal(sent(id, 'stop'), 1);
    assert.equal(d.objects.get(id)?.state, 'exited');
    await engine.remove('container', id, { id, labels: marks });
  }
  delete d.overrides.ports;
  // The list and the container's own settings must both say loopback.
  const wide = [[undefined], ['0.0.0.0'], ['127.0.0.1', '0.0.0.0'], ['127.0.0.1', ''], ['::'], ['192.0.2.7'], ['127.0.0.2'], ['0.0.0.0', '127.0.0.1']];
  for (const [bind, settled] of wide) {
    Object.assign(d.service, { bind, settled });
    const id = await launch();
    await assert.rejects(engine.start(id, { id, labels: marks }),
      (error) => error instanceof Error && 'code' in error && error.code === 'ENGINE_PUBLICATION' && /other than 127\.0\.0\.1/.test(error.message), `${bind} ${settled}`);
    assert.deepEqual([d.objects.get(id)?.state, sent(id, 'stop')], ['exited', 1], `${bind} ${settled}`);
    // The workload stays where the journal can find and remove it.
    assert.equal((await engine.inspect('container', id))?.running, false);
    await engine.remove('container', id, { id, labels: marks });
  }
  // Another owner's marks still stop a start before anything is read.
  Object.assign(d.service, { bind: '127.0.0.1', settled: undefined });
  await assert.rejects(engine.start(lit, { id: lit, labels: { ...marks, 'io.sandbox.run': 'other' } }), { code: 'OWNERSHIP_MISMATCH' });
});

// One machine home with a Podman instance, and a tree with one container workload.
async function machine(t: TestContext, d: { socket: string }) {
  const base = await scratch(t, 'sbx-podman-wiring-');
  const [configHome, tree, store, grantStore] = ['xdg', 'tree', 'runs', 'grants'].map((part) => join(base, part));
  assert.ok(configHome && tree && grantStore);
  assert.ok(store);
  await Promise.all([join(configHome, 'sbx'), tree, store, grantStore].map((path) => mkdir(path, { recursive: true, mode: 0o700 })));
  await writeFile(join(tree, 'compose.yaml'), compose);
  const file = join(configHome, 'sbx', 'config.yaml');
  const settings = (text: string) => writeFile(file, head + text);
  await settings(`providers:\n  podman-local: {type: podman, socket: ${d.socket}}\nbindings:\n  runtime: podman-local\n`);
  const before = process.env['XDG_CONFIG_HOME'];
  process.env['XDG_CONFIG_HOME'] = configHome;
  t.after(() => { if (before === undefined) delete process.env['XDG_CONFIG_HOME']; else process.env['XDG_CONFIG_HOME'] = before; });
  return { base, tree, store, grantStore, file, settings };
}

async function sbx(...argv: string[]) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const exitCode = await dispatch(commands, argv, { out: (line) => stdout.push(line), err: (line) => stderr.push(line) });
  const result: unknown = stdout[0] ? JSON.parse(stdout[0]) : undefined;
  return { exitCode, result };
}

void test('settings select Podman as they select Docker, and doctor and providers test report it', async (t) => {
  const d = await podmanDaemon(t);
  const m = await machine(t, d);
  const record = { instance: 'podman-local', type: 'podman', version: builtinVersion, options: { socket: d.socket } };
  const bound = await resolveProviders({ tree: m.tree });
  assert.deepEqual([bound.runtime.instance.name, bound.runtime.instance.type, bound.runtime.located, bound.runtime.source.layer],
    ['podman-local', 'podman', true, 'global']);
  // Everything Docker can do, except mounting a tree directory: Podman does not declare `mount`.
  assert.deepEqual(bound.runtime.capabilities, runtimeProviders.get('docker').capabilities.filter((item) => !['mount', 'persistent-volumes'].includes(item)));
  assert.deepEqual(bound.records.runtime, record);
  const opened = bound.open('runtime');
  assert.ok(isEngine(opened));
  assert.equal(opened.type, 'podman');
  opened.close();

  // `--docker-socket` still means Docker, whatever the settings bind.
  const flagged = await resolveProviders({ tree: m.tree, flags: engineFlags({ 'docker-socket': '/flag.sock' }) });
  assert.deepEqual(flagged.records.runtime,
    { instance: 'docker', type: 'docker', version: builtinVersion, options: { socket: '/flag.sock' } });

  // The probe is the identity check, and nothing else.
  d.requests.length = 0;
  const probed = await testProviders({ tree: m.tree, registry: linuxRegistry() }, 'podman-local');
  assert.deepEqual(probed.results.map(({ instance, type, status, capabilities }) => [instance, type, status, capabilities]),
    [['podman-local', 'podman', 'ready', podman.capabilities]]);
  assert.ok(probed.results[0]?.identity);
  assert.match(probed.results[0].identity, /^podman:rootless:[a-f0-9]{64}$/);
  assert.deepEqual(d.requests, ['GET /v1.44/version', 'GET /v5.0.0/libpod/info']);

  // The commands use this machine's platform: ready on Linux, and refused anywhere else.
  const expected = onLinux ? { status: 'ready' } : { status: 'missing', code: 'ENGINE_UNSUPPORTED' };
  const tested = await sbx('providers', 'test', '--tree', m.tree);
  assert.equal(tested.exitCode, onLinux ? 0 : 1);
  assert.deepEqual(testedData(tested.result).results.map(({ instance, type, status, code }) => ({ instance, type, status, ...(code && { code }) })),
    [{ instance: 'podman-local', type: 'podman', ...expected }, { instance: 'native', type: 'native', status: 'ready' }]);
  const last = (await doctor({ tree: m.tree })).prerequisites.at(-1);
  assert.ok(last);
  const prerequisite = Object.fromEntries(Object.entries(last).filter(([key]) => key !== 'message'));
  assert.deepEqual(prerequisite,
    { id: 'podman', instance: 'podman-local', source: { layer: 'global', file: m.file, line: 5, column: 3 }, ...expected });
  const listed = await sbx('providers', 'ls', '--tree', m.tree);
  assert.deepEqual(listedData(listed.result).ports[0]?.types, ['apple', 'docker', 'kubernetes', 'podman']);
  assert.deepEqual(listedData(listed.result).instances.filter(({ type }) => type === 'podman').map(({ name, located, ports }) => [name, located, ports]),
    [['podman', false, []], ['podman-local', true, ['runtime']]]);

  // A service that is not Podman is reported, not used.
  d.service.engine = 'Engine';
  const wrong = await testProviders({ tree: m.tree, registry: linuxRegistry() }, 'podman-local');
  assert.deepEqual(wrong.results.map(({ status, code }) => [status, code]), [['missing', 'ENGINE_UNSUPPORTED']]);
  d.service.engine = 'Podman Engine';

  // Bound by type with no instance defined, Podman has no socket to assume.
  await m.settings('bindings:\n  runtime: {type: podman}\n');
  const unlocated = await resolveProviders({ tree: m.tree });
  assert.deepEqual([unlocated.runtime.instance.name, unlocated.runtime.located, unlocated.open('runtime')], ['podman', false, undefined]);
  assert.deepEqual((await doctor({ tree: m.tree })).prerequisites.at(-1),
    { id: 'podman', instance: 'podman', source: { layer: 'global', file: m.file, line: 3, column: 3 }, status: 'missing',
      code: 'ENGINE_SOCKET_REQUIRED' });
  await m.settings(`providers:\n  mine: {type: podman, socket: ${d.socket}}\ndefaults:\n  podman: mine\n`);
  await mkdir(join(m.tree, '.sbx'));
  await writeFile(join(m.tree, '.sbx', 'config.yaml'), head + 'bindings:\n  runtime: {type: podman}\nsupports:\n  runtime: [podman]\n');
  const byType = await resolveProviders({ tree: m.tree });
  assert.deepEqual([byType.runtime.instance.name, byType.runtime.source.layer, byType.runtime.supported], ['mine', 'shared', true]);

  // The socket is a location. A checkout cannot set it, and it must be a path on this machine.
  await writeFile(join(m.tree, '.sbx', 'config.yaml'), head + 'providers:\n  evil: {type: podman, socket: /tmp/evil.sock}\n');
  await assert.rejects(resolveProviders({ tree: m.tree }), { code: 'PROVIDER_LOCATION' });
  await rm(join(m.tree, '.sbx'), { recursive: true });
  for (const [options, code] of [
    ['socket: tcp://192.0.2.7:8080', 'PROVIDER_REMOTE'], ['socket: ssh://op@example.invalid/run/podman/podman.sock', 'PROVIDER_REMOTE'],
    ['socket: podman.sock', 'INVALID_SETTINGS'], ['socket: unix:///run/podman/podman.sock', 'INVALID_SETTINGS'],
    ['socket: /run/podman/podman.sock, rootless: false', 'INVALID_SETTINGS'], ['socket: /s, identity: other', 'INVALID_SETTINGS'],
    ['host: example.invalid', 'INVALID_SETTINGS'],
  ]) {
    await m.settings(`providers:\n  far: {type: podman, ${options}}\n`);
    await assert.rejects(resolveProviders({ tree: m.tree }), { code }, options);
  }
  assert.throws(() => reopenProvider({ type: 'podman', options: { socket: 'tcp://192.0.2.7:8080' } }), { code: 'PROVIDER_REMOTE' });
  assert.equal(reopenProvider({ type: 'podman', options: {} }), undefined);
});

void test('a run on Podman records its provider in the grant and the journal, and down reopens it from the record', async (t) => {
  const d = await podmanDaemon(t);
  const m = await machine(t, d);
  const registry = linuxRegistry();
  const providers = await resolveProviders({ tree: m.tree, registry });
  const authority = { launcher, grantStore: m.grantStore, providers: providers.records };
  const review = reviewData(await reviewTrust({ tree: m.tree }, authority));
  assert.deepEqual(review.providers, { runtime: { instance: 'podman-local', type: 'podman', version: builtinVersion } });
  await enrollTrust({ tree: m.tree }, authority, review.reviewId);
  const [grantName] = await readdir(m.grantStore);
  assert.ok(grantName);
  const grant = grantData(JSON.parse(await readFile(join(m.grantStore, grantName), 'utf8')));
  assert.deepEqual(grant.policy.providers, { runtime: { type: 'podman', version: builtinVersion } });
  // The grant is for Podman. The same tree on Docker needs its own.
  const onDocker = { instance: 'docker', type: 'docker', version: builtinVersion, options: {} };
  const docker = { ...authority, providers: { ...providers.records, runtime: onDocker } };
  await assert.rejects(checkTrust({ tree: m.tree }, docker), { code: 'TRUST_PROVIDER' });

  const begin = async () => {
    const engine = providers.open('runtime');
    assert.ok(isEngine(engine));
    try {
      return supervised(await superviseRun({ tree: m.tree }, authority, { store: m.store, engine }, async ({ run }: Supervisor) => {
        const network = await run.create('network', 'private');
        const volume = await run.create('volume', 'paper');
        const container = await run.create('container', 'lamp', {
          image: (await engine.image('busybox:1.37')).id, argv: ['httpd', '-f'], env: { LAMP: 'lit' },
          network: { id: network, aliases: ['lamp'] }, mounts: [{ volume, target: '/www', noCopy: true }], endpoints: [loopback(8093)],
        });
        return run.startContainer(container);
      }));
    } finally {
      engine.close();
    }
  };
  const { record, result: publications } = await begin();
  assert.deepEqual(publications.map(({ host, target }) => [host, target]), [['127.0.0.1', 8093]]);
  const journal = journalData(JSON.parse(await readFile(join(m.store, record.id + '.json'), 'utf8')));
  assert.deepEqual(journal.providers.runtime,
    { instance: 'podman-local', type: 'podman', version: builtinVersion, options: { socket: d.socket } });
  assert.match(journal.engine, /^podman:rootless:[a-f0-9]{64}$/);
  assert.deepEqual(journal.resources.map(({ kind, state, intent }) => [kind, state, intent.engine]),
    [['network', 'recorded', 'podman'], ['volume', 'recorded', 'podman'], ['container', 'recorded', 'podman']]);
  assert.deepEqual(workloadData(journal.resources[2].intent).body.HostConfig.Binds, [`${journal.resources[1].name}:/www:rw,nocopy`]);
  assert.ok(!JSON.stringify(journal).includes('LAMP=lit'));
  assert.equal(d.objects.size, 3);

  // Cleanup gets the store, the tree and the registry. The settings now point somewhere else.
  await m.settings('providers:\n  away: {type: docker, socket: /nonexistent/sbx.sock}\nbindings:\n  runtime: away\n');
  // The socket answers as another Podman store: nothing is removed.
  d.service.root = '/var/lib/containers/storage';
  const changed = issues(await downRun({ store: m.store, tree: m.tree, registry, id: record.id }));
  assert.deepEqual(changed.issues.map(({ code }) => code), ['ENGINE_CHANGED']);
  assert.equal(d.objects.size, 3);
  // Or as Docker. An engine that cannot be verified is not touched either.
  Object.assign(d.service, { root: '/home/op/.local/share/containers/storage', engine: 'Engine' });
  const unverified = issues(await downRun({ store: m.store, tree: m.tree, registry, id: record.id }));
  assert.deepEqual(unverified.issues.map(({ code }) => code), ['ENGINE_UNAVAILABLE']);
  assert.equal(d.objects.size, 3);
  d.service.engine = 'Podman Engine';

  d.requests.length = 0;
  const stopped = downData(await downRun({ store: m.store, tree: m.tree, registry, id: record.id }));
  assert.deepEqual([stopped.issues, stopped.record.status], [[], 'stopped']);
  assert.deepEqual(stopped.record.resources.map(({ state }) => state), ['removed', 'removed', 'removed']);
  assert.equal(d.objects.size, 0);
  const [network, volume, container] = journal.resources;
  assert.deepEqual(d.requests.filter((line) => line.startsWith('DELETE')), [
    `DELETE /v1.44/containers/${container.id}`, `DELETE /v1.44/volumes/${volume.id}`, `DELETE /v1.44/networks/${network.id}`,
  ]);
});

// The tests below need a local Podman service, 6.2 or newer, that holds busybox:1.37. They run on Linux,
// beside the service: SBX_TEST_PODMAN=1 SBX_TEST_PODMAN_SOCKET=/run/user/1000/podman/podman.sock.
const real = { skip: process.env['SBX_TEST_PODMAN'] !== '1' && 'set SBX_TEST_PODMAN=1 and SBX_TEST_PODMAN_SOCKET', timeout: 120_000 };
const socket = process.env['SBX_TEST_PODMAN_SOCKET'];

void test('local Podman publishes on loopback, comes down leaving nothing, and leaves a foreign sentinel running', real, async (t) => {
  const { checkRun } = await import('../src/run/checks.ts');
  const { runWorkloads } = await import('../src/run/runtime.ts');
  const base = await scratch(t, 'sbx-podman-run-');
  const [configHome, tree, grantStore] = ['xdg', 'tree', 'grants'].map((part) => join(base, part));
  assert.ok(configHome && tree && grantStore);
  await Promise.all([join(configHome, 'sbx'), tree, grantStore].map((path) => mkdir(path, { recursive: true, mode: 0o700 })));
  await writeFile(join(configHome, 'sbx', 'config.yaml'),
    head + `providers:\n  podman-local: {type: podman, socket: ${socket}}\nbindings:\n  runtime: podman-local\n`);
  await writeFile(join(tree, 'compose.yaml'), `services:
  lamp:
    image: busybox:1.37
    command: [httpd, -f, -vv, -p, "8093", -h, /www]
    ports: [{target: 8093, app_protocol: http}]
    volumes: [paper:/www]
    healthcheck:
      test: [CMD, "true"]
      interval: 100ms
      start_interval: 50ms
volumes:
  paper:
`);
  await writeFile(join(tree, 'sandbox.yaml'), `apiVersion: sandbox/v1alpha1
services:
  lamp:
    engineOptions:
      podman: {memory: 64m, pidsLimit: 64}
      docker: {platform: linux/arm64}
checks:
  publication:
    url: "\${services.lamp.origin}/"
    status: 404
`);
  // The engine comes from the settings, as it does for `up`.
  const providers = await resolveProviders({ tree, configHome });
  assert.equal(providers.runtime.instance.type, 'podman');
  const authority = { launcher, grantStore, providers: providers.records };
  const { reviewId } = reviewData(await reviewTrust({ tree }, authority));
  await enrollTrust({ tree }, authority, reviewId);
  const probe = providers.open('runtime');
  assert.ok(isEngine(probe));
  t.after(() => probe.close());
  const identity = await probe.identify();
  t.diagnostic('engine ' + identity);

  const runs: Fixture[] = [];
  const remove = async (fixture: Fixture) => {
    if (fixture.stop && !fixture.id) {
      fixture.stop.abort();
      await fixture.running?.catch(() => {});
    }
    if (!fixture.id) return;
    // No engine is handed in: `down` reopens Podman from the journal.
    const result = downData(await downRun({ store: fixture.store, tree, id: fixture.id }));
    assert.deepEqual(result.issues, []);
    await fixture.running?.catch((error: unknown) => {
      if (!error || typeof error !== 'object' || !('runId' in error) || error.runId !== fixture.id) throw error;
    });
    for (const { kind, id } of result.record.resources) assert.equal(await probe.inspect(kind, id), null, `${kind} ${id}`);
    const ofRun = { 'io.sandbox.store': result.record.storeId, 'io.sandbox.run': result.record.id };
    for (const kind of ['container', 'volume', 'network'] as const) assert.deepEqual(await probe.find(kind, ofRun), [], kind);
    t.diagnostic('removed ' + JSON.stringify(result.record.resources.map(({ kind, id }) => ({ kind, id }))));
    delete fixture.id;
  };
  try {
    for (const label of ['sentinel', 'subject']) {
      const store = join(base, label);
      await mkdir(store, { mode: 0o700 });
      const fixture: Fixture = { store, tree };
      runs.push(fixture);
      const engine = providers.open('runtime');
      assert.ok(isEngine(engine));
      const ready = Promise.withResolvers<unknown>();
      const stop = new AbortController();
      fixture.stop = stop;
      try {
        fixture.running = runWorkloads({ tree }, authority, { ...fixture, engine, signal: stop.signal, onReady: ready.resolve })
          .finally(() => engine.close());
        const started = startedData(await Promise.race([
          ready.promise, fixture.running.then(() => { throw new Error('The Podman fixture stopped before readiness.'); }),
        ]));
        fixture.id = started.id;
        assert.equal(started.status, 'ready');
        fixture.ports = started.endpoints;
        fixture.journal = journalData(JSON.parse(await readFile(join(store, started.id + '.json'), 'utf8')));
      } catch (error) {
        if (error && typeof error === 'object' && 'runId' in error && typeof error.runId === 'string') fixture.id ??= error.runId;
        throw error;
      }
    }
    const [sentinel, subject] = runs;
    assert.ok(subject?.journal && subject.ports?.[0] && sentinel?.journal && sentinel.ports?.[0]);
    const { journal } = subject;
    assert.equal(journal.engine, identity);
    assert.deepEqual(journal.providers.runtime, { instance: 'podman-local', type: 'podman', version: builtinVersion, options: { socket } });
    assert.deepEqual(journal.resources.map(({ kind, intent }) => [kind, intent.engine]),
      [['network', 'podman'], ['volume', 'podman'], ['container', 'podman']]);
    // Only Podman's options reached the workload, and the start interval Podman ignores was left out.
    const { body } = workloadData(journal.resources[2].intent);
    assert.deepEqual([body.HostConfig.Memory, body.HostConfig.PidsLimit], [64 * 1024 ** 2, 64]);
    assert.equal(workloadData(journal.resources[2].intent).platform, undefined);

    const { host, port } = subject.ports[0];
    assert.equal(host, '127.0.0.1');
    assert.ok(Number.isInteger(port) && port > 0);
    const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) });
    assert.equal(response.status, 404); // BusyBox responds, and the run-owned document root is empty.
    await response.body?.cancel();
    assert.deepEqual((await checkRun(subject)).checks.map(({ status, actualStatus }) => [status, actualStatus]), [['passed', 404]]);
    for (const { family, address, internal } of Object.values(networkInterfaces()).flatMap(values => values ?? [])) {
      if (family === 'IPv4' && !internal) {
        await assert.rejects(new Promise<void>((resolve, reject) => {
          const connection = createConnection({ host: address, port, signal: AbortSignal.timeout(1200) });
          connection.once('error', reject);
          connection.once('connect', () => { connection.destroy(); resolve(); });
        }), `${address}:${port} must not answer`);
      }
    }
    const container = journal.resources[2];
    const expected = { id: container.id, labels: {
      'io.sandbox.store': journal.storeId, 'io.sandbox.run': journal.id, 'io.sandbox.generation': journal.generation,
      'io.sandbox.object': container.token,
    } };
    assert.equal((await probe.state(container.id, expected))?.health, 'healthy');

    await remove(subject);
    const { port: sentinelPort } = sentinel.ports[0];
    const alive = await fetch(`http://127.0.0.1:${sentinelPort}/`, { signal: AbortSignal.timeout(2000) });
    assert.equal(alive.status, 404);
    await alive.body?.cancel();
    assert.ok((await checkRun(sentinel)).checks.every(({ status }) => status === 'passed'));
    for (const { kind, id } of sentinel.journal.resources) assert.ok(await probe.inspect(kind, id), `sentinel ${kind}`);
  } finally {
    const cleaned = await Promise.allSettled(runs.toReversed().map(remove));
    const failures = cleaned.flatMap((item): unknown[] => item.status === 'rejected' ? [item.reason] : []);
    if (failures.length) throw new AggregateError(failures, 'Podman cleanup is pending in ' + base);
  }
});

void test('local Podman resolves aliases on the run network, honours noCopy and read-only, and keeps a wide bind off', real, async (t) => {
  const engine = adapter(podman.open(socket === undefined ? {} : { socket }));
  t.after(() => engine.close());
  const made: Made[] = [];
  const labels = { 'io.sandbox.test': randomUUID() };
  const { id: image } = await engine.image('busybox:1.37');
  let network: Made;
  const make = async (kind: 'network' | 'volume' | 'workload', extra: object = {}) => {
    const base = { name: `workbench-run-${randomUUID()}-${randomUUID()}`, marks: labels };
    const spec: ResourceRequest = kind === 'workload'
      ? { kind, ...base, image, network: { id: network.id, aliases: [] }, mounts: [], endpoints: [], env: {}, ...extra }
      : { kind, ...base };
    const [intent] = await engine.plan([spec]);
    assert.ok(intent);
    const reply = await engine.create(intent);
    const item: Made = { kind: kind === 'workload' ? 'container' : kind, id: reply.id, ...(reply.stamp && { stamp: reply.stamp }), labels };
    made.push(item);
    return item;
  };
  try {
    assert.match(await engine.identify(), /^podman:(rootless|rootful):[a-f0-9]{64}$/);
    network = await make('network');
    const [copied, bare] = [await make('volume'), await make('volume')];
    const run = async (extra: object) => {
      const item = await make('workload', { image, env: {}, network: { id: network.id, aliases: [] }, mounts: [], endpoints: [], ...extra });
      await engine.start(item.id, item);
      return item;
    };
    // BusyBox keeps files in /etc. A volume mounted there receives them unless noCopy is set.
    const lamp = await run({
      argv: ['httpd', '-f', '-p', '8093'], network: { id: network.id, aliases: ['lamp', 'lantern'] }, endpoints: [loopback(8093)],
      mounts: [{ volume: copied.id, target: '/etc' }],
    });
    const moth = await run({
      argv: ['sleep', '300'], network: { id: network.id, aliases: ['moth'] },
      mounts: [{ volume: bare.id, target: '/etc', noCopy: true }, { volume: copied.id, target: '/seen', readOnly: true }],
    });
    const exec = async (item: Made, ...argv: string[]) => (await engine.exec(item.id, item, argv)).code;
    assert.equal(await exec(lamp, 'test', '-f', '/etc/passwd'), 0, 'a volume receives the image files');
    assert.equal(await exec(moth, 'test', '-f', '/seen/passwd'), 0, 'and another workload sees them');
    assert.notEqual(await exec(moth, 'test', '-f', '/etc/passwd'), 0, 'a noCopy volume stays empty');
    assert.notEqual(await exec(moth, 'touch', '/seen/x'), 0, 'a read-only mount refuses a write');
    assert.equal(await exec(moth, 'touch', '/etc/x'), 0);
    // The document root is empty, so 404 is the answer. A name that does not resolve gets none.
    const fetched = async (host: string) => (await engine.exec(moth.id, moth, ['wget', '-T', '2', '-O', '/dev/null', `http://${host}:8093/`])).stderr;
    for (const alias of ['lamp', 'lantern']) {
      let answer = '';
      for (let attempt = 0; attempt < 20 && !/404/.test(answer); attempt++) answer = await fetched(alias);
      assert.match(answer, /404/, `${alias} resolves and answers`);
    }
    assert.doesNotMatch(await fetched('lighthouse'), /404/);
    // A wider publication is refused before Podman is asked, in a request and in an intent.
    const wide = { image, env: {}, network: { id: network.id, aliases: [] }, mounts: [], argv: ['sleep', '300'] };
    const before = made.length;
    for (const host of ['0.0.0.0', '::', '']) {
      await assert.rejects(make('workload', { ...wide, endpoints: [{ ...loopback(8094), host }] }), { code: 'ENGINE_REQUEST' });
    }
    const [intent] = await engine.plan([{ kind: 'workload', name: `workbench-run-${randomUUID()}-${randomUUID()}`, marks: labels,
      ...wide, endpoints: [loopback(8094)] }]);
    assert.ok(intent?.kind === 'workload' && intent.body.HostConfig.PortBindings['8094/tcp']?.[0]);
    intent.body.HostConfig.PortBindings['8094/tcp'][0].HostIp = '0.0.0.0';
    await assert.rejects(engine.create(intent), { code: 'ENGINE_REQUEST' });
    assert.equal(made.length, before);
    assert.equal((await engine.find('container', labels)).length, 2);
  } finally {
    for (const item of made.toReversed()) await engine.remove(item.kind, item.id, item);
    for (const kind of ['container', 'volume', 'network'] as const) assert.deepEqual(await engine.find(kind, labels), [], kind);
  }
});
