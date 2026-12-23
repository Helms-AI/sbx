import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, realpath, writeFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { newIdentity } from '../src/domain/identity.ts';
import type { Workload } from '../src/plan/contracts.ts';
import { compilePlan } from '../src/plan/compiler.ts';
import type { Run } from '../src/run/controller.ts';
import type { Values } from '../src/run/values.ts';
import type { Publication } from '../src/run/docker-contracts.ts';
import { containerLauncher, launchContainers, validateContainer, type Engine } from '../src/run/containers.ts';
import { RunError } from '../src/run/errors.ts';

const location = { file: 'compose.yaml' };
const unsupported = { code: 'RUN_UNSUPPORTED' };
const publication = { target: 80, protocol: 'tcp', host: '127.0.0.1', port: 41000 };
const port: Workload['ports'][number] = {
  target: 80,
  protocol: 'tcp',
  bind: '127.0.0.1',
  published: 'auto',
  location,
};
function app(changes: Partial<Workload> = {}): Workload {
  return {
    id: 'api',
    run: 'container',
    role: 'long-running',
    image: 'app:1',
    location,
    rule: undefined,
    reason: undefined,
    replacement: undefined,
    dependencies: [],
    ports: [port],
    storage: [],
    environment: [],
    replaced: [],
    origin: 'compose',
    references: [],
    active: true,
    ...changes,
  };
}
const required = <T,>(value: T | null | undefined): T => { assert.ok(value); return value; };
const unexpected = (): never => assert.fail('unexpected runtime operation');
const values: Values = {
  value: unexpected,
  argv: () => undefined,
  environment: () => ({}),
  identities: {},
  secrets: [],
};
type Creation = Parameters<Run['create']>;
function fixture(publications: Publication[] = [publication], volumes: string[] = [], features: string[] = []) {
  const calls: Creation[] = [];
  const images: string[] = [];
  const engine: Engine = {
    type: 'test',
    capabilities: () => features,
    image: async (ref) => {
      images.push(ref);
      return { id: 'image1', volumes };
    },
  };
  const run: Run = {
    id: newIdentity('run'),
    generation: newIdentity('generation'),
    expiresAt: null,
    emit: unexpected,
    logPath: '',
    workPath: '',
    saveIdentities: unexpected,
    stopRequested: unexpected,
    extend: unexpected,
    update: unexpected,
    inspectResource: unexpected,
    resources: unexpected,
    pinEngine: async () => {},
    attachVolume: unexpected,
    create: async (...args) => {
      calls.push(args);
      return args[0] + '-' + args[1];
    },
    startContainer: async () => publications,
    recordProcess: unexpected,
    retireProcess: unexpected,
  };
  return { run, engine, calls, images };
}

void test('container preparation pins the engine and reports exactly which step failed', async () => {
  const { run, engine, calls } = fixture();
  const launcher = containerLauncher(run, engine, values);
  run.pinEngine = async () => {
    throw new RunError('ENGINE_UNAVAILABLE', 'offline');
  };
  await launcher.prepare([]);
  await assert.rejects(launcher.prepare([app()]), { code: 'ENGINE_UNAVAILABLE', step: 'engine' });
  run.pinEngine = async () => {};
  engine.image = async () => {
    throw new RunError('IMAGE_NOT_LOCAL', 'missing');
  };
  await assert.rejects(launcher.prepare([app()]), { code: 'IMAGE_NOT_LOCAL', step: 'api' });
  const empty = app();
  delete empty.image;
  await assert.rejects(launcher.prepare([empty]), unsupported);
  await assert.rejects(launcher.start(app()), { code: 'IMAGE_NOT_LOCAL' });
  assert.throws(() => launcher.restore('api', []), { code: 'ENGINE_PUBLICATION' });
  assert.deepEqual(calls, []);
});

void test('invalid commands and endpoint shapes fail before publication', async () => {
  const { run, engine, calls } = fixture();
  const launcher = containerLauncher(run, engine, values);
  await launcher.prepare([app()]);
  for (const target of [0, 65536, 1.5, '80-82']) {
    const row = app({ ports: [{ ...port, target }] });
    assert.throws(() => validateContainer(row), unsupported);
    await assert.rejects(launcher.start(row), unsupported);
  }
  for (const bad of [
    { ...port, protocol: 'sctp' },
    { ...port, bind: '0.0.0.0' },
  ]) {
    assert.throws(() => validateContainer(app({ ports: [bad] })), unsupported);
    await assert.rejects(launcher.start(app({ ports: [bad] })), unsupported);
  }
  for (const row of [app({ ports: [port, port] }), app({ argv: ['a\0b'] }), app({ entrypoint: ['a\0b'] })])
    assert.throws(() => validateContainer(row), unsupported);
  assert.ok(!calls.some(([kind]) => kind === 'container'));
});

void test('with a machine for each container, every request names its machine and the other ones', async () => {
  const capabilities = ['vm-per-container', 'scoped-volumes'];
  const storage: Workload['storage'] = [{ kind: 'volume', source: 'data', target: '/data', lifetime: 'run', location }];
  const { run, engine, calls } = fixture([publication], ['/cache'], capabilities);
  const launcher = containerLauncher(run, engine, values, undefined, undefined, undefined, undefined, 'vm-per-container');
  const [api, store] = [app({ networkAliases: ['web'] }), app({ id: 'store', storage })];
  await launcher.prepare([api, store]);
  await launcher.start(api);
  await launcher.start(store);
  const requests = (kind: string) => calls.filter(([made]) => made === kind).map(([, , request]) => request);
  const [network] = requests('network');
  assert.ok(network && 'members' in network);
  assert.deepEqual([network.isolation, network.members?.length], ['vm-per-container', 2]);
  const id = 'network-private';
  assert.deepEqual(requests('volume'), [0, 1, 1].map((machine) => ({ network: { id, machine } })));
  assert.deepEqual(requests('container').map((request) => request && 'network' in request ? request.network : undefined), [
    { id, machine: 0, aliases: ['api', 'web'], peers: [{ machine: 1, aliases: ['store'] }] },
    { id, machine: 1, aliases: ['store'], peers: [{ machine: 0, aliases: ['api', 'web'] }] },
  ]);
});

void test('endpoint reconciliation checks host, target, protocol, cardinality and port range', async () => {
  const wrong = [
    { host: '0.0.0.0' },
    { target: 81 },
    { protocol: 'udp' },
    { port: 1.5 },
    { port: 0 },
    { port: 65536 },
  ];
  for (const rows of [[], [publication, publication], ...wrong.map((change) => [{ ...publication, ...change }])]) {
    const { run, engine } = fixture(rows);
    const launcher = containerLauncher(run, engine, values);
    await launcher.prepare([app()]);
    await assert.rejects(launcher.start(app()), { code: 'ENGINE_PUBLICATION' });
  }
  const { run, engine } = fixture([], [], ['forward']);
  const launcher = containerLauncher(run, engine, values);
  await launcher.prepare([app()]);
  await assert.rejects(launcher.start(app()), /needs sbx to forward/);
});

void test('network-scoped volume reuse is distinct from anonymous image volumes', async () => {
  const { run, engine, calls, images } = fixture([], ['/cache', '/data'], ['scoped-volumes']);
  const launcher = containerLauncher(run, engine, values);
  const first = app({
    ports: [],
    storage: [
      {
        kind: 'volume',
        source: 'shared',
        target: '/data',
        lifetime: 'run',
        location,
        readOnly: true,
        noCopy: true,
      },
    ],
  });
  const second = { ...first, id: 'worker' };
  await launcher.prepare([first, second]);
  await launcher.start(first);
  await launcher.start(second);
  assert.deepEqual(images, ['app:1']);
  assert.deepEqual(
    calls.filter(([k]) => k === 'volume').map(([, id, req]) => [id, req]),
    ['shared', 'api:/cache', 'worker:/cache'].map((id) => [id, { network: { id: 'network-private' } }]),
  );
  for (const [kind, id, request] of calls)
    if (kind === 'container') {
      assert.deepEqual(request.mounts, [
        { volume: 'volume-shared', target: '/data', readOnly: true, noCopy: true },
        { volume: 'volume-' + id + ':/cache', target: '/cache' },
      ]);
    }
  for (const target of ['bad', '/', '/a/../b', '/a/', '/a\nb']) {
    const f = fixture([], [target]);
    const bad = containerLauncher(f.run, f.engine, values);
    await bad.prepare([app()]);
    await assert.rejects(bad.start(app()), unsupported);
    assert.equal(f.calls.length, 1);
  }
});

void test('mount grants are checked at launch and require an unchanged directory', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sbx-mount-launch-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'file'),
    alias = join(root, 'alias');
  await writeFile(file, '');
  await symlink(root, alias);
  const row = app({ mount: { kind: 'tree', path: '.', target: '/app', readOnly: true, location } });
  const { run, engine, calls } = fixture();
  const granted = new Map<string, { source: string; target: string }>();
  const launcher = containerLauncher(run, engine, values, undefined, granted);
  await launcher.prepare([row]);
  await assert.rejects(launcher.start(row), { code: 'TRUST_MOUNT' });
  granted.set('api', { source: root, target: '/app' });
  await assert.rejects(launcher.start(row), unsupported);
  engine.capabilities = () => ['mount'];
  for (const source of [file, alias, join(root, 'missing')]) {
    granted.set('api', { source, target: '/app' });
    await assert.rejects(launcher.start(row), { code: 'TRUST_MOUNT' });
  }
  assert.equal(calls.length, 1);
  granted.set('api', { source: root, target: '/app' });
  await launcher.start(row);
  const last = calls.at(-1);
  assert.ok(last?.[0] === 'container');
  assert.deepEqual(last[2].mount, granted.get('api'));
});

void test('compatibility launcher visits shared dependencies once and rejects unmet lifecycle conditions', async (t) => {
  const tree = await realpath(await mkdtemp(join(tmpdir(), 'sbx-deps-')));
  t.after(() => rm(tree, { recursive: true, force: true }));
  await writeFile(
    join(tree, 'compose.yaml'),
    JSON.stringify({ services: { api: { image: 'app:1', depends_on: ['db'] }, db: { image: 'app:1' } } }),
  );
  const plan = await compilePlan({ tree });
  const { run, engine, calls } = fixture([]);
  assert.deepEqual(await launchContainers(plan, run, engine), { publications: [] });
  assert.deepEqual(
    calls.filter(([k]) => k === 'container').map(([, name]) => name),
    ['db', 'api'],
  );
  // The mode of the plan is kept, and an engine without it is refused before it is asked for anything.
  required(plan.capabilities.network).isolation = 'vm-per-container';
  const made = calls.length;
  await assert.rejects(launchContainers(plan, run, engine), { code: 'PROVIDER_CAPABILITY' });
  assert.equal(calls.length, made);
  engine.capabilities = () => ['vm-per-container'];
  await launchContainers(plan, run, engine);
  assert.deepEqual(calls.slice(made).map(([kind, , request]) => [kind, request && 'isolation' in request]), [['network', true], ['container', false], ['container', false]]);
  const api = plan.workloads.find((row) => row.id === 'api');
  assert.ok(api);
  const edge = api.dependencies[0];
  assert.ok(edge);
  edge.condition = 'healthy';
  await assert.rejects(launchContainers(plan, run, engine), unsupported);
  api.run = 'native';
  await assert.rejects(launchContainers(plan, run, engine), unsupported);
});
