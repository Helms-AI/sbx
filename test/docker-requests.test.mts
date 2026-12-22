import type { TestContext } from 'node:test';
import type { DockerIntent } from '../src/run/docker-contracts.ts';
interface Body { Name?: string; Labels?: object; HostConfig?: { PortBindings?: object } }
interface Request { method: string; path: string; body?: Body }
interface Item {
  group: string; id?: string; labels: object; state?: string; body: Body;
  reportedPorts?: unknown[]; ports?: object[];
}
type Volumes = Record<string, string[]>;
interface Scenario { compose: string; overlay?: object; volumes?: Volumes }
interface Journal { id: string; resources: { kind: string; name: string; intent: DockerIntent }[] }
function isBody(value: unknown): value is Body {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    (!('Name' in value) || typeof value.Name === 'string') &&
    (!('Labels' in value) || (!!value.Labels && typeof value.Labels === 'object')) &&
    (!('HostConfig' in value) || (!!value.HostConfig && typeof value.HostConfig === 'object' &&
      (!('PortBindings' in value.HostConfig) || typeof value.HostConfig.PortBindings === 'object')));
}
function isRequests(value: unknown): value is Request[] {
  return Array.isArray(value) && value.every((row: unknown) => row && typeof row === 'object' &&
    'method' in row && typeof row.method === 'string' && 'path' in row && typeof row.path === 'string' &&
    (!('body' in row) || isBody(row.body)));
}
function isJournal(value: unknown): value is Journal {
  return !!value && typeof value === 'object' && 'id' in value && typeof value.id === 'string' &&
    'resources' in value && Array.isArray(value.resources) && value.resources.every((row: unknown) =>
      row && typeof row === 'object' && 'kind' in row && typeof row.kind === 'string' &&
      'name' in row && typeof row.name === 'string' && 'intent' in row && row.intent && typeof row.intent === 'object' &&
      'engine' in row.intent && row.intent.engine === 'docker' && 'kind' in row.intent && 'body' in row.intent);
}
async function snapshots(): Promise<Record<string, Request[]>> {
  const value: unknown = JSON.parse(await readFile(golden, 'utf8'));
  assert.ok(value && typeof value === 'object');
  return Object.fromEntries(Object.entries(value).map(([name, rows]) => {
    assert.ok(isRequests(rows));
    return [name, rows];
  }));
}
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { containerLauncher } from '../src/run/containers.ts';
import { dockerBackend } from '../src/run/docker.ts';
import { workloadHealth } from '../src/run/probes.ts';
import { downRun, superviseRun } from '../src/run/supervisor.ts';
import { runtimeValues } from '../src/run/values.ts';
import { enrollTrust, reviewTrust } from '../src/trust/index.ts';

// The requests in the golden file were recorded from the launcher as it was before engines were
// asked for neutral resources. The Docker adapter must keep sending exactly these for the same plans.
const golden = new URL('./fixtures/docker-requests.json', import.meta.url);
const launcher = fileURLToPath(new URL('../bin/sbx.ts', import.meta.url));
const ref = (name: string) => '$' + '{' + name + '}';

const plans = {
  lamp: { compose: 'services:\n  lamp:\n    image: busybox:1.37\n' },
  kiln: { compose: await readFile(new URL('./fixtures/kiln/compose.yaml', import.meta.url), 'utf8') },
  press: {
    compose: `services:
  press:
    image: example.invalid/press:2
    entrypoint: [/sbin/tini, --]
    command: [press, --roll, "4"]
    ports:
      - {target: 7400, app_protocol: http}
      - {target: 7401, protocol: udp}
    environment: {INK: black, SHEETS: 12, PROOF: "true"}
    volumes:
      - paper:/var/paper
      - {type: volume, source: plates, target: /plates, read_only: true, volume: {nocopy: true}}
    healthcheck:
      test: [CMD, press, status]
      interval: 1m30s
      timeout: 2s500ms
      retries: 7
      start_period: 10s
      start_interval: 250ms
    depends_on: [dryer]
  dryer:
    image: example.invalid/dryer:1
    healthcheck: {disable: true}
  folder:
    image: example.invalid/folder:1
    healthcheck: {test: [NONE]}
  bindery: {image: example.invalid/bindery:1}
volumes:
  paper:
  plates:
`,
    overlay: {
      apiVersion: 'sandbox/v1alpha1',
      services: {
        dryer: { probe: { kind: 'argv', argv: ['dryer', 'ready', '--quiet'] }, addEnv: { HEAT: 'low' } },
        bindery: { run: 'fake', replacement: 'stitcher' },
        stitcher: {
          run: 'container',
          workload: {
            image: 'example.invalid/stitcher:3', argv: ['stitch', ref('services.dryer.host') + ':80', ref('services.stitcher.port')],
            endpoint: { port: 7500, scheme: 'http' }, storage: [{ source: 'spool', target: '/spool', readOnly: true }],
            probe: { kind: 'tcp' }, env: { THREAD: 'waxed' },
          },
        },
        ledger: { run: 'container', workload: { image: 'example.invalid/ledger:9', env: { LEDGER_KEY: null } } },
      },
      environment: [
        { services: 'press', keep: ['INK', 'SHEETS', 'PROOF'] },
        { services: 'stitcher', keep: ['THREAD'] },
        { services: 'ledger', generate: { LEDGER_KEY: { id: 'ledger-key', bytes: 16, encoding: 'hex' } } },
      ],
    },
    // The image declares volumes of its own. One is already mounted by the plan.
    volumes: { 'example.invalid/press:2': ['/var/paper', '/var/cache/press'], 'example.invalid/ledger:9': ['/ledger'] },
  },
};

const hex = (text: string) => createHash('sha256').update(text).digest('hex');

// A daemon that answers what the adapter asks while it creates, starts and removes one run.
async function recordingDaemon(t: TestContext, base: string, declared: Volumes = {}) {
  const socket = join(base, 's');
  const objects = new Map<string, Item>();
  const requests: Request[] = [];
  let created = 0;
  let port = 30_000;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      assert.ok(Buffer.isBuffer(chunk));
      chunks.push(chunk);
    }
    assert.ok(request.url && request.method);
    const body: unknown = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
    assert.ok(body === undefined || isBody(body));
    const url = new URL(request.url, 'http://daemon.invalid');
    const path = url.pathname.replace('/v1.48', '');
    requests.push({ method: request.method, path: decodeURIComponent(request.url), ...(body !== undefined && { body }) });
    const reply = (status: number, value?: object) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(value === undefined ? undefined : JSON.stringify(value));
    };
    const [, group = '', name = '', action] = path.split('/').map(decodeURIComponent);
    if (path === '/info') {
      return reply(200, { OSType: 'linux', ServerVersion: '28.0.0', OperatingSystem: 'Docker Desktop', ID: 'recording-daemon' });
    }
    if (group === 'images') {
      return reply(200, { Id: 'sha256:' + hex(name), Os: 'linux',
        Config: { Volumes: Object.fromEntries((declared[name] ?? []).map((target) => [target, {}])) } });
    }
    if (request.method === 'POST' && name === 'create') {
      assert.ok(body && body.Labels);
      const id = group === 'volumes' ? body.Name : hex('object-' + ++created);
      assert.ok(id);
      objects.set(id, { group, id, labels: body.Labels, state: 'created', body });
      return reply(201, group === 'volumes'
        ? { Name: id, Driver: 'local', CreatedAt: '2026-01-01T00:00:00Z', Labels: body.Labels } : { Id: id });
    }
    if (group === 'containers' && name === 'json') {
      const filters: unknown = JSON.parse(url.searchParams.get('filters') ?? 'null');
      assert.ok(filters && typeof filters === 'object' && 'id' in filters && Array.isArray(filters.id));
      const id: unknown = filters.id[0];
      assert.ok(typeof id === 'string');
      const item = objects.get(id);
      return reply(200, item?.group === 'containers'
        ? [{ Id: id, Labels: item.labels, State: item.state, Ports: item.reportedPorts ?? (item.ports?.length ? item.ports : null) }] : []);
    }
    const item = objects.get(name);
    if (item?.group !== group) return reply(404, { message: 'absent' });
    if (action === 'start') {
      assert.ok(item.body.HostConfig?.PortBindings);
      item.state = 'running';
      item.ports = Object.keys(item.body.HostConfig.PortBindings).map((key) => {
        const [target, protocol] = key.split('/');
        return { PrivatePort: Number(target), Type: protocol, IP: '127.0.0.1', PublicPort: port++ };
      });
      return reply(204);
    }
    if (action === 'stop') {
      item.state = 'exited';
      return reply(204);
    }
    if (request.method === 'DELETE') {
      objects.delete(name);
      return reply(204);
    }
    if (group === 'networks') return reply(200, { Id: name, Labels: item.labels });
    return reply(200, { Name: name, Labels: item.labels, CreatedAt: '2026-01-01T00:00:00Z' });
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { socket, requests, objects };
}

// Run IDs, object tokens and generated values differ in every run. Each becomes its order of appearance.
function normalize(requests: Request[]): Request[] {
  const seen = new Map<string, string>();
  const name = (value: string, kind: string): string => {
    const marker = seen.get(value) ?? `<${kind}-${seen.size + 1}>`;
    seen.set(value, marker);
    return marker;
  };
  const text = JSON.stringify(requests)
    .replace(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/g, (id: string) => name(id, 'uuid'))
    .replace(/LEDGER_KEY=[a-f0-9]{32}/g, 'LEDGER_KEY=<generated>');
  const rows: unknown = JSON.parse(text);
  assert.ok(isRequests(rows));
  return rows;
}

async function record(t: TestContext, { compose, overlay, volumes }: Scenario) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-requests-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const [tree, store, grantStore] = [join(base, 'tree'), join(base, 'runs'), join(base, 'grants')];
  await Promise.all([tree, store, grantStore].map((path) => mkdir(path, { mode: 0o700 })));
  await writeFile(join(tree, 'compose.yaml'), compose);
  if (overlay) await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify(overlay));
  const authority = { launcher, grantStore };
  const review: unknown = await reviewTrust({ tree }, authority);
  assert.ok(review && typeof review === 'object' && 'reviewId' in review && typeof review.reviewId === 'string');
  const { reviewId } = review;
  await enrollTrust({ tree }, authority, reviewId);
  const daemon = await recordingDaemon(t, base, volumes);
  const engine = dockerBackend(daemon.socket);
  let sent;
  let journal: Journal;
  try {
    const started: unknown = await superviseRun({ tree }, authority, { store, engine }, async ({ plan, run }) => {
      const workloads = plan.workloads.filter(({ active, run: runner }) => active && runner === 'container');
      const values = runtimeValues(plan, new Map(workloads.map((workload) => [workload.id, workload])), new Map());
      const containers = containerLauncher(run, engine, values, undefined, undefined, undefined);
      await containers.prepare(workloads);
      for (const workload of workloads) await containers.start(workload, workloadHealth(workload, values));
    });
    assert.ok(started && typeof started === 'object' && 'record' in started && isJournal(started.record));
    journal = started.record;
    sent = structuredClone(daemon.requests);
    const stopped: unknown = await downRun({ store, tree, id: journal.id, engine });
    assert.ok(stopped && typeof stopped === 'object' && 'issues' in stopped);
    assert.deepEqual(stopped.issues, []);
    assert.equal(daemon.objects.size, 0);
  } finally {
    engine.close();
  }
  return { requests: normalize(daemon.requests), sent, journal };
}

void test('the Docker adapter sends the same requests as before engines were asked for neutral resources', async (t) => {
  const recorded: Record<string, Request[]> = {};
  for (const [name, plan] of Object.entries(plans)) recorded[name] = (await record(t, plan)).requests;
  if (process.env['SBX_RECORD_DOCKER_REQUESTS'] === '1') {
    await writeFile(golden, JSON.stringify(recorded, null, 2) + '\n');
    return t.skip('recorded the golden requests');
  }
  const expected = await snapshots();
  assert.deepEqual(Object.keys(recorded), Object.keys(expected));
  for (const [name, requests] of Object.entries(recorded)) {
    const creates = requests.filter(({ method, path }) => method === 'POST' && path.includes('/create'));
    assert.ok(creates.length >= 2, name);
    // Field order is compared too: the bodies are identical byte for byte once the run's IDs are named.
    assert.equal(JSON.stringify(requests, null, 2), JSON.stringify(expected[name], null, 2), name);
  }
  const bodies = JSON.stringify(expected['press']);
  for (const field of ['Entrypoint', 'StartInterval', 'NoCopy', '7401/udp', 'Aliases', '/var/cache/press']) {
    assert.ok(bodies.includes(field), `the golden plans reach ${field}`);
  }
});

const creates = (requests: Request[]) => requests.filter(({ method, path }) => method === 'POST' && path.includes('/create'));
const sha256 = (value: unknown) => ({ sha256: createHash('sha256').update(JSON.stringify(value)).digest('hex') });

void test('the journal holds each Docker intent as it was sent, with run values kept as digests', async (t) => {
  const { sent, journal } = await record(t, plans.press);
  const made = creates(sent);
  assert.deepEqual(journal.resources.map(({ kind, intent }) => [kind, intent.engine, intent.kind]),
    made.map(({ path }) => path.split('/')[2] ?? '').map((group) => (group === 'containers'
      ? ['container', 'docker', 'workload'] : [group.slice(0, -1), 'docker', group.slice(0, -1)])));
  for (const [index, { path, body }] of made.entries()) {
    const resource = journal.resources[index];
    assert.ok(resource && body);
    const { name, intent } = resource;
    assert.ok(path.endsWith(name) || body.Name === name, name);
    // What a reviewer reads in the journal is what the daemon received, field for field.
    const sealed = Object.fromEntries(['Cmd', 'Entrypoint', 'Env', 'Healthcheck'].filter((key) => key in body)
      .map((key) => [key, sha256(Reflect.get(body, key))]));
    assert.deepEqual(intent.body, intent.kind === 'workload' ? { ...body, ...sealed } : body, name);
  }
  const text = JSON.stringify(journal);
  const key = /LEDGER_KEY=([a-f0-9]{32})/.exec(JSON.stringify(sent))?.[1];
  assert.ok(key);
  for (const value of [key, 'INK=black', 'waxed', 'tini']) assert.ok(!text.includes(value), value);
  for (const structure of ['"NetworkMode"', '"Mounts"', '"PortBindings"', '"HostIp":"127.0.0.1"', 'io.sandbox.run']) {
    assert.ok(text.includes(structure), structure);
  }
});

void test('Docker engine options add only the fields they name to the same requests', async (t) => {
  const overlay = { apiVersion: 'sandbox/v1alpha1', services: { lamp: { engineOptions: {
    docker: { memory: '512m', cpus: 2, tmpfs: { '/tmp': { size: '8m' } }, platform: 'linux/arm64', user: '1000', stopSignal: 'SIGINT' },
    kubernetes: { resources: { cpu: '500m' } },
  } } } };
  const { requests } = await record(t, { ...plans.lamp, overlay });
  const expected = (await snapshots())['lamp'];
  assert.ok(expected);
  const container = expected.find(({ path }) => path.includes('/containers/create'));
  assert.ok(container?.body?.HostConfig);
  container.path += '&platform=linux/arm64';
  Object.assign(container.body.HostConfig, { Memory: 536870912, NanoCpus: 2e9, Tmpfs: { '/tmp': 'size=8388608' } });
  Object.assign(container.body, { User: '1000', StopSignal: 'SIGINT' });
  assert.deepEqual(requests, expected);
});

void test('Docker reports null Ports for a started workload with no exposed or published ports', async (t) => {
  await record(t, { compose: 'services:\n  worker: {image: "example.invalid/worker:1"}\n', volumes: {} });
});

void test('Docker rejects malformed port entries without treating them as zero publications', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-ports-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const daemon = await recordingDaemon(t, base);
  const engine = dockerBackend(daemon.socket);
  t.after(() => engine.close());
  const id = hex('worker');
  const labels = { 'io.sandbox.run': 'fixture' };
  const item: Item = { group: 'containers', labels, body: { HostConfig: { PortBindings: {} } } };
  daemon.objects.set(id, item);
  for (const entry of [null, { PublicPort: '8080', PrivatePort: 80, Type: 'tcp', IP: '127.0.0.1' }]) {
    item.reportedPorts = [entry];
    await assert.rejects(engine.start(id, { id, labels }), { code: 'ENGINE_RESPONSE' });
  }
});

interface EngineReply { status: number; value: object | string }
async function responseFixture(t: TestContext) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-replies-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const socket = join(base, 's');
  const routes = new Map<string, EngineReply>();
  const deletes: string[] = [];
  const calls: string[] = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://fixture.invalid');
    const path = url.pathname.slice('/v1.48'.length);
    calls.push(path);
    if (request.method === 'DELETE') deletes.push(path);
    if (disappear.has(path)) routes.set('/containers/json', { status: 200, value: [] });
    const reply = routes.get(path);
    request.resume();
    if (!reply) { response.writeHead(404).end(); return; }
    response.writeHead(reply.status);
    const { value } = reply;
    response.end(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value));
  });
  const id = hex('owned');
  const execId = hex('command');
  const expected = { id, labels: { owner: 'test' } };
  const disappear = new Set<string>();
  const stream = { bytes: Buffer.alloc(0), status: 101 };
  server.on('upgrade', (request, peer) => {
    if (request.url !== '/v1.48/exec/' + execId + '/start') { peer.destroy(); return; }
    if (stream.status !== 101) {
      peer.end('HTTP/1.1 ' + stream.status + ' Error\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    peer.on('error', error => {
      assert.ok('code' in error && (error.code === 'EPIPE' || error.code === 'ECONNRESET'));
    });
    peer.end(Buffer.concat([Buffer.from('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n'), stream.bytes]));
  });
  await new Promise<void>(resolve => server.listen(socket, resolve));
  let connections = 0;
  server.on('connection', () => { connections++; });
  const api = dockerBackend(socket);
  t.after(() => {
    api.close();
    server.close();
  });
  const respond = (path: string, value: EngineReply['value'], status = 200) => { routes.set(path, { value, status }); };
  respond('/containers/json', [{ Id: id, State: 'running', Labels: expected.labels, Ports: null }]);
  return { api, calls, deletes, respond, id, expected, execId, stream, disappear, connections: () => connections };
}

async function followFixture(t: TestContext, status = 200) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-follow-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const socket = join(base, 's');
  const id = hex('owned');
  const expected = { id, labels: { owner: 'test' } };
  const opened = Promise.withResolvers<ServerResponse>();
  const stream = { opened: opened.promise, url: '' };
  let connections = 0;
  const server = createServer((request, response) => {
    if (request.url?.includes('/logs?')) {
      stream.url = request.url;
      response.writeHead(status);
      response.flushHeaders();
      opened.resolve(response);
    } else response.end(JSON.stringify([{ Id: id, Labels: expected.labels, State: 'running' }]));
  });
  server.on('connection', () => { connections++; });
  await new Promise<void>(resolve => server.listen(socket, resolve));
  const api = dockerBackend(socket);
  t.after(() => {
    api.close();
    server.closeAllConnections();
    server.close();
  });
  return { api, id, expected, stream, connections: () => connections };
}

function frame(channel: number, text: string): Buffer {
  const data = Buffer.from(text);
  const header = Buffer.alloc(8);
  header[0] = channel;
  header.writeUInt32BE(data.length, 4);
  return Buffer.concat([header, data]);
}

void test('a queued request fails without reconnecting after an oversized Docker response', { timeout: 15000 }, async t => {
  const { api, respond, id, calls, connections } = await responseFixture(t);
  respond('/containers/json', Buffer.alloc(2 * 1024 * 1024 + 1));
  const oversized = api.inspect('container', id);
  const queued = api.inspect('container', id);
  await Promise.all([
    assert.rejects(oversized, { code: 'ENGINE_RESPONSE' }),
    assert.rejects(queued, { code: 'ENGINE_UNAVAILABLE' }),
    assert.rejects(api.inspect('container', id), { code: 'ENGINE_UNAVAILABLE' }),
  ]);
  await assert.rejects(api.inspect('container', id), { code: 'ENGINE_UNAVAILABLE' });
  assert.equal(connections(), 1);
  assert.deepEqual(calls, ['/containers/json']);
});

void test('Docker reads framed logs and refuses inconsistent state or a replacement identity', async t => {
  const { api, respond, id, expected } = await responseFixture(t);
  const logPath = '/containers/' + id + '/logs';
  for (const [body, output] of [
    ['', ''], ['plain', 'plain'], ['unframed logs', 'unframed logs'],
    [Buffer.concat([frame(1, 'hello '), frame(2, '世界')]), 'hello 世界'],
  ] as const) {
    respond(logPath, body);
    assert.equal(await api.logs(id, expected), output);
  }
  const path = '/containers/' + id + '/json';
  const details = { Id: id, Config: { Labels: expected.labels }, State: { Running: true, ExitCode: 0 } };
  assert.equal(await api.state(id, expected), null);
  respond(path, details);
  assert.deepEqual(await api.state(id, expected), { running: true, exitCode: 0, health: undefined });
  respond(path, { ...details, State: { ...details.State, Health: { Status: 'healthy' } } });
  assert.equal((await api.state(id, expected))?.health, 'healthy');
  for (const invalid of [{ Running: 'true' }, { ExitCode: '0' }, { Health: { Status: 1 } }]) {
    respond(path, { ...details, State: { ...details.State, ...invalid } });
    await assert.rejects(api.state(id, expected), { code: 'ENGINE_RESPONSE' });
  }
  for (const mismatch of [{ Id: hex('other') }, { State: null }, { Config: { Labels: {} } }]) {
    respond(path, { ...details, ...mismatch });
    await assert.rejects(api.state(id, expected), { code: 'OWNERSHIP_MISMATCH' });
  }
  respond('/containers/json', []);
  assert.equal(await api.state(id, expected), null);
  assert.equal(await api.logs(id, expected), '');
  await assert.rejects(api.start(id, expected), { code: 'OWNERSHIP_MISMATCH' });
  await assert.rejects(api.exec(id, expected, ['true']), { code: 'OWNERSHIP_MISMATCH' });
});

void test('Docker follows exact output on its own connection while other calls are answered', async t => {
  const { api, id, expected, stream, connections } = await followFixture(t);
  const seen: [string, string][] = [];
  const stop = new AbortController();
  const following = api.follow(id, expected, { signal: stop.signal, live: true, since: 7 }, (name, chunk) => { seen.push([name, chunk.toString('hex')]); });
  const response = await stream.opened;
  assert.match(stream.url, /follow=1&since=7$/);
  // A header and a body in pieces, and bytes that are not text.
  const bytes = Buffer.concat([frame(1, 'ab'), frame(2, 'c')]);
  for (const byte of bytes) response.write(Buffer.from([byte]));
  const raw = frame(1, 'xy');
  raw[8] = 0xff;
  response.write(raw);
  while (Buffer.from(seen.map(([, hex]) => hex).join(''), 'hex').length < 5) await delay(5);
  assert.equal((await api.inspect('container', id))?.id, id);
  assert.equal(connections(), 2);
  const text = (name: string) => seen.filter(([from]) => from === name).map(([, hex]) => hex).join('');
  assert.deepEqual([text('stdout'), text('stderr')], ['6162ff79', '63']);
  stop.abort();
  await assert.rejects(following, { code: 'ENGINE_UNAVAILABLE' });
});

void test('a followed stream ends with its container and refuses a broken frame', async t => {
  for (const [body, code] of [[frame(1, 'done'), undefined], [frame(1, 'cut').subarray(0, 9), 'ENGINE_RESPONSE'],
    [Buffer.from('not framed at all'), 'ENGINE_RESPONSE']] as const) {
    const { api, id, expected, stream } = await followFixture(t);
    const following = api.follow(id, expected, { signal: AbortSignal.timeout(5_000), live: true }, () => {});
    void stream.opened.then((response) => response.end(body));
    await (code ? assert.rejects(following, { code }) : following);
  }
});

void test('following reports a refusal and a lost engine, and has nothing to say about a container that is gone', async t => {
  const refused = await followFixture(t, 409);
  const options = { signal: AbortSignal.timeout(5_000), live: false };
  await assert.rejects(refused.api.follow(refused.id, refused.expected, options, () => {}), { code: 'ENGINE_OPERATION' });
  const lost = await followFixture(t);
  const following = lost.api.follow(lost.id, lost.expected, options, () => {});
  void lost.stream.opened.then((response) => response.destroy());
  await assert.rejects(following, { code: 'ENGINE_UNAVAILABLE' });
  const gone = hex('gone');
  await lost.api.follow(gone, { ...lost.expected, id: gone }, options, () => assert.fail('unexpected output'));
});

void test('a container is measured only while it runs, and against the memory of the machine', async t => {
  const { api, respond, id, expected, calls } = await responseFixture(t);
  const listed = (State: string) => respond('/containers/json', [{ Id: id, Labels: expected.labels, State }]);
  const stats = '/containers/' + id + '/stats';
  listed('exited');
  assert.equal(await api.usage(id, expected), null);
  assert.deepEqual(calls, ['/containers/json']);
  listed('running');
  respond('/info', { MemTotal: 1_000 });
  respond(stats, { read: '2026-12-22T20:29:24Z', memory_stats: { usage: 10, limit: 1_000 } });
  const used = await api.usage(id, expected);
  assert.deepEqual([used?.memoryBytes, used?.memoryLimitBytes, used?.cpuSeconds], [10, 'none', 'unavailable']);
  // It ended after it was listed.
  respond(stats, {}, 409);
  assert.equal(await api.usage(id, expected), null);
  assert.equal(calls.filter((path) => path === '/info').length, 1);
  await assert.rejects(api.usage(id, { ...expected, labels: { owner: 'other' } }), { code: 'OWNERSHIP_MISMATCH' });
});

void test('Docker validates local image metadata, filters labels and classifies failed responses', async t => {
  const { api, respond, id, expected } = await responseFixture(t);
  const info = { ID: id, ServerVersion: '28.1', OSType: 'linux', OperatingSystem: 'Docker Desktop' };
  for (const change of [{ ID: '' }, { OSType: 'other' }, { ServerVersion: '27.1' }, { ServerVersion: 'invalid' }]) {
    respond('/info', { ...info, ...change });
    await assert.rejects(api.identify(), { code: 'ENGINE_UNSUPPORTED' });
  }
  respond('/info', info);
  assert.equal(await api.identify(), 'docker:' + id);
  respond('/images/json', [{ RepoTags: ['ok:1', '<none>:<none>', null] }, { RepoTags: null }]);
  assert.deepEqual(await api.images(), ['ok:1']);
  await assert.rejects(api.image('absent'), { code: 'IMAGE_NOT_LOCAL' });
  for (const invalid of [{ Id: id, Os: 'linux' }, { Id: 'sha256:' + id, Os: 'other' }]) {
    respond('/images/bad/json', invalid);
    await assert.rejects(api.image('bad'), { code: 'ENGINE_RESPONSE' });
  }
  for (const data of ['{', {}]) {
    respond('/images/json', data);
    await assert.rejects(api.images(), { code: 'ENGINE_RESPONSE' });
  }
  for (const status of [403, 500]) {
    respond('/images/json', {}, status);
    await assert.rejects(api.images(), { code: 'ENGINE_OPERATION', refused: status < 500 });
  }
  respond('/containers/json', [{ Id: id, Labels: { ...expected.labels, extra: 1 } }, { Id: hex('other'), Labels: {} }]);
  assert.deepEqual(await api.find('container', expected.labels), [expected]);
  await assert.rejects(api.find('network', {}), { code: 'ENGINE_RESPONSE' });
  await assert.rejects(api.inspect('container', id.slice(0, 12)), { code: 'OWNERSHIP_MISMATCH' });
  respond('/volumes', { Volumes: null });
  assert.deepEqual(await api.find('volume', expected.labels), []);
  respond('/volumes', { Volumes: {} });
  await assert.rejects(api.find('volume', expected.labels), { code: 'ENGINE_RESPONSE' });
});

void test('Docker exec validates stream framing, completion identity and cancellation', async t => {
  const { api, calls, respond, id, expected, execId, stream } = await responseFixture(t);
  const execute = () => api.exec(id, expected, ['true']);
  const start = '/containers/' + id + '/exec';
  await assert.rejects(api.exec(id, expected, ['true'], { signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.ok(!calls.includes(start));
  respond(start, { Id: 'short' }, 201);
  await assert.rejects(execute(), { code: 'ENGINE_RESPONSE' });
  respond(start, { Id: execId }, 201);
  const path = '/exec/' + execId + '/json';
  const result = { ID: execId, ContainerID: id, Running: false, ExitCode: 7 };
  respond(path, result);
  stream.bytes = Buffer.concat([frame(1, 'out'), frame(2, 'err'), frame(3, '!')]);
  assert.deepEqual(await execute(), { code: 7, stdout: 'out', stderr: 'err!' });
  for (const bytes of [Buffer.alloc(7), frame(8, ''), frame(1, 'test').subarray(0, 9)]) {
    stream.bytes = Buffer.from(bytes);
    await assert.rejects(execute(), { code: 'ENGINE_RESPONSE' });
  }
  stream.bytes = Buffer.alloc(0);
  for (const change of [{ ID: id }, { ContainerID: execId }, { Running: 0 }, { ExitCode: 1.1 }]) {
    respond(path, { ...result, ...change });
    await assert.rejects(execute(), { code: 'ENGINE_RESPONSE' });
  }
  stream.status = 500;
  await assert.rejects(execute(), { code: 'ENGINE_EXEC_START' });
  stream.status = 409;
  await assert.rejects(execute(), { code: 'ENGINE_OPERATION' });
});

void test('a removed volume that reappears without its marks cannot be deleted by retrying cleanup', async t => {
  const { api, respond, deletes } = await responseFixture(t);
  const id = 'workbench-run-' + 'a'.repeat(36) + '-' + 'b'.repeat(36);
  const path = '/volumes/' + id;
  const expected = { id, stamp: 'initial', labels: { owner: 'fixture' } };
  await api.remove('volume', id, expected);
  const volume = { Name: id, CreatedAt: expected.stamp, Labels: expected.labels };
  for (const change of [{ Labels: {} }, { Labels: null }, { CreatedAt: 'new' }, { Name: id.replace(/b$/, 'c') }]) {
    respond(path, { ...volume, ...change });
    await assert.rejects(api.remove('volume', id, expected), { code: 'OWNERSHIP_MISMATCH' });
  }
  for (const change of [{ Name: '' }, { CreatedAt: '' }, { CreatedAt: 1 }]) {
    respond(path, { ...volume, ...change });
    await assert.rejects(api.remove('volume', id, expected), { code: 'ENGINE_RESPONSE' });
  }
  assert.deepEqual(deletes, []);
});

void test('Docker rejects ambiguous local volume creation and invalid daemon replies', async t => {
  const { api, respond, id, expected, deletes } = await responseFixture(t);
  const name = 'workbench-run-' + 'a'.repeat(36) + '-' + 'b'.repeat(36);
  const [intent] = await api.plan([{ kind: 'volume', name, marks: expected.labels }]);
  assert.ok(intent);
  for (const patch of [{ Name: 'another' }, { Driver: 'other' }, { CreatedAt: null }, { CreatedAt: '' }]) {
    respond('/volumes/create', { Name: name, Driver: 'local', CreatedAt: 'today', ...patch }, 201);
    await assert.rejects(api.create(intent), { code: 'ENGINE_RESPONSE' });
  }
  respond('/containers/json', {});
  await assert.rejects(api.inspect('container', id), { code: 'ENGINE_RESPONSE' });
  const privatePort = { PrivatePort: 80, Type: 'tcp' };
  respond('/containers/' + id + '/start', '', 204);
  for (const ports of [[privatePort], [{ ...privatePort, PublicPort: 7777 }]]) {
    respond('/containers/json', [{ Id: id, State: 'running', Labels: expected.labels, Ports: ports }]);
    if ('PublicPort' in (ports[0] ?? {})) await assert.rejects(api.start(id, expected), { code: 'ENGINE_RESPONSE' });
    else assert.deepEqual(await api.start(id, expected), []);
  }
  assert.deepEqual(deletes, []);
});

void test('Docker reconfirms a container after start and stop and refuses oversized exec output', async t => {
  const { api, calls, deletes, respond, id, expected, execId, stream, disappear } = await responseFixture(t);
  const prefix = '/containers/' + id;
  respond(prefix + '/exec', { Id: execId }, 201);
  stream.bytes = Buffer.alloc(2 * 1024 * 1024 + 1);
  await assert.rejects(api.exec(id, expected, ['true']), { code: 'ENGINE_RESPONSE' });
  assert.equal(calls.includes('/exec/' + execId + '/json'), false);
  for (const action of ['start', 'stop']) {
    respond('/containers/json', [{ Id: id, State: 'running', Labels: expected.labels, Ports: [] }]);
    const path = prefix + '/' + action;
    respond(path, '', 204);
    disappear.add(path);
    if (action === 'start') await assert.rejects(api.start(id, expected), { code: 'ENGINE_RESPONSE' });
    else await api.remove('container', id, expected);
    assert.deepEqual(calls.slice(-3), ['/containers/json', path, '/containers/json']);
  }
  assert.deepEqual(deletes, []);
});
