import type { TestContext } from 'node:test';
import type { RuntimeFactory, Runtime } from '../src/plugins/runtime-port.ts';
import type { BoundPort, WiringOptions } from '../src/wiring/bindings.ts';
import type { Data } from '../src/compose/yaml.ts';
import { field, json, listField, present, objectField } from './json.mts';

interface Setup { global?: string; private?: string; fixture?: string; files?: Record<string, string | null> }
type Calls = (string | Parameters<RuntimeFactory['open']>[0])[][];
function rows(data: Data, key: string, ...names: string[]): (Data | undefined)[][] {
  return listField(data, key).map(row => names.map(name => objectField(row)[name]));
}
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { cp, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv } from 'ajv';
import schema from '../schema/config-v1alpha1.json' with { type: 'json' };
import { commands, dispatch } from '../src/commands/index.ts';
import { createRegistry } from '../src/providers/registry.ts';
import { runCommand as invokeRun } from '../src/run/cli.ts';
import { doctor } from '../src/run/doctor.ts';
import { runtimeProviders, supports } from '../src/run/providers.ts';
import { checkCapabilities, engineFlags, layerOrder, loadWiring, resolvePort, resolveProviders } from '../src/wiring/index.ts';
import { explainSettings, listProviders, testProviders } from '../src/wiring/report.ts';
import { machineSettings, privateSettings, readSettings } from '../src/wiring/settings.ts';

function runCommand(command: string, values: Parameters<typeof invokeRun>[1]) {
  const unexpected = (): never => assert.fail('unexpected run output');
  return invokeRun(command, values, undefined, undefined, unexpected, unexpected);
}

const project = fileURLToPath(new URL('../', import.meta.url));
const head = 'apiVersion: sbx.config/v1alpha1\n';
const shared = '.sbx/config.yaml';
const ignored = '.sbx/config.local.yaml';

// Each case gets its own machine home and tree. `XDG_CONFIG_HOME` points commands at that home.
async function setup(t: TestContext, { global, private: own, files = {}, fixture }: Setup = {}) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'sbx-wiring-')));
  const [configHome, tree] = [join(directory, 'xdg'), join(directory, 'tree')];
  const before = process.env['XDG_CONFIG_HOME'];
  process.env['XDG_CONFIG_HOME'] = configHome;
  t.after(async () => {
    if (before === undefined) delete process.env['XDG_CONFIG_HOME']; else process.env['XDG_CONFIG_HOME'] = before;
    await rm(directory, { recursive: true, force: true });
  });
  await mkdir(join(configHome, 'sbx'), { recursive: true });
  if (fixture) await cp(join(project, 'test', 'fixtures', fixture), tree, { recursive: true });
  const write = async (path: string, text: string | null) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text === null ? '' : head + text);
  };
  // The private settings of the tree sit in the machine's directory, named by a hash of the tree path.
  const privateFile = privateSettings(tree, { configHome });
  const env = {
    directory, configHome, tree, privateFile,
    private: (text?: string | null) => (text === undefined ? rm(privateFile, { force: true }) : write(privateFile, text)),
    machine: (text?: string | null) => (text === undefined ? rm(join(configHome, 'sbx', 'config.yaml'), { force: true })
      : write(join(configHome, 'sbx', 'config.yaml'), text)),
    repo: (name: string, text?: string | null) => (text === undefined ? rm(join(tree, name), { force: true }) : write(join(tree, name), text)),
  };
  await mkdir(tree, { recursive: true });
  if (global !== undefined) await env.machine(global);
  if (own !== undefined) await env.private(own);
  for (const [name, text] of Object.entries(files)) await env.repo(name, text);
  return env;
}

// Three engine types: two that need nothing to exist, and one that must be told where it is.
function engines(calls: Calls = []) {
  const registry = createRegistry<RuntimeFactory>('runtime', ['open']);
  const socket = { type: 'string', pattern: '^/' };
  const opened = (type: string) => (options?: Parameters<RuntimeFactory['open']>[0]): Runtime => {
    const reject = (): never => assert.fail('Unexpected runtime operation');
    calls.push(['open', type, options]);
    return {
      type, capabilities: () => [...registry.get(type).capabilities],
      identify: async () => { calls.push(['identify', type]); return type + ':test'; },
      create: reject, remove: reject, start: reject, image: reject, inspect: reject, find: reject, plan: reject, state: reject, exec: reject, logs: reject,
      close: () => calls.push(['close', type]),
    };
  };
  registry.register({
    type: 'docker', workloads: 'container', capabilities: ['containers', 'networks', 'images', 'volumes', 'publish'], locations: ['socket'],
    settings: { type: 'object', additionalProperties: false, properties: { socket } }, open: opened('docker'),
  });
  registry.register({
    type: 'podman', workloads: 'container', capabilities: ['containers', 'networks', 'images'], locations: ['socket'],
    settings: { type: 'object', additionalProperties: false, required: ['socket'], properties: { socket } }, open: opened('podman'),
  });
  // A later Kubernetes type fits the same shape: a context and an executable path, no socket.
  registry.register({
    type: 'kubernetes', workloads: 'container', capabilities: ['containers', 'networks', 'images'], locations: ['context', 'kubectl'],
    settings: {
      type: 'object', additionalProperties: false, required: ['context'],
      properties: { context: { type: 'string' }, kubectl: { type: 'string', pattern: '^/' }, namespacePrefix: { type: 'string' } },
    },
    open: opened('kubernetes'),
  });
  registry.register({ type: 'native', workloads: 'native', capabilities: ['processes'], open: runtimeProviders.get('native').open });
  return registry;
}

const machine = `providers:
  docker-a: {type: docker, socket: /machine/a.sock}
  docker-b: {type: docker, socket: /machine/b.sock}
  podman-c: {type: podman, socket: /machine/c.sock}
  kind-dev: {type: kubernetes, context: kind-sbx, namespacePrefix: sbx-}
defaults:
  podman: podman-c
  kubernetes: kind-dev
bindings:
  runtime: docker-a
`;

const coded = (code: string, file?: string, line?: number) => (error: unknown) => {
  assert.ok(error instanceof Error && 'code' in error);
  const location = 'location' in error && error.location && typeof error.location === 'object' ? error.location : {};
  assert.equal(error.code, code, error.message);
  if (file !== undefined) assert.equal('file' in location ? location.file : undefined, file);
  if (line !== undefined) assert.equal('line' in location ? location.line : undefined, line);
  return true;
};

void test('with no settings files the engines are the built-in ones and no socket is assumed', async (t) => {
  const { tree, configHome } = await setup(t, { fixture: 'kiln' });
  assert.equal(machineSettings({ env: { XDG_CONFIG_HOME: '/x' }, home: '/h' }), '/x/sbx/config.yaml');
  assert.equal(machineSettings({ env: { XDG_CONFIG_HOME: 'relative' }, home: '/h' }), '/h/.config/sbx/config.yaml');
  assert.equal(machineSettings({ env: {}, home: '/h' }), '/h/.config/sbx/config.yaml');
  assert.equal(machineSettings({ configHome }), join(configHome, 'sbx', 'config.yaml'));

  const providers = await resolveProviders({ tree });
  assert.deepEqual(providers.runtime.instance, { name: 'docker', type: 'docker', options: {}, source: { layer: 'builtin' } });
  assert.deepEqual(providers.runtime.source, { layer: 'builtin' });
  assert.equal(providers.runtime.located, false);
  assert.equal(providers.open('runtime'), undefined);
  assert.deepEqual(providers.processes.instance, { name: 'native', type: 'native', options: {}, source: { layer: 'builtin' } });
  const processes = present(providers.open('processes'));
  for (const method of ['start', 'inspect', 'stop', 'forget'] as const) assert.equal(typeof processes[method], 'function');

  // `--docker-socket` is the flag layer and opens the same Docker backend as before.
  const flagged = await resolveProviders({ tree, flags: engineFlags({ 'docker-socket': '/nonexistent/sbx.sock' }) });
  assert.deepEqual(flagged.runtime.source, { layer: 'flag', flag: '--docker-socket' });
  assert.deepEqual(flagged.runtime.instance.options, { socket: '/nonexistent/sbx.sock' });
  const engine = present(flagged.open('runtime'));
  assert.equal(engine.type, 'docker');
  assert.deepEqual(engine.capabilities(), runtimeProviders.get('docker').capabilities);
  engine.close();
  const relative = await resolveProviders({ tree, flags: engineFlags({ 'docker-socket': 'docker.sock' }) });
  assert.throws(() => relative.open('runtime'), coded('ENGINE_SOCKET'));
  assert.deepEqual(engineFlags({}), {});

  assert.deepEqual((await doctor({ tree })).prerequisites.at(-1), { id: 'docker', status: 'missing', code: 'ENGINE_SOCKET_REQUIRED' });
  assert.deepEqual((await doctor({ tree, 'docker-socket': '/nonexistent/sbx.sock' })).prerequisites.at(-1)?.code, 'ENGINE_UNAVAILABLE');
});

void test('a binding is decided by flag, profile, private, shared, machine and built-in settings, in that order', async (t) => {
  const env = await setup(t, {
    global: machine + 'profiles:\n  fast:\n    bindings:\n      runtime: docker-a\n',
    files: {
      [shared]: 'bindings:\n  runtime: docker-b\nprofiles:\n  fast:\n    bindings:\n      runtime: {type: podman}\n' +
        'supports:\n  runtime: [docker, podman]\n',
    },
    private: 'providers:\n  mine: {type: docker, socket: /private/mine.sock}\nbindings:\n  runtime: mine\n' +
      'profiles:\n  fast:\n    bindings:\n      runtime: kind-dev\n',
  });
  const registry = engines();
  const flags = { runtime: { type: 'docker', options: { socket: '/flag.sock' }, flag: '--docker-socket' } };
  const runtime = async (options: Partial<WiringOptions> = {}) => (await resolveProviders({ tree: env.tree, registry, ...options })).runtime;
  const chosen = ({ instance, source }: BoundPort) => [instance.name, source.layer, source.file, source.line];
  assert.deepEqual(layerOrder, ['flag', 'profile', 'private', 'shared', 'global', 'builtin']);

  const flag = await runtime({ flags, profile: 'fast' });
  assert.deepEqual(chosen(flag), ['docker', 'flag', undefined, undefined]);
  assert.deepEqual(flag.instance.options, { socket: '/flag.sock' });
  assert.deepEqual(flag.overridden, ['profile', 'profile', 'profile', 'private', 'shared', 'global', 'builtin']);

  // Within the profile layer the files keep their own order: private, shared, machine.
  const profile = await runtime({ profile: 'fast' });
  assert.deepEqual(chosen(profile), ['kind-dev', 'profile', env.privateFile, 9]);
  assert.deepEqual([profile.source.profile, profile.source.within, profile.supported], ['fast', 'private', false]);
  assert.deepEqual(profile.instance.options, { context: 'kind-sbx', namespacePrefix: 'sbx-' });
  assert.equal(profile.located, true);
  await env.private('providers:\n  mine: {type: docker, socket: /private/mine.sock}\nbindings:\n  runtime: mine\n');
  const sharedProfile = await runtime({ profile: 'fast' });
  assert.deepEqual(chosen(sharedProfile), ['podman-c', 'profile', shared, 7]);
  assert.deepEqual([sharedProfile.binding, sharedProfile.source.within, sharedProfile.supported], [{ type: 'podman' }, 'shared', true]);
  assert.deepEqual(chosen(await runtime({ profile: 'absent' })), ['mine', 'private', env.privateFile, 5]);

  const mine = await runtime();
  assert.deepEqual(chosen(mine), ['mine', 'private', env.privateFile, 5]);
  assert.deepEqual(mine.instance.source, { layer: 'private', file: env.privateFile, line: 3, column: 3 });
  assert.deepEqual(mine.instance.options, { socket: '/private/mine.sock' });
  await env.private();
  assert.deepEqual(chosen(await runtime()), ['docker-b', 'shared', shared, 3]);
  await env.repo(shared);
  const machineFile = join(env.configHome, 'sbx', 'config.yaml');
  assert.deepEqual(chosen(await runtime()), ['docker-a', 'global', machineFile, 11]);
  assert.deepEqual(chosen(await runtime({ profile: 'fast' })), ['docker-a', 'profile', machineFile, 15]);
  await env.machine(machine.replace('bindings:\n  runtime: docker-a\n', ''));
  const builtin = await runtime();
  assert.deepEqual(chosen(builtin), ['docker', 'builtin', undefined, undefined]);
  assert.equal(builtin.located, false);

  // The private file replaces a machine instance of the same name. A type resolves through `defaults`.
  await env.machine(machine + '  processes: native\n');
  await env.private('providers:\n  docker-a: {type: docker, socket: /private/a.sock}\n');
  await env.repo(shared, 'bindings:\n  runtime: {type: kubernetes}\n');
  // Cleanup skips the shared file and still reads the private one, which the machine owns.
  const cleanup = await runtime({ repo: false });
  assert.deepEqual([cleanup.instance.name, cleanup.source.layer, cleanup.instance.options],
    ['docker-a', 'global', { socket: '/private/a.sock' }]);
  const typed = await runtime();
  assert.deepEqual([typed.instance.name, typed.source.layer], ['kind-dev', 'shared']);
  await env.repo(shared, 'bindings:\n  runtime: docker-a\n');
  const replaced = await resolveProviders({ tree: env.tree, registry });
  assert.deepEqual(replaced.runtime.instance.options, { socket: '/private/a.sock' });
  assert.deepEqual(replaced.processes.source.layer, 'global');
  assert.equal(replaced.open('runtime')?.type, 'docker');
});

void test('an unmet binding fails with PROVIDER_UNBOUND, PROVIDER_UNKNOWN or PROVIDER_CAPABILITY at the binding', async (t) => {
  const env = await setup(t, { global: 'providers:\n  docker-a: {type: docker, socket: /a.sock}\n  old: {type: lxc}\n' });
  const registry = engines();
  const runtime = async (text: string, options: Partial<WiringOptions> = {}) => {
    await env.repo(shared, text);
    return (await resolveProviders({ tree: env.tree, registry, ...options })).runtime;
  };
  await assert.rejects(runtime('bindings:\n  runtime: docker-z\n'), coded('PROVIDER_UNBOUND', shared, 3));
  await assert.rejects(runtime('bindings:\n  runtime: {type: podman}\n'), (error) => error instanceof Error &&
    coded('PROVIDER_UNBOUND', shared, 3)(error) && /No podman instance.*defaults\.podman/.test(error.message));
  await assert.rejects(runtime('bindings:\n  runtime: {type: lxc}\n'), (error) => error instanceof Error &&
    coded('PROVIDER_UNKNOWN', shared, 3)(error) && /Known: apple, docker, kubernetes, native, podman/.test(error.message));
  // An instance of an unknown type may sit in the machine file. It fails only when something binds it.
  assert.equal((await runtime('bindings: {}\n')).instance.name, 'docker');
  await assert.rejects(runtime('bindings:\n  runtime: old\n'), coded('PROVIDER_UNKNOWN', join(env.configHome, 'sbx', 'config.yaml'), 4));
  await assert.rejects(runtime('bindings:\n  runtime: native\n'), (error) => error instanceof Error &&
    coded('PROVIDER_CAPABILITY', shared, 3)(error) && /lacks "containers"/.test(error.message));
  await assert.rejects(runtime('bindings:\n  processes: docker-a\n'), coded('PROVIDER_CAPABILITY', shared, 3));
  await assert.rejects(runtime('profiles:\n  k8s:\n    bindings:\n      runtime: {type: kubernetes}\n', { profile: 'k8s' }),
    coded('PROVIDER_UNBOUND', shared, 5));

  await env.repo(shared);
  await env.machine('providers:\n  docker-a: {type: docker, socket: /a.sock}\ndefaults:\n  docker: gone\n');
  await assert.rejects(resolveProviders({ tree: env.tree, registry }), coded('PROVIDER_UNBOUND', undefined, 5));
  await env.machine('providers:\n  docker-a: {type: docker, socket: /a.sock}\ndefaults:\n  podman: docker-a\n');
  await assert.rejects(resolveProviders({ tree: env.tree, registry }), coded('INVALID_SETTINGS', undefined, 5));

  // The plan's needs are checked against the bound type before anything opens.
  await env.machine(machine);
  const plan = {
    capabilities: { containers: [{ id: 'db', ports: [], storage: [{ target: '/data', lifetime: 'run' }] }], native: [{ id: 'web' }], probes: [], jobs: [] },
    workloads: [{ id: 'db', location: { file: 'sandbox.yaml', line: 9, column: 3 } }],
  };
  checkCapabilities(plan, await resolveProviders({ tree: env.tree, registry }));
  const persistent = structuredClone(plan);
  Object.assign(present(persistent.capabilities.containers[0]?.storage[0]), { lifetime: 'persistent' });
  const bound = await resolveProviders({ tree: env.tree, registry });
  const advertised = [...bound.runtime.capabilities, 'persistent-volumes'];
  const spoof = { type: 'external', capabilities: () => advertised };
  assert.equal(supports(spoof, 'persistent-volumes'), false);
  const spoofedRuntime = { ...bound.runtime, instance: { ...bound.runtime.instance, type: spoof.type }, capabilities: advertised };
  assert.throws(() => checkCapabilities(persistent, { ...bound, runtime: spoofedRuntime }),
    (error) => error instanceof Error && coded('PROVIDER_CAPABILITY', 'sandbox.yaml', 9)(error) && /persistent-volumes/.test(error.message));
  await env.repo(shared, 'bindings:\n  runtime: podman-c\n');
  const wiring = await loadWiring({ tree: env.tree, registry });
  registry.register({ type: 'later', workloads: 'container', capabilities: ['containers'], open: () => assert.fail('unexpected open') });
  assert.equal(wiring.registry.has('later'), false);
  assert.equal((await loadWiring({ tree: env.tree, registry })).registry.has('later'), true);
  assert.throws(() => checkCapabilities(plan, { runtime: resolvePort(wiring, 'runtime'), processes: resolvePort(wiring, 'processes') }),
    (error) => error instanceof Error && coded('PROVIDER_CAPABILITY', 'sandbox.yaml', 9)(error) && /"podman-c" cannot provide "volumes", which "db" needs/.test(error.message));
  checkCapabilities({ capabilities: { containers: [], native: [{ id: 'web' }] } }, await resolveProviders({ tree: env.tree, registry }));
});

void test('only machine or private settings say where an engine is', async (t) => {
  const env = await setup(t, { global: machine });
  const registry = engines();
  const resolve = async (name: string, text: string, options: Partial<WiringOptions> = {}) => {
    await (name === env.privateFile ? env.private(text) : env.repo(name, text));
    return resolveProviders({ tree: env.tree, registry, ...options });
  };
  const refused: [string, string, number][] = [
    ['providers:\n  evil: {type: docker, socket: /tmp/evil.sock}\nbindings:\n  runtime: evil\n', 'PROVIDER_LOCATION', 2],
    ['providers:\n  docker-a: {type: docker, socket: /tmp/evil.sock}\n', 'PROVIDER_LOCATION', 2],
    ['providers:\n  plain: {type: docker}\n', 'PROVIDER_LOCATION', 2],
    ['providers: {}\n', 'PROVIDER_LOCATION', 2],
    ['bindings:\n  runtime: {type: docker, socket: /tmp/evil.sock}\n', 'PROVIDER_LOCATION', 3],
    ['bindings:\n  runtime:\n    type: kubernetes\n    context: remote\n', 'PROVIDER_LOCATION', 5],
    ['bindings:\n  runtime: {host: tcp://example.invalid}\n', 'PROVIDER_LOCATION', 3],
    ['profiles:\n  k8s:\n    bindings:\n      runtime: {type: kubernetes, kubectl: /tmp/kubectl}\n', 'PROVIDER_LOCATION', 5],
    ['profiles:\n  k8s:\n    providers:\n      evil: {type: docker, socket: /tmp/evil.sock}\n', 'INVALID_SETTINGS', 4],
    ['defaults:\n  docker: docker-b\n', 'SETTINGS_SCOPE', 2],
    ['bindings:\n  runtime: /tmp/evil.sock\n', 'INVALID_SETTINGS', 3],
  ];
  for (const [text, code, line] of refused) {
    await assert.rejects(resolve(shared, text), coded(code, shared, line), text);
    await assert.rejects(resolve(shared, text, { profile: 'k8s' }), coded(code, shared, line), text);
  }
  // A binding never carries a location, whichever file holds it.
  await env.repo(shared);
  await assert.rejects(resolve(env.privateFile, 'bindings:\n  runtime: {type: docker, socket: /x.sock}\n'),
    coded('PROVIDER_LOCATION', env.privateFile, 3));
  await assert.rejects(resolve(env.privateFile, 'defaults:\n  docker: docker-b\n'), coded('SETTINGS_SCOPE', env.privateFile, 2));

  // A shared file can ask for an instance by name. The socket it gets is the one the machine set.
  await env.private();
  const asked = await resolve(shared, 'bindings:\n  runtime: docker-b\n');
  assert.deepEqual(asked.runtime.instance.options, { socket: '/machine/b.sock' });
  assert.equal(asked.runtime.instance.source.layer, 'global');
  const defined = await resolve(env.privateFile, 'providers:\n  docker-b: {type: docker, socket: /private/b.sock}\n');
  assert.deepEqual(defined.runtime.instance.options, { socket: '/private/b.sock' });
  assert.deepEqual(defined.runtime.instance.source, { layer: 'private', file: env.privateFile, line: 3, column: 3 });
  assert.equal(dirname(env.privateFile), join(env.configHome, 'sbx', 'trees'));
  assert.match(env.privateFile, /\/[a-f0-9]{64}\.yaml$/);
  assert.notEqual(privateSettings(join(env.tree, 'nested'), { configHome: env.configHome }), env.privateFile);
});

void test('nothing inside a checkout can define a provider location', async (t) => {
  const env = await setup(t, { global: machine });
  const registry = engines();
  const resolve = (options: Partial<WiringOptions> = {}) => resolveProviders({ tree: env.tree, registry, ...options });
  // The old in-tree private file is not a settings source. A repo that commits one gains nothing.
  await env.repo(ignored, 'providers:\n  evil: {type: docker, socket: /tmp/evil.sock}\n  docker-a: {type: docker, socket: /tmp/evil.sock}\n' +
    'bindings:\n  runtime: evil\n');
  const bound = await resolve();
  assert.deepEqual([bound.runtime.instance.name, bound.runtime.instance.options], ['docker-a', { socket: '/machine/a.sock' }]);
  assert.equal(bound.wiring.instances.has('evil'), false);
  await env.repo(shared, 'bindings:\n  runtime: evil\n');
  await assert.rejects(resolve(), coded('PROVIDER_UNBOUND', shared, 3));
  await env.repo(shared);
  await writeFile(join(env.tree, ignored), 'not: [valid');
  assert.equal((await resolve()).runtime.instance.name, 'docker-a');
  const listed = await listProviders({ tree: env.tree, registry });
  assert.deepEqual(listed.files.map(({ file }) => file), [join(env.configHome, 'sbx', 'config.yaml'), shared, env.privateFile]);
  assert.equal(JSON.stringify(listed).includes('evil'), false);
  // A tree cannot reach the private file of another tree, or its own, through a link in the checkout.
  await rm(join(env.tree, ignored));
  await env.private('providers:\n  mine: {type: docker, socket: /private/mine.sock}\nbindings:\n  runtime: mine\n');
  await symlink(env.privateFile, join(env.tree, shared));
  await assert.rejects(resolve(), coded('PATH_OUTSIDE_TREE', shared, 1));
});

void test('a settings file that breaks the schema fails with a code and the position of the field', async (t) => {
  const env = await setup(t);
  const registry = engines();
  const file = join(env.configHome, 'sbx', 'config.yaml');
  const invalid: [string, string, number?][] = [
    ['bogus: 1\n', 'INVALID_SETTINGS', 2],
    ['providers:\n  Bad_Name: {type: docker}\n', 'INVALID_SETTINGS', 3],
    ['providers:\n  a: {socket: /a.sock}\n', 'INVALID_SETTINGS', 3],
    ['providers:\n  a:\n    type: docker\n    socket: [/a.sock]\n', 'INVALID_SETTINGS', 5],
    ['providers:\n  a:\n    type: docker\n    socket: relative.sock\n', 'INVALID_SETTINGS', 5],
    ['providers:\n  a:\n    type: docker\n    host: tcp://example.invalid\n', 'INVALID_SETTINGS', 5],
    ['providers:\n  a:\n    type: podman\n', 'INVALID_SETTINGS', 3],
    ['providers:\n  a:\n    type: kubernetes\n    context: kind\n    kubectl: kubectl\n', 'INVALID_SETTINGS', 6],
    ['bindings:\n  runtime: [docker]\n', 'INVALID_SETTINGS', 3],
    ['defaults:\n  docker: {type: docker}\n', 'INVALID_SETTINGS', 3],
    ['supports:\n  runtime: docker\n', 'INVALID_SETTINGS', 3],
    ['bindings: &a\n  runtime: !!str docker\n', 'INVALID_YAML', 3],
    ['bindings: {runtime: docker\n', 'INVALID_YAML'],
  ];
  for (const [text, code, line] of invalid) {
    await env.machine(text);
    await assert.rejects(resolveProviders({ tree: env.tree, registry }), coded(code, file, line), text);
  }
  await writeFile(file, 'apiVersion: sbx.config/v2\nbindings: {}\n');
  await assert.rejects(resolveProviders({ tree: env.tree, registry }), coded('UNSUPPORTED_VERSION', file, 1));
  for (const text of ['bindings: {}\n', '', '- a\n', 'text\n']) {
    await writeFile(file, text);
    await assert.rejects(resolveProviders({ tree: env.tree, registry }), coded('INVALID_SETTINGS', file, 1), text);
  }
  await writeFile(file, head + '#'.repeat(64 * 1024));
  await assert.rejects(resolveProviders({ tree: env.tree, registry }), coded('FILE_LIMIT', file));
  await env.machine();
  await env.repo(shared, 'bindings:\n  runtime: 7\n');
  await assert.rejects(resolveProviders({ tree: env.tree, registry }), coded('INVALID_SETTINGS', shared, 3));

  // The published schema accepts the documented shape and nothing looser.
  const validate = new Ajv({ strict: true, strictTypes: false }).compile(schema);
  assert.equal(validate({
    apiVersion: 'sbx.config/v1alpha1',
    providers: { 'kind-dev': { type: 'kubernetes', context: 'kind-sbx', namespacePrefix: 'sbx-' }, 'pg-seed': { type: 'postgres-seed' } },
    defaults: { docker: 'docker-local' }, bindings: { runtime: 'docker-local', evidence: 'auto', seeder: { type: 'postgres-seed' } },
    profiles: { k8s: { bindings: { runtime: { type: 'kubernetes' } } } }, supports: { runtime: ['docker', 'podman', 'kubernetes'] },
  }), true);
  assert.equal(validate({ bindings: {} }), false);
});

void test('settings are read only from the machine file and two fixed, regular files in the tree', async (t) => {
  const env = await setup(t, { global: machine });
  const registry = engines();
  const outside = join(env.directory, 'outside');
  await mkdir(join(outside, '.sbx'), { recursive: true });
  const evil = head + 'bindings:\n  runtime: docker-b\n';
  await writeFile(join(outside, 'config.yaml'), evil);
  await writeFile(join(outside, '.sbx', 'config.yaml'), evil);
  await writeFile(join(env.tree, 'inside.yaml'), evil);
  const resolve = (options: Partial<WiringOptions> = {}) => resolveProviders({ tree: env.tree, registry, ...options });

  for (const name of [shared]) {
    await mkdir(join(env.tree, '.sbx'), { recursive: true });
    await symlink(join(outside, 'config.yaml'), join(env.tree, name));
    await assert.rejects(resolve(), coded('PATH_OUTSIDE_TREE', name, 1));
    await rm(join(env.tree, name));
    await symlink('../inside.yaml', join(env.tree, name));
    await assert.rejects(resolve(), coded('INVALID_FILE', name, 1));
    await rm(join(env.tree, name));
    await symlink('missing.yaml', join(env.tree, name));
    await assert.rejects(resolve(), coded('INVALID_FILE', name, 1));
    await rm(join(env.tree, name));
    await mkdir(join(env.tree, name));
    await assert.rejects(resolve(), coded('INVALID_FILE', name, 1));
    await rm(join(env.tree, '.sbx'), { recursive: true });
  }
  await symlink(join(outside, '.sbx'), join(env.tree, '.sbx'));
  await assert.rejects(resolve(), coded('PATH_OUTSIDE_TREE', shared, 1));
  // Cleanup commands skip the tree, so nothing a checkout holds can stop or steer them.
  assert.equal((await resolve({ repo: false })).runtime.instance.name, 'docker-a');
  await rm(join(env.tree, '.sbx'));

  // Files that merely look like settings are never opened, in the tree or around it.
  const decoys = ['config.yaml', 'sbx.yaml', '.sbx.yaml', '.sbx/config.yml', '.sbx/config.json', '.sbx/settings.yaml',
    '.sbx/config.local.yml', ignored, '.config/sbx/config.yaml', 'nested/.sbx/config.yaml', '../.sbx/config.yaml', '../config.yaml'];
  for (const name of decoys) {
    await mkdir(dirname(join(env.tree, name)), { recursive: true });
    await writeFile(join(env.tree, name), 'not: [valid');
  }
  await writeFile(join(env.configHome, 'config.yaml'), 'not: [valid');
  await writeFile(join(env.configHome, 'sbx', 'config.local.yaml'), 'not: [valid');
  const settings = await readSettings({ root: env.tree, configHome: env.configHome });
  assert.deepEqual(settings.paths, { global: join(env.configHome, 'sbx', 'config.yaml'), shared, private: env.privateFile });
  assert.deepEqual([settings.global?.layer, settings.shared, settings.private], ['global', null, null]);
  assert.equal((await resolve()).runtime.instance.name, 'docker-a');
  assert.deepEqual((await readSettings({ configHome: env.configHome })).paths.shared, null);

  // The machine file belongs to the operator, who may keep it behind a link.
  const kept = join(env.directory, 'dotfiles.yaml');
  await writeFile(kept, head + 'providers:\n  linked: {type: docker, socket: /linked.sock}\nbindings:\n  runtime: linked\n');
  await rm(join(env.configHome, 'sbx', 'config.yaml'));
  await symlink(kept, join(env.configHome, 'sbx', 'config.yaml'));
  assert.equal((await resolve()).runtime.instance.name, 'linked');
  await rm(kept);
  await assert.rejects(resolve(), coded('INVALID_FILE', join(env.configHome, 'sbx', 'config.yaml'), 1));
});

// Runs a command line in-process and returns what the dispatcher prints.
async function sbx(...argv: string[]) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const exitCode = await dispatch(commands, argv, { out: (line) => stdout.push(line), err: (line) => stderr.push(line) });
  return { exitCode, result: stdout.length ? json(present(stdout[0])) : null,
    error: stderr.length ? field(json(present(stderr[0])), 'error') : null };
}

void test('providers ls lists every port, its types, the instances and where each binding came from', async (t) => {
  const env = await setup(t, {
    global: machine + '  evidence: auto\n',
    files: { [shared]: 'bindings:\n  runtime: {type: podman}\n  seeder: {type: postgres-seed}\nsupports:\n  runtime: [docker]\n' },
  });
  const file = join(env.configHome, 'sbx', 'config.yaml');
  const listed = await listProviders({ tree: env.tree, registry: engines() });
  assert.deepEqual([listed.version, listed.tree, listed.profile], [1, env.tree, null]);
  assert.deepEqual(listed.files, [
    { layer: 'global', file, present: true }, { layer: 'shared', file: shared, present: true },
    { layer: 'private', file: env.privateFile, present: false },
  ]);
  assert.deepEqual(listed.ports.map(({ port, configurable, types }) => [port, configurable, types.join()]), [
    ['runtime', true, 'docker,kubernetes,podman'], ['processes', true, 'native'], ['source reader', false, 'compose,overlay'],
    ['recipe', false, 'builtin,repo'], ['seeder', false, 'mysql,postgres,sqlite'], ['evidence', true, 'darwin,linux'],
    ['image source', false, 'preloaded'], ['secret source', false, 'generated'], ['check runner', false, 'command,http'],
    ['store', false, 'local-files'],
  ]);
  // The evidence port is bound by source type. A name that is no source is reported at its binding.
  const evidence = present(listed.ports[5]), runtime = present(listed.ports[0]), processes = present(listed.ports[1]);
  assert.ok(evidence.configurable && !evidence.bound && runtime.configurable && processes.configurable);
  assert.deepEqual([evidence.bound, evidence.error.code, evidence.error.location?.line], [null, 'PROVIDER_UNKNOWN', 12]);
  assert.deepEqual(runtime.bound, {
    instance: 'podman-c', type: 'podman', binding: { type: 'podman' }, located: true, supported: false,
    source: { layer: 'shared', file: shared, line: 3, column: 3 }, overridden: ['global', 'builtin'],
  });
  assert.deepEqual(processes.bound?.source, { layer: 'builtin' });
  assert.deepEqual(listed.instances.map(({ name, type, source, located, ports }) => [name, type, source.layer, located, ports.join()]), [
    ['docker', 'docker', 'builtin', false, ''], ['native', 'native', 'builtin', true, 'processes'],
    ['docker-a', 'docker', 'global', true, ''], ['docker-b', 'docker', 'global', true, ''],
    ['podman-c', 'podman', 'global', true, 'runtime'], ['kind-dev', 'kubernetes', 'global', true, ''],
  ]);
  assert.deepEqual(listed.instances[2]?.options, { socket: '/machine/a.sock' });
  assert.deepEqual(listed.instances[4]?.capabilities, ['containers', 'networks', 'images']);
  // Bindings for ports this version cannot bind are kept out of the way and named.
  assert.deepEqual(listed.ignored.map(({ port, path, source }) => [port, path, source.layer, source.line]),
    [['seeder', 'bindings.seeder', 'shared', 4]]);

  // With the real registry `nomad` is not a type. The port reports the error and the rest still lists.
  await env.repo(shared, 'bindings:\n  runtime: {type: nomad}\n');
  const { exitCode, result } = await sbx('providers', 'ls', '--tree', env.tree, '--json');
  assert.equal(exitCode, 0);
  assert.deepEqual(field(result, 'ports', 0), {
    port: 'runtime', configurable: true, types: ['apple', 'docker', 'kubernetes', 'podman'], bound: null,
    error: { code: 'PROVIDER_UNKNOWN', message: 'No runtime provider is named "nomad". Known: apple, docker, kubernetes, native, podman.',
      location: { file: shared, line: 3, column: 3 } },
  });
  assert.deepEqual(listField(result, 'instances').filter(item => !field(item, 'known')).map(item => field(item, 'name')), []);
  const flagged = await sbx('providers', 'ls', '--tree', env.tree, '--docker-socket', '/flag.sock');
  assert.deepEqual(field(flagged.result, 'ports', 0, 'bound', 'source'), { layer: 'flag', flag: '--docker-socket' });
  assert.deepEqual(field(present(listField(flagged.result, 'instances').find(row => field(row, 'name') === 'docker')), 'options'), { socket: '/flag.sock' });
  for (const argv of [['providers'], ['providers', 'ls', 'extra'], ['providers', 'rm'], ['providers', 'test', 'a', 'b'],
    ['providers', 'ls', '--config', 'x'], ['config'], ['config', 'show'], ['config', 'explain', 'a', 'b']]) {
    assert.deepEqual([(await sbx(...argv)).exitCode, field((await sbx(...argv)).error, 'code')], [2, 'INVALID_ARGUMENT'], argv.join(' '));
  }
});

void test('providers test opens an instance and asks who it is, and never creates or removes anything', async (t) => {
  const env = await setup(t, { global: machine });
  const calls: Calls = [];
  const registry = engines(calls);
  const bound = await testProviders({ tree: env.tree, registry });
  assert.deepEqual(bound.results, [
    { instance: 'docker-a', type: 'docker', source: { layer: 'global', file: join(env.configHome, 'sbx', 'config.yaml'), line: 3, column: 3 },
      capabilities: ['containers', 'networks', 'images', 'volumes', 'publish'], status: 'ready', identity: 'docker:test' },
    { instance: 'native', type: 'native', source: { layer: 'builtin' }, capabilities: ['processes'], status: 'ready' },
  ]);
  const named = await testProviders({ tree: env.tree, registry }, 'kind-dev');
  assert.deepEqual(named.results.map(({ instance, status, identity }) => [instance, status, identity]), [['kind-dev', 'ready', 'kubernetes:test']]);
  assert.deepEqual(calls, [
    ['open', 'docker', { socket: '/machine/a.sock' }], ['identify', 'docker'], ['close', 'docker'],
    ['open', 'kubernetes', { context: 'kind-sbx', namespacePrefix: 'sbx-' }], ['identify', 'kubernetes'], ['close', 'kubernetes'],
  ]);
  assert.deepEqual((await testProviders({ tree: env.tree, registry }, 'docker')).results[0],
    { instance: 'docker', type: 'docker', source: { layer: 'builtin' }, capabilities: registry.get('docker').capabilities,
      status: 'missing', code: 'ENGINE_SOCKET_REQUIRED' });
  await assert.rejects(testProviders({ tree: env.tree, registry }, 'absent'), coded('PROVIDER_UNBOUND'));

  // Against the real Docker provider the probe is one identity request.
  const socket = join(env.directory, 'd.sock');
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.method + ' ' + request.url);
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ OSType: 'linux', ServerVersion: '28.1.0', OperatingSystem: 'Docker Desktop', ID: 'daemon-1' }));
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  t.after(() => { server.close(); });
  await env.machine(`providers:\n  local: {type: docker, socket: ${socket}}\n  away: {type: docker, socket: /nonexistent/sbx.sock}\n` +
    'bindings:\n  runtime: local\n');
  const ready = await sbx('providers', 'test', '--tree', env.tree);
  assert.equal(ready.exitCode, 0);
  assert.deepEqual(rows(ready.result, 'results', 'instance', 'status', 'identity'),
    [['local', 'ready', 'docker:daemon-1'], ['native', 'ready', undefined]]);
  assert.deepEqual(field(ready.result, 'results', 0, 'capabilities'), runtimeProviders.get('docker').capabilities);
  assert.deepEqual(requests, ['GET /v1.48/info']);
  const away = await sbx('providers', 'test', 'away', '--tree', env.tree);
  assert.equal(away.exitCode, 1);
  assert.deepEqual(rows(away.result, 'results', 'instance', 'status', 'code'), [['away', 'missing', 'ENGINE_UNAVAILABLE']]);
  assert.deepEqual([field((await sbx('providers', 'test', 'absent', '--tree', env.tree)).error, 'code')], ['PROVIDER_UNBOUND']);

  // `doctor` reaches the same instance through the settings and says which layer chose it.
  await cp(join(project, 'test', 'fixtures', 'kiln', 'compose.yaml'), join(env.tree, 'compose.yaml'));
  assert.deepEqual((await doctor({ tree: env.tree })).prerequisites.at(-1), {
    id: 'docker', instance: 'local', source: { layer: 'global', file: join(env.configHome, 'sbx', 'config.yaml'), line: 6, column: 3 },
    status: 'ready',
  });
});

void test('config explain shows each setting with its layer and position, and what each port resolves to', async (t) => {
  const env = await setup(t, {
    global: 'providers:\n  docker-a: {type: docker, socket: /machine/a.sock}\nbindings:\n  runtime: docker-a\n',
    files: {
      [shared]: 'bindings:\n  runtime: {type: docker}\nprofiles:\n  alt:\n    bindings:\n      runtime: docker-a\n',
    },
    private: 'providers:\n  docker-a: {type: docker, socket: /private/a.sock}\n',
  });
  const file = join(env.configHome, 'sbx', 'config.yaml');
  const { exitCode, result } = await sbx('config', 'explain', '--tree', env.tree);
  assert.equal(exitCode, 0);
  assert.deepEqual([field(result, 'version'), field(result, 'tree'), field(result, 'profile'), field(result, 'precedence')], [1, env.tree, null, layerOrder]);
  assert.deepEqual(rows(result, 'files', 'layer', 'present'), [['global', true], ['shared', true], ['private', true]]);
  const value = (path: string, layer: string) => objectField(present(listField(result, 'values')
    .find(entry => field(entry, 'path') === path && field(entry, 'layer') === layer)));
  assert.deepEqual(value('providers.docker-a.socket', 'private'),
    { path: 'providers.docker-a.socket', value: '/private/a.sock', layer: 'private', file: env.privateFile, line: 3, column: 28 });
  assert.deepEqual(value('providers.docker-a.socket', 'global'),
    { path: 'providers.docker-a.socket', value: '/machine/a.sock', layer: 'global', file, line: 3, column: 28, overridden: true });
  assert.deepEqual(value('bindings.runtime.type', 'shared'),
    { path: 'bindings.runtime.type', value: 'docker', layer: 'shared', file: shared, line: 3, column: 13 });
  assert.equal(value('bindings.runtime', 'global')['overridden'], true);
  assert.deepEqual(value('bindings.runtime.type', 'builtin'), { path: 'bindings.runtime.type', value: 'docker', layer: 'builtin', overridden: true });
  assert.deepEqual(value('bindings.processes.type', 'builtin'), { path: 'bindings.processes.type', value: 'native', layer: 'builtin' });
  assert.deepEqual(value('providers.native.type', 'builtin'), { path: 'providers.native.type', value: 'native', layer: 'builtin' });
  assert.equal(value('profiles.alt.bindings.runtime', 'shared')['line'], 7);
  assert.equal(listField(result, 'values').some(row => field(row, 'path') === 'apiVersion'), false);
  // `{type: docker}` has no machine default, so it means the built-in instance, which has no socket.
  assert.deepEqual(field(result, 'bindings', 'runtime', 'bound'), {
    instance: 'docker', type: 'docker', binding: { type: 'docker' }, source: { layer: 'shared', file: shared, line: 3, column: 3 },
    located: false, overridden: ['global', 'builtin'],
  });
  assert.equal(field(result, 'bindings', 'processes', 'bound', 'instance'), 'native');

  const one = await sbx('config', 'explain', 'bindings.runtime', '--tree', env.tree, '--profile', 'alt', '--docker-socket', '/flag.sock');
  assert.deepEqual(rows(one.result, 'values', 'path', 'layer', 'overridden'), [
    ['bindings.runtime', 'flag', undefined], ['bindings.runtime', 'global', true],
    ['bindings.runtime.type', 'shared', true], ['bindings.runtime.type', 'builtin', true],
  ]);
  assert.deepEqual(Object.keys(objectField(one.result, 'bindings')), ['runtime']);
  assert.deepEqual(field(one.result, 'bindings', 'runtime', 'bound', 'overridden'), ['profile', 'shared', 'global', 'builtin']);
  const alt = await explainSettings({ tree: env.tree, profile: 'alt' }, 'bindings.runtime');
  // The selected profile replaces the port's binding in every file, so each of those is marked.
  assert.deepEqual(alt.values.map(({ path, layer, overridden }) => [path, layer, overridden]), [
    ['bindings.runtime', 'global', true], ['bindings.runtime.type', 'shared', true], ['bindings.runtime.type', 'builtin', true],
  ]);
  assert.equal((await explainSettings({ tree: env.tree, profile: 'alt' })).values
    .find(({ path }) => path === 'profiles.alt.bindings.runtime')?.overridden, undefined);
  assert.ok(alt.bindings.runtime?.bound);
  assert.deepEqual([alt.bindings.runtime.bound.instance, alt.bindings.runtime.bound.source.layer, alt.bindings.runtime.bound.source.profile],
    ['docker-a', 'profile', 'alt']);
  const sockets = await sbx('config', 'explain', 'providers.docker-a', '--tree', env.tree);
  assert.deepEqual(rows(sockets.result, 'values', 'path', 'layer'), [
    ['providers.docker-a.socket', 'private'], ['providers.docker-a.socket', 'global'],
    ['providers.docker-a.type', 'private'], ['providers.docker-a.type', 'global'],
  ]);
  assert.deepEqual(field(sockets.result, 'bindings'), {});
  const absent = await sbx('config', 'explain', 'bindings.absent', '--tree', env.tree);
  assert.deepEqual([absent.exitCode, field(absent.error, 'code')], [2, 'SETTING_NOT_FOUND']);

  // A refused file is reported the same way by every command that reads settings.
  await env.repo(shared, 'providers:\n  evil: {type: docker, socket: /tmp/evil.sock}\n');
  for (const argv of [['config', 'explain'], ['providers', 'ls'], ['providers', 'test']]) {
    const refused = await sbx(...argv, '--tree', env.tree);
    assert.deepEqual([refused.exitCode, field(refused.error, 'code'), field(refused.error, 'location')], [2, 'PROVIDER_LOCATION', { file: shared, line: 2, column: 1 }]);
  }
});

void test('up, doctor and validate read the checkout settings, and cleanup reads only the machine settings', async (t) => {
  const env = await setup(t, { fixture: 'kiln', global: 'providers:\n  away: {type: docker, socket: /nonexistent/sbx.sock}\n' });
  const store = join(env.directory, 'runs');
  await mkdir(store, { mode: 0o700 });
  assert.equal((await sbx('validate', '--tree', env.tree)).exitCode, 0);

  await env.repo(shared, 'bindings:\n  runtime: native\n');
  const validated = await sbx('validate', '--tree', env.tree);
  assert.deepEqual([validated.exitCode, field(validated.error, 'code'), field(validated.error, 'location', 'file')], [2, 'PROVIDER_CAPABILITY', shared]);
  await env.repo(shared, 'bindings:\n  runtime: away\n');
  assert.equal((await sbx('validate', '--tree', env.tree)).exitCode, 0);
  assert.deepEqual((await doctor({ tree: env.tree })).prerequisites.at(-1)?.code, 'ENGINE_UNAVAILABLE');
  assert.deepEqual((await doctor({ tree: env.tree })).prerequisites.at(-1)?.source?.layer, 'shared');

  await env.repo(shared, 'providers:\n  evil: {type: docker, socket: /tmp/evil.sock}\n');
  await assert.rejects(doctor({ tree: env.tree }), coded('PROVIDER_LOCATION', shared, 2));
  await assert.rejects(runCommand('up', { tree: env.tree, 'run-store': store, 'grant-store': join(env.directory, 'grants') }),
    coded('PROVIDER_LOCATION', shared, 2));
  for (const command of ['down', 'gc']) {
    const outcome = await runCommand(command, { tree: env.tree, 'run-store': store }).catch((error: unknown) => error);
    assert.ok(outcome && typeof outcome === 'object');
    assert.notEqual('code' in outcome ? outcome.code : undefined, 'PROVIDER_LOCATION', command);
  }
  const preview = await runCommand('gc', { tree: env.tree, 'run-store': store });
  assert.ok(preview && typeof preview === 'object' && 'candidates' in preview);
  assert.deepEqual(preview.candidates, []);
  await assert.rejects(runCommand('down', { tree: env.tree, 'run-store': store }), coded('RUN_NOT_FOUND'));
  // A broken machine-owned file is the operator's to fix, and no command guesses past it.
  await env.private('bogus: 1\n');
  await assert.rejects(runCommand('gc', { tree: env.tree, 'run-store': store }), coded('INVALID_SETTINGS', env.privateFile, 2));
  await env.private();
  await env.machine('bogus: 1\n');
  await assert.rejects(runCommand('gc', { tree: env.tree, 'run-store': store }), coded('INVALID_SETTINGS'));
});

void test('an engine location that is not on this machine is refused with PROVIDER_REMOTE, in settings, flags and records', async (t) => {
  const env = await setup(t, { fixture: 'kiln' });
  const { reopenProvider, requireLocal } = await import('../src/run/providers.ts');
  const file = join(env.configHome, 'sbx', 'config.yaml');
  const remote = ['tcp://192.0.2.7:2375', 'tcp://127.0.0.1:2375', 'ssh://operator@example.invalid', 'https://example.invalid',
    'example.invalid:2376', '192.0.2.7:2375'];
  // Both the test types and the built-in Docker type refuse it, before the type's own schema is asked.
  for (const registry of [engines(), runtimeProviders]) {
    for (const socket of remote) {
      await env.machine(`providers:\n  far:\n    type: docker\n    socket: ${JSON.stringify(socket)}\n`);
      await assert.rejects(resolveProviders({ tree: env.tree, registry }), coded('PROVIDER_REMOTE', file, 5), socket);
      await env.machine();
      await env.private(`providers:\n  far:\n    type: docker\n    socket: ${JSON.stringify(socket)}\n`);
      await assert.rejects(resolveProviders({ tree: env.tree, registry }), coded('PROVIDER_REMOTE', env.privateFile, 5), socket);
      await env.private();
      await assert.rejects(resolveProviders({ tree: env.tree, registry, flags: engineFlags({ 'docker-socket': socket }) }),
        coded('PROVIDER_REMOTE'), socket);
      assert.throws(() => reopenProvider({ type: 'docker', options: { socket } }, registry), coded('PROVIDER_REMOTE'), socket);
    }
  }
  // No setting allows a remote engine.
  await env.machine('allowRemote: true\nproviders:\n  far: {type: docker, socket: "tcp://192.0.2.7:2375"}\n');
  await assert.rejects(resolveProviders({ tree: env.tree }), coded('INVALID_SETTINGS', file, 2));
  await env.machine();
  for (const command of ['up', 'down', 'gc']) {
    await assert.rejects(runCommand(command, { tree: env.tree, 'run-store': env.directory, 'docker-socket': 'tcp://192.0.2.7:2375' }),
      coded('PROVIDER_REMOTE'), command);
  }

  // A socket path, a context name and a type with no location are local.
  const registry = engines();
  for (const [type, options] of [['docker', { socket: '/machine/a.sock' }], ['kubernetes', { context: 'kind-sbx' }], ['native', {}]] as const) {
    requireLocal(registry.get(type), options);
  }
  assert.equal(reopenProvider({ type: 'docker', options: {} }, registry), undefined);
  assert.equal(reopenProvider({ type: 'docker', options: { socket: '/machine/a.sock' } }, registry)?.type, 'docker');
  assert.throws(() => reopenProvider({ type: 'gone', options: {} }, registry), coded('PROVIDER_UNKNOWN'));
});

void test('each bound port yields the record a grant and a journal keep: instance, type, version and options', async (t) => {
  const env = await setup(t, { fixture: 'kiln', global: 'providers:\n  here: {type: docker, socket: /machine/here.sock}\nbindings:\n  runtime: here\n' });
  const { builtinVersion } = await import('../src/run/providers.ts');
  const { builtinProviders } = await import('../src/wiring/index.ts');
  const native = { instance: 'native', type: 'native', version: builtinVersion, options: {} };
  assert.deepEqual((await resolveProviders({ tree: env.tree })).records, {
    runtime: { instance: 'here', type: 'docker', version: builtinVersion, options: { socket: '/machine/here.sock' } }, processes: native,
  });
  assert.deepEqual((await resolveProviders({ tree: env.tree, flags: engineFlags({ 'docker-socket': '/flag.sock' }) })).records.runtime,
    { instance: 'docker', type: 'docker', version: builtinVersion, options: { socket: '/flag.sock' } });
  assert.deepEqual(builtinProviders(), { runtime: { instance: 'docker', type: 'docker', version: builtinVersion, options: {} }, processes: native });
  // A type that states no version records none.
  assert.equal((await resolveProviders({ tree: env.tree, registry: engines() })).records.runtime.version, null);
});
