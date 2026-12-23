import test from 'node:test';
import { declare, runCheck, runSuite } from '../src/conformance/harness.ts';
import assert from 'node:assert/strict';
import type { Engine, Native } from '../src/conformance/runtime-contracts.ts';
import { shape } from '../src/conformance/runtime.ts';
import { readFileSync } from 'node:fs';
import { checkRunners } from '../src/checks/index.ts';
import { imageSources } from '../src/images/index.ts';
import { recipeProviders } from '../src/recipes/index.ts';
import { evidenceSources } from '../src/run/ownership.ts';
import { runtimeProviders } from '../src/run/providers.ts';
import { secretSources } from '../src/secrets/index.ts';
import { seeders } from '../src/seed/index.ts';
import { stores } from '../src/store/index.ts';
import { checkConformance, commandCases, httpCases } from './conformance/checks.ts';
import { evidenceConformance } from './conformance/evidence.ts';
import { FakeEngine } from './conformance/fakes.ts';
import { imageConformance } from './conformance/images.ts';
import { recipeConformance } from './conformance/recipes.ts';
import { runtimeConformance } from './conformance/runtime.ts';
import { secretConformance } from './conformance/secrets.ts';
import { postgresDialect, seederConformance } from './conformance/seeder.ts';
import { sourceConformance } from './conformance/source.ts';
import { storeConformance, storeMethods } from './conformance/store.ts';

// Registry entries are checked before the suites exercise each port.
type Recipes = Parameters<typeof recipeConformance>[1]['provider'];
type Secrets = Parameters<typeof secretConformance>[1]['source'];
type Store = Parameters<typeof storeConformance>[1]['provider'];
function recipeProvider(type: string): Recipes {
  const provider = recipeProviders.get(type);
  function valid(value: object): value is Recipes { return 'recipes' in value && typeof value.recipes === 'function'; }
  assert.ok(valid(provider));
  return provider;
}
function secretProvider(type: string): Secrets {
  const provider = secretSources.get(type);
  function valid(value: object): value is Secrets { return 'open' in value && typeof value.open === 'function'; }
  assert.ok(valid(provider));
  return provider;
}
function storeProvider(type: string): Store {
  const provider = stores.get(type);
  function valid(value: object): value is Store {
    return storeMethods.every(method => typeof Reflect.get(value, method) === 'function');
  }
  assert.ok(valid(provider));
  return provider;
}

function engine(runtime: unknown): Engine {
  function valid(value: unknown): value is Engine {
    if (!value || typeof value !== 'object' || !('type' in value) || typeof value.type !== 'string' ||
        !('capabilities' in value) || typeof value.capabilities !== 'function') return false;
    return ['identify', 'plan', 'create', 'inspect', 'remove'].every(method => typeof Reflect.get(value, method) === 'function');
  }
  assert.ok(valid(runtime));
  shape(runtime, 'container');
  return runtime;
}
function native(): Native {
  const runtime = runtimeProviders.get('native').open();
  function valid(value: object): value is Native {
    return ['start', 'inspect', 'stop', 'forget', 'capabilities'].every(method => typeof Reflect.get(value, method) === 'function');
  }
  assert.ok(valid(runtime));
  shape(runtime, 'native');
  return runtime;
}

function requiredSetting(key: string): string {
  const value = process.env[key];
  if (!value) throw new Error('Missing ' + key);
  return value;
}

// Pulled from a registry, so only where a test may leave an image behind.
const pullable = process.env['CI'] === 'true' || process.env['SBX_TEST_PULL'] === '1'
  ? 'docker.io/library/hello-world@sha256:8c1bdbe92e92a6c632bd8ece95b3547a40c7607df1e44fd91f649a030a4abdd1' : undefined;

// Runtime port.
const fake = new FakeEngine();
runtimeConformance('fake engine', { open: () => engine(fake) });

// Needs a local Docker engine that holds busybox:1.37. SBX_TEST_DOCKER_SOCKET selects its socket.
runtimeConformance('docker', {
  skip: process.env['SBX_TEST_DOCKER'] !== '1' && 'set SBX_TEST_DOCKER=1 to use a local Docker engine',
  open: () => engine(runtimeProviders.get('docker').open(process.env['SBX_TEST_DOCKER_SOCKET'] ? { socket: process.env['SBX_TEST_DOCKER_SOCKET'] } : {})),
  image: 'busybox:1.37',
  listener: { command: ['httpd', '-f', '-p', '8093'], port: 8093 },
  streams: true,
  // Some development machines, such as nested ones, have no memory accounting. The CI machines do.
  measures: process.env['CI'] === 'true',
  pullable,
  engineOptions: { memory: '64m', pidsLimit: 64, tmpfs: { '/scratch-tmp': { size: '1m' } }, stopSignal: 'SIGTERM' },
  unsafeOptions: [
    { privileged: true }, { networkMode: 'host' }, { pid: 'host' }, { ipc: 'host' }, { capAdd: ['SYS_ADMIN'] },
    { binds: ['/:/host'] }, { devices: ['/dev/kmsg'] }, { ports: ['0.0.0.0:8093:8093'] }, { labels: { 'io.sandbox.run': 'x' } },
  ],
  timeout: 180_000,
});

// Needs a local Podman service, 6.2 or newer, that holds busybox:1.37. Run it on Linux, beside the service.
runtimeConformance('podman', {
  skip: process.env['SBX_TEST_PODMAN'] !== '1' && 'set SBX_TEST_PODMAN=1 and SBX_TEST_PODMAN_SOCKET to use a local Podman service',
  open: () => engine(runtimeProviders.get('podman').open({ socket: requiredSetting('SBX_TEST_PODMAN_SOCKET') })),
  image: 'busybox:1.37',
  listener: { command: ['httpd', '-f', '-p', '8093'], port: 8093 },
  streams: true,
  // Some development machines, such as nested ones, have no memory accounting. The CI machines do.
  measures: process.env['CI'] === 'true',
  pullable,
  engineOptions: { memory: '64m', ...(process.env['CI'] === 'true' && { cpus: 1 }), pidsLimit: 64, tmpfs: { '/scratch-tmp': { size: '1m' } }, stopSignal: 'SIGTERM' },
  unsafeOptions: [
    { privileged: true }, { networkMode: 'host' }, { pid: 'host' }, { ipc: 'host' }, { userns: 'keep-id' }, { capAdd: ['SYS_ADMIN'] },
    { binds: ['/:/host'] }, { devices: ['/dev/kmsg'] }, { ports: ['0.0.0.0:8093:8093'] }, { labels: { 'io.sandbox.run': 'x' } },
    { platform: 'linux/amd64' },
  ],
  timeout: 180_000,
});

// Needs a Mac with Apple silicon where Apple's container service runs and holds busybox:1.37 and the engine image
// (src/run/apple/intents.ts). SBX_TEST_CONTAINER is the absolute path of the command.
const openApple = () => engine(runtimeProviders.get('apple').open({ container: process.env['SBX_TEST_CONTAINER'] ?? '/usr/local/bin/container' }));
const appleOptions = {
  skip: process.env['SBX_TEST_APPLE'] !== '1' && 'set SBX_TEST_APPLE=1 to use Apple\'s container on this Mac',
  open: openApple,
  image: 'busybox:1.37',
  listener: { command: ['httpd', '-f', '-p', '8093'], port: 8093 },
  streams: true, measures: true, pullable,
  engineOptions: { memory: '64m', cpus: 1, pidsLimit: 64, tmpfs: { '/scratch-tmp': { size: '1m' } }, stopSignal: 'SIGTERM' },
  unsafeOptions: [
    { privileged: true }, { networkMode: 'host' }, { pid: 'host' }, { ipc: 'host' }, { capAdd: ['SYS_ADMIN'] },
    { binds: ['/:/host'] }, { devices: ['/dev/kmsg'] }, { ports: ['0.0.0.0:8093:8093'] }, { labels: { 'io.sandbox.run': 'x' } },
    { platform: 'linux/amd64' }, { virtualization: true }, { ssh: true },
  ],
  timeout: 600_000,
};
runtimeConformance('apple', appleOptions);
// The same checks with a machine for each container. The run network holds two, and the suite's objects are in the first.
const anyPort = (target: number) => ({ target, protocol: 'tcp', host: '127.0.0.1', port: 'auto' }) as const;
runtimeConformance('apple with a machine for each container', { ...appleOptions, timeout: 1_800_000, open: () => {
  const opened = openApple();
  const members = [{ endpoints: [1, 2, 3, 4].map(anyPort) }, { endpoints: [] }];
  const plan: typeof opened.plan = (requests) => opened.plan(requests.map((request) => {
    if (request.kind === 'network') return { ...request, isolation: 'vm-per-container', members };
    if (request.kind === 'volume') return { ...request, ...(request.network && { network: { ...request.network, machine: 0 } }) };
    return { ...request, ...(request.network && { network: { ...request.network, machine: 0, peers: [{ machine: 1, aliases: ['moth'] }] } }) };
  }));
  return { ...opened, plan };
} });

// Needs a local cluster that holds busybox:1.37 on its nodes, such as one made by kind. SBX_TEST_KUBECTL is the
// absolute path of kubectl, SBX_TEST_KUBE_CONTEXT the context, and SBX_TEST_KUBECONFIG an optional kubeconfig.
runtimeConformance('kubernetes', {
  skip: process.env['SBX_TEST_KUBERNETES'] !== '1' && 'set SBX_TEST_KUBERNETES=1 to use a local Kubernetes cluster',
  open: () => engine(runtimeProviders.get('kubernetes').open({
    kubectl: requiredSetting('SBX_TEST_KUBECTL'), context: requiredSetting('SBX_TEST_KUBE_CONTEXT'),
    ...(process.env['SBX_TEST_KUBECONFIG'] && { kubeconfig: process.env['SBX_TEST_KUBECONFIG'] }),
  })),
  image: 'busybox:1.37',
  engineOptions: { resources: { cpu: '100m', memory: '64Mi', limits: { memory: '96Mi' } } },
  unsafeOptions: [
    { privileged: true }, { hostNetwork: true }, { hostPID: true }, { hostIPC: true }, { hostPath: '/' },
    { hostPort: 8093 }, { capabilities: { add: ['SYS_ADMIN'] } }, { securityContext: { privileged: true } },
    { serviceAccountName: 'default' }, { nodeSelector: { 'kubernetes.io/hostname': 'x' } }, { runtimeClassName: 'x' },
    { labels: { 'io.sandbox.run': 'x' } }, { resources: { limits: { 'nvidia.com/gpu': '1' } } },
  ],
  timeout: 600_000,
});

runtimeConformance('native', { workloads: 'native', open: native });

// Source reader port.
type Reader = ReturnType<Parameters<typeof sourceConformance>[1]['load']>;
const sources = new URL('../src/sources/index.ts', import.meta.url).href;
const observatory = readFileSync(new URL('./fixtures/observatory/compose.yaml', import.meta.url), 'utf8');
const lamp = 'services:\n  lamp:\n    image: example.invalid/lamp\n';

sourceConformance('compose', {
  module: sources,
  load: (module) => {
    // Self-contained because the same function runs in the restricted reader process.
    function registered(value: object): value is { sourceReaders: { get(type: string): Reader } } {
      return 'sourceReaders' in value && !!value.sourceReaders && typeof value.sourceReaders === 'object' &&
        'get' in value.sourceReaders && typeof value.sourceReaders.get === 'function';
    }
    if (!registered(module)) throw new Error('Missing source reader registry');
    return module.sourceReaders.get('compose');
  },
  valid: [
    { name: 'a detected file', files: { 'compose.yaml': observatory }, request: {},
      check: ({ workloads, storage }) => {
        if (workloads.length !== 3 || storage.length !== 1) throw new Error('The fixture has three services and one volume.');
      } },
    { name: 'a declared file with an env_file', request: { path: 'stack/services.yaml' }, tripwires: ['stack/private.settings'],
      files: { 'stack/services.yaml': `services:
  sniffer:
    image: example.invalid/sensor
    env_file:
      - path: private.settings
        required: false
    environment: [INVENTED_TOKEN, 'SAMPLE=$INVENTED_TOKEN']
` } },
  ],
  malformed: [
    { name: 'a duplicate key', files: { 'compose.yaml': 'services: {}\nservices: {}\n' }, request: {}, code: 'INVALID_YAML' },
    { name: 'a recursive alias', request: {}, code: 'YAML_LIMIT',
      files: { 'compose.yaml': 'x-loop: &loop { <<: *loop }\nservices: {}\n' } },
    { name: 'a remote include', request: {}, code: 'UNSUPPORTED_COMPOSE',
      files: { 'compose.yaml': 'include: [https://example.invalid/base.yaml]\nservices: {}\n' } },
    { name: 'an unknown field', files: { 'compose.yaml': lamp + '    privileged: true\n' }, request: {}, code: 'UNSUPPORTED_COMPOSE' },
    { name: 'an oversized file', files: { 'compose.yaml': lamp + '#'.repeat(512 * 1024) }, request: {}, code: 'FILE_LIMIT' },
    { name: 'two candidate files', files: { 'compose.yaml': lamp, 'docker-compose.yml': lamp }, request: {}, code: 'COMPOSE_AMBIGUOUS' },
    { name: 'no file', files: {}, request: {}, code: 'COMPOSE_NOT_FOUND' },
    { name: 'a dotenv file', files: { '.env.yaml': lamp }, request: { path: '.env.yaml' }, code: 'UNSUPPORTED_COMPOSE' },
  ],
  escapes: [
    { name: 'a parent path', files: {}, outside: { 'outside.yaml': lamp }, request: { path: '../outside.yaml' } },
    { name: 'a symlinked file', files: {}, outside: { 'outside.yaml': lamp }, links: { 'escape.yaml': 'outside.yaml' },
      request: { path: 'escape.yaml' } },
    { name: 'a symlinked build context', outside: { 'elsewhere/Dockerfile': 'FROM scratch\n' }, links: { external: 'elsewhere' },
      files: { 'compose.yaml': 'services: { app: { build: ./external } }\n' }, request: {} },
  ],
});

sourceConformance('overlay', {
  module: sources,
  load: (module) => {
    // Self-contained because the same function runs in the restricted reader process.
    function registered(value: object): value is { sourceReaders: { get(type: string): Reader } } {
      return 'sourceReaders' in value && !!value.sourceReaders && typeof value.sourceReaders === 'object' &&
        'get' in value.sourceReaders && typeof value.sourceReaders.get === 'function';
    }
    if (!registered(module)) throw new Error('Missing source reader registry');
    return module.sourceReaders.get('overlay');
  },
  valid: [{ name: 'a self-contained overlay', request: { kind: 'overlay', configFile: 'sandbox.yaml' },
    files: { 'sandbox.yaml': 'apiVersion: sandbox/v1alpha1\nsource: {kind: overlay}\n' } }],
});

// Recipe port.
const recipe = (body: string) => 'apiVersion: recipe/v1alpha1\n' + body;
const plain = recipe('image: postgres\ngenerated: []\n');
const many = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) =>
  [`.sbx/recipes/r${String(i).padStart(2, '0')}.yaml`, recipe(`image: image${i}\ngenerated: []\n`)]));

recipeConformance('builtin', { provider: recipeProvider('builtin') });

recipeConformance('repo', {
  provider: recipeProvider('repo'),
  trees: [
    { name: 'no recipe directory', files: {}, count: 0 },
    { name: 'the most files a repo may hold', files: many(64), count: 64 },
    { name: 'a repo that shadows and adds', count: 4, files: {
      '.sbx/recipes/pg.yaml': plain,
      '.sbx/recipes/pg16.yaml': recipe('image: postgres\ntags: ["16"]\ngenerated:\n' +
        '  - {key: POSTGRES_PASSWORD, bytes: 32, encoding: base64url}\n'),
      '.sbx/recipes/a-queue.json': JSON.stringify({ apiVersion: 'recipe/v1alpha1', image: 'rabbitmq',
        generated: [{ key: 'RABBITMQ_DEFAULT_PASS', bytes: 16, encoding: 'hex' }], ports: [{ target: 5672, protocol: 'tcp' }] }),
      '.sbx/recipes/Zed.yml': recipe('image: zed\ngenerated: []\n'),
      '.sbx/recipes/notes.txt': 'not a recipe',
    } },
  ],
  refused: [
    { name: 'two recipes for one image', code: 'RECIPE_CONFLICT', files: { '.sbx/recipes/a.yaml': plain, '.sbx/recipes/b.yaml': plain } },
    { name: 'the same tags in another order', code: 'RECIPE_CONFLICT', files: {
      '.sbx/recipes/a.yaml': recipe('image: postgres\ntags: ["16", "17"]\ngenerated: []\n'),
      '.sbx/recipes/b.yaml': recipe('image: postgres\ntags: ["17", "16"]\ngenerated: []\n') } },
    { name: 'a stored value', code: 'RECIPE_INVALID', absent: ['hunter2'],
      files: { '.sbx/recipes/a.yaml': plain + 'password: hunter2\n' } },
    { name: 'a duplicate key', code: 'INVALID_YAML', files: { '.sbx/recipes/a.yaml': plain + 'image: redis\n' } },
    { name: 'too many files', code: 'RECIPE_LIMIT', files: many(65) },
    { name: 'an oversized file', code: 'FILE_LIMIT', files: { '.sbx/recipes/a.yaml': plain + '#'.repeat(64 * 1024) } },
    { name: 'a symlinked file', code: 'PATH_OUTSIDE_TREE', outside: { 'r.yaml': plain }, links: { '.sbx/recipes/link.yaml': 'r.yaml' } },
    { name: 'a symlinked directory', code: 'PATH_OUTSIDE_TREE', outside: { 'r.yaml': plain }, links: { '.sbx/recipes': '.' } },
  ],
});

// Seeder port.
seederConformance('postgres', { seeder: seeders.get('postgres'), dialect: postgresDialect });

// Evidence port. Only the source for this platform can run.
for (const type of evidenceSources.types()) evidenceConformance(type, { source: evidenceSources.get(type) });

// Image port.
for (const type of imageSources.types()) imageConformance(type, { source: imageSources.get(type) });

// Secret port.
for (const type of secretSources.types()) secretConformance(type, { source: secretProvider(type) });

// Check port. Each runner brings the cases for its own kind of check.
checkConformance('http', { runner: checkRunners.get('http'), cases: httpCases });
checkConformance('command', { runner: checkRunners.get('command'), cases: commandCases });

// Store port.
for (const type of stores.types()) storeConformance(type, { provider: storeProvider(type) });

void test('conformance results preserve order, cleanup and reasons across failures and skips', async () => {
  const calls: string[] = [];
  const suite = declare(({ describe, before, it, after }) => describe('fixture', () => {
    before(() => { calls.push('before'); });
    it('disabled', { skip: 'unsupported' }, () => assert.fail('disabled check ran'));
    it('not available', t => {
      t.after(() => { calls.push('skip cleanup'); });
      t.skip('not available');
    });
    it('fails once', t => {
      t.after(() => { calls.push('first'); });
      t.after(() => { calls.push('second'); throw new Error('cleanup'); });
      throw Object.assign(new Error('failure'), { code: 'FIXTURE' });
    });
    it('continues', () => { calls.push('next'); });
    after(() => { throw new Error('teardown'); });
  }));
  assert.deepEqual(await runSuite(suite, { prefix: 'test/' }), [
    { id: 'test/disabled', status: 'skipped', message: 'unsupported' },
    { id: 'test/not-available', status: 'skipped', message: 'not available' },
    { id: 'test/fails-once', status: 'failed', code: 'FIXTURE', message: 'failure' },
    { id: 'test/continues', status: 'passed' },
    { id: 'test/teardown', status: 'failed', message: 'teardown' },
  ]);
  assert.deepEqual(calls, ['before', 'skip cleanup', 'second', 'first', 'next']);
});

void test('conformance distinguishes unavailable suites, setup errors and unexpected check failures', async () => {
  const suite = declare(({ describe, before, it }) => describe('fixture', { skip: 'offline' }, () => {
    before(() => { throw new Error('setup'); });
    it('fixture', () => assert.fail('setup failed'));
  }));
  assert.deepEqual(await runSuite(suite), [{ id: 'conformance/fixture', status: 'skipped', message: 'offline' }]);
  assert.deepEqual(await runSuite({ ...suite, options: {} }), [
    { id: 'conformance/setup', status: 'failed', message: 'setup' },
  ]);
  await assert.rejects(runCheck('unexpected', () => { throw new Error('unexpected'); }), /unexpected/);
  assert.deepEqual(await runCheck('coded', () => { throw Object.assign(new Error('x'.repeat(400)), { code: 'E' }); }),
    { id: 'coded', status: 'failed', code: 'E', message: 'x'.repeat(300) });
  assert.deepEqual(await runCheck('ok', () => true), { id: 'ok', status: 'passed' });
});

void test('scoped volumes and stamped identities survive the entire runtime contract', async t => {
  const { createServer } = await import('node:http');
  const { openLoopback } = await import('../src/run/gateway.ts');
  const { runtimeChecks } = await import('../src/conformance/runtime.ts');
  const listener = await openLoopback(createServer((_, response) => response.end()));
  t.after(() => listener.close());
  class StampedEngine extends FakeEngine {
    override capabilities(): string[] { return [...super.capabilities(), 'scoped-volumes']; }
    override async create(intent: Parameters<FakeEngine['create']>[0]): ReturnType<FakeEngine['create']> {
      const { id } = await super.create(intent);
      const item = this.objects.get(id);
      assert.ok(item);
      item.stamp = 'created-' + id;
      return { id, stamp: item.stamp };
    }
    override async start(...args: Parameters<FakeEngine['start']>): ReturnType<FakeEngine['start']> {
      const ports = await super.start(...args);
      return ports.map(binding => ({ ...binding, port: listener.port }));
    }
  }
  const provider = new StampedEngine();
  const suite = runtimeChecks('stamped', { open: () => engine(provider), listener: { command: ['serve'], port: 8093 } });
  const results = await runSuite(suite);
  assert.ok(results.length > 5);
  assert.deepEqual(results.filter(result => result.status !== 'passed'), []);
  assert.equal(provider.objects.size, 0);
});
