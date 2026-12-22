import type { TestContext } from 'node:test';
import type { Execute } from '../src/seed/client.ts';
import type { Report } from '../src/seed/contracts.ts';
import { type Capability, addedData, approved, compiled, doctorData, errorData, explained, failure as fault, listedData,
  port, recipes, reviewData, runtimePort, stateData, testedData } from './plugin-kind-contracts.ts';

type Box = Awaited<ReturnType<typeof sandbox>>;
interface InstallOptions { mode?: string; args?: string[]; passed?: 'test' | 'mark' | false; store?: string }
interface PluginLimits { limits?: { callMs: number } }
interface RuntimeOptions extends PluginLimits { state?: string; passed?: 'mark' | 'test' | false; tag?: string }
interface Query { verb: string; statement: string; command: Parameters<Execute>[1] }
interface DatabaseOptions { rows?: Record<string, object>; hook?(input: Pick<Query, 'verb' | 'statement'>): void }
interface SeedOptions { settings?: { rows: number }; timeoutMs?: number; signal?: AbortSignal; plugins?: PluginLimits & { store: string } }
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createListener } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv } from 'ajv';
import { checkRunners, runCheck } from '../src/checks/index.ts';
import { commands, dispatch } from '../src/commands/index.ts';
import { compilePlan } from '../src/plan/compiler.ts';
import { testPlugin } from '../src/plugins/check.ts';
import { ownedBy, pluginEvidence } from '../src/plugins/evidence.ts';
import { selectPlugin } from '../src/plugins/provider.ts';
import { ports } from '../src/plugins/protocol.ts';
import { checkRegistry, evidenceRegistry, runtimeRegistry } from '../src/plugins/runtime.ts';
import { addPlugin, recordConformance } from '../src/plugins/store.ts';
import { hashTree } from '../src/plugins/tree.ts';
import { listRecipes, loadRecipes } from '../src/recipes/index.ts';
import { listenerVerifier } from '../src/run/ownership.ts';
import { marks, objectName } from '../src/run/store.ts';
import { seedDatabase } from '../src/seed/index.ts';
import { readSource } from '../src/sources/index.ts';
import { checkTrust, enrollTrust, reviewTrust } from '../src/trust/index.ts';
import { resolveProviders } from '../src/wiring/index.ts';
import { listProviders } from '../src/wiring/report.ts';
import { runtimeConformance } from './conformance/runtime.ts';

const project = fileURLToPath(new URL('../', import.meta.url));
const bin = join(project, 'bin', 'sbx.ts');
const fixtures = join(project, 'test', 'fixtures', 'plugins');
import manifestSchema from '../schema/plugin-v1alpha1.json' with { type: 'json' };
import protocolSchema from '../schema/plugin-protocol-v1.json' with { type: 'json' };
const settingsHead = 'apiVersion: sbx.config/v1alpha1\n';
const canary = 'private-row-4815';

async function sandbox(t?: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sbx-plugin-kinds-')));
  t?.after(() => rm(root, { recursive: true, force: true }));
  const [tree, configHome, grantStore] = [join(root, 'tree'), join(root, 'config'), join(root, 'grants')];
  for (const path of [tree, join(configHome, 'sbx'), grantStore]) await mkdir(path, { recursive: true, mode: 0o700 });
  return {
    root, tree, configHome, grantStore, store: join(root, 'store'),
    settings: (text: string) => writeFile(join(configHome, 'sbx', 'config.yaml'), settingsHead + text),
  };
}

/**
 * Installs a copy of a fixture plug-in. `mode` and `args` replace the arguments in its manifest.
 * `passed: 'test'` runs `plugin test`, as an operator would. `passed: 'mark'` records a pass without
 * running it: a hostile fixture is marked so that the port's own refusal is what the test sees.
 */
async function install(box: Box, name: string, { mode = 'ok', args = [], passed = 'test', store = box.store }: InstallOptions = {}) {
  const source = join(box.root, `${name}-${mode}-${Math.random().toString(16).slice(2)}`, name);
  await cp(join(fixtures, name), source, { recursive: true });
  const file = join(source, 'sbx-plugin.yaml');
  const manifest = await readFile(file, 'utf8');
  await writeFile(file, manifest.replace(/main\.mts, ok[^\]]*/, ['main.mts', mode, ...args].join(', ')));
  const plugin = await addPlugin(store, source);
  if (passed === 'test') {
    const report = await testPlugin(store, name);
    assert.equal(report.selectable, true, JSON.stringify(report.checks.filter(({ status }) => status === 'failed')));
  }
  if (passed === 'mark') await recordConformance(store, plugin);
  return { ...plugin, source, store };
}

async function cli(...argv: string[]) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const exitCode = await dispatch(commands, argv, { launcher: bin, out: (text) => stdout.push(text), err: (text) => stderr.push(text) });
  const result: unknown = stdout[0] ? JSON.parse(stdout[0]) : undefined;
  return { exitCode, result, error: stderr[0] ? errorData(JSON.parse(stderr[0])).error : undefined };
}

const pluginRows = (capabilities: Capability[]) => capabilities.filter(({ kind }) => kind === 'plugin')
  .map(({ id, scope }) => [id, scope?.kind, scope?.version]);

void test('every plug-in kind has a row of methods, each with a request schema and a reply schema', () => {
  assert.deepEqual(Object.keys(ports).sort(), [...manifestSchema.properties.kind.enum].sort());
  assert.deepEqual(Object.fromEntries(Object.entries(ports).map(([kind, { port, methods }]) => [kind, [port, ...Object.keys(methods)]])), {
    reader: ['source reader', 'read'],
    'recipe-pack': ['recipe', 'recipes'],
    runtime: ['runtime', 'identify', 'plan', 'create', 'inspect', 'remove', 'image', 'start', 'state', 'exec', 'logs', 'find'],
    seeder: ['seeder', 'seed'],
    evidence: ['evidence', 'listeners'],
    check: ['check', 'check'],
    image: ['image source', 'resolve', 'build'],
  });
  const validate = new Ajv({ strict: true, strictTypes: false, strictRequired: false }).compile(manifestSchema);
  const base = { apiVersion: 'sbx.plugin/v1alpha1', name: 'sample', version: '1.0.0', command: ['node', 'main.js'] };
  for (const [kind, port] of Object.entries(ports)) {
    for (const [method, { validate: reply, request, optional }] of Object.entries(port.methods)) {
      assert.equal(typeof reply, 'function', method);
      assert.equal(typeof request, 'function', method);
      assert.ok(Object.hasOwn(protocolSchema.definitions, method) && Object.hasOwn(protocolSchema.definitions, method + 'Request'), method);
      assert.equal(Boolean(optional), (kind === 'runtime' && !['identify', 'plan', 'create', 'inspect', 'remove'].includes(method)) ||
        (kind === 'image' && method === 'build'));
    }
    const extra = kind === 'reader' ? { reads: ['Procfile'] } : kind === 'runtime' ? { capabilities: ['containers'] } : {};
    assert.equal(validate({ ...base, kind, ...extra }), true, kind);
  }
  assert.equal(validate({ ...base, kind: 'seeder', capabilities: ['containers'] }), false);
  assert.equal(validate({ ...base, kind: 'runtime' }), false);
  assert.equal(validate({ ...base, kind: 'runtime', capabilities: ['processes'] }), false);
  // No reply may carry a field the schema does not name.
  assert.equal(ports.check.methods.check?.validate({ passed: false, code: 'CHECK_NOT_OK', body: 'x' }), false);
  assert.equal(ports.evidence.methods.listeners?.validate({ complete: true, listeners: [], owned: true }), false);
  assert.equal(ports.seeder.methods.seed?.validate({ status: 'seeded', rows: 2, detail: canary }), false);
});

void test('a plug-in is selectable only after plugin test passed for its current hash', async (t) => {
  const box = await sandbox(t);
  const flags = ['--plugin-store', box.store];
  const reader = join(fixtures, 'procfile-reader');
  await writeFile(join(box.tree, 'Procfile'), 'web: node server.js\n');
  const request = { kind: 'plugin', reader: 'procfile-reader' };
  const plugins = { store: box.store };
  await addPlugin(box.store, reader);
  await assert.rejects(readSource(box.tree, request, { plugins }),
    (error) => fault(error).code === 'PLUGIN_UNTESTED' && fault(error).plugin === 'procfile-reader' && /plugin test procfile-reader/.test(fault(error).message));

  const tested = await cli('plugin', 'test', 'procfile-reader', ...flags);
  assert.deepEqual([tested.exitCode, testedData(tested.result).selectable, testedData(tested.result).suite, testedData(tested.result).conformance], [0, true, 1, 'ran']);
  assert.ok(testedData(tested.result).checks.some(({ id }) => id.startsWith('conformance/')));
  assert.ok(testedData(tested.result).skipped.every((text) => typeof text === 'string' && text.length > 0));
  const { sha256 } = await hashTree(reader);
  assert.deepEqual(JSON.parse(await readFile(join(box.store, 'procfile-reader.tested.json'), 'utf8')),
    { version: 1, name: 'procfile-reader', pluginVersion: '0.1.0', sha256, suite: 1 });
  assert.equal((await readSource(box.tree, request, { plugins })).workloads.length, 1);
  // The pass record is not a plug-in.
  assert.deepEqual(listedData((await cli('plugin', 'ls', ...flags)).result).plugins.map(({ name, tested }) => [name, tested]), [['procfile-reader', true]]);

  // A pass under an older suite does not count.
  const record = join(box.store, 'procfile-reader.tested.json');
  const passed = await readFile(record, 'utf8');
  await writeFile(record, passed.replace('"suite": 1', '"suite": 0'));
  await assert.rejects(readSource(box.tree, request, { plugins }), { code: 'PLUGIN_UNTESTED' });
  await writeFile(record, passed);

  // A changed file stops the plug-in, and the test of the changed directory fails.
  const main = join(box.store, 'procfile-reader', 'main.mts');
  const original = await readFile(main, 'utf8');
  await writeFile(main, original + '\n');
  await assert.rejects(readSource(box.tree, request, { plugins }), { code: 'PLUGIN_CHANGED' });
  const changed = await cli('plugin', 'test', 'procfile-reader', ...flags);
  assert.deepEqual([changed.exitCode, testedData(changed.result).selectable, testedData(changed.result).checks[0]?.code], [1, false, 'PLUGIN_CHANGED']);
  await writeFile(main, original);

  // A changed plug-in that is installed again starts untested.
  const copy = join(box.root, 'procfile-reader');
  await cp(reader, copy, { recursive: true });
  await writeFile(join(copy, 'main.mts'), original + '// changed\n');
  await cli('plugin', 'remove', 'procfile-reader', ...flags);
  await assert.rejects(readFile(record), { code: 'ENOENT' });
  await addPlugin(box.store, copy);
  await assert.rejects(readSource(box.tree, request, { plugins }), { code: 'PLUGIN_UNTESTED' });

  // A plug-in that fails a check is not recorded.
  const faulty = await install(box, 'faulty-reader', { mode: 'schema', passed: false, store: join(box.root, 'other') });
  const report = await testPlugin(faulty.store, 'faulty-reader');
  assert.equal(report.selectable, false);
  await assert.rejects(readSource(box.tree, { kind: 'plugin', reader: 'faulty-reader' }, { plugins: { store: faulty.store } }),
    { code: 'PLUGIN_UNTESTED' });
});

void test('the reference Procfile reader installs, passes plugin test and compiles a plan for a Procfile app', async (t) => {
  const box = await sandbox(t);
  const flags = ['--plugin-store', box.store];
  const reference = join(project, 'plugins', 'procfile-reader');
  await cp(join(project, 'test', 'fixtures', 'procfile-app'), box.tree, { recursive: true });
  const { added } = addedData((await cli('plugin', 'add', reference, ...flags)).result);
  assert.deepEqual([added.name, added.kind, added.version], ['procfile-reader', 'reader', '0.1.0']);
  assert.equal((await cli('plan', '--tree', box.tree, ...flags)).error?.code, 'PLUGIN_UNTESTED');
  const tested = await cli('plugin', 'test', 'procfile-reader', ...flags);
  assert.equal(tested.exitCode, 0);
  assert.ok(testedData(tested.result).checks.every(({ status }) => status === 'passed'));

  const { exitCode, result } = await cli('plan', '--explain', '--tree', box.tree, ...flags);
  assert.equal(exitCode, 0);
  const plan = explained(result);
  assert.deepEqual(plan.inventory.source, {
    kind: 'plugin', reader: 'procfile-reader', version: '0.1.0', sha256: added.sha256, reads: ['Procfile'], files: ['Procfile'],
  });
  assert.deepEqual(plan.inventory.workloads.map(({ id, command, location }) => [id, command.length, location.line]),
    [['web', 2, 1], ['worker', 3, 2]]);
  assert.deepEqual(plan.workloads.map(({ id, run }) => [id, run]), [['web', 'native'], ['worker', 'exclude']]);
  // The manifest and the program are the ones the plug-in guide shows.
  const manifest = await readFile(join(reference, 'sbx-plugin.yaml'), 'utf8');
  for (const line of ['name: procfile-reader', 'kind: reader', 'version: 0.1.0', 'command: [node, main.mts]', 'reads: [Procfile]']) {
    assert.ok(manifest.includes(line), line);
  }
  assert.equal((await readFile(join(reference, 'main.mts'), 'utf8')).split('\n').slice(1).join('\n'),
    (await readFile(join(fixtures, 'procfile-reader', 'main.mts'), 'utf8')).split('\n').slice(1).join('\n'));
});

void test('a recipe pack returns data only, between the repo and the built-in recipes', async (t) => {
  const box = await sandbox(t);
  const plugins = { store: box.store };
  await writeFile(join(box.tree, 'compose.yaml'), 'services:\n  cache:\n    image: valkey:8\n  db:\n    image: postgres:16\n');
  const before = await loadRecipes(box.tree, plugins);
  assert.deepEqual(before.sources, ['repo', 'builtin']);

  // An installed pack is not asked until it has passed.
  const pack = await install(box, 'sample-pack', { passed: false });
  assert.deepEqual((await loadRecipes(box.tree, plugins)).sources, ['repo', 'builtin']);
  const tested = await testPlugin(box.store, 'sample-pack');
  assert.equal(tested.selectable, true, JSON.stringify(tested.checks));
  assert.deepEqual(tested.checks.filter(({ id }) => id.startsWith('conformance/')).map(({ status }) => status),
    ['passed', 'passed', 'passed', 'skipped']);

  const set = await loadRecipes(box.tree, plugins);
  assert.deepEqual(set.sources, ['repo', 'pack', 'builtin']);
  assert.deepEqual(set.plugins, [{ name: 'sample-pack', kind: 'recipe-pack', version: '0.1.0', sha256: pack.sha256 }]);
  assert.deepEqual([set.match('valkey:8')?.source, set.match('valkey:8')?.pack], ['pack', 'sample-pack']);
  // Pack beats built-in, and repo beats pack.
  assert.equal(set.match('postgres:16')?.source, 'pack');
  assert.equal(set.match('postgres:16')?.generated?.[0]?.bytes, 16);
  assert.equal(set.match('redis:7')?.source, 'builtin');
  await mkdir(join(box.tree, '.sbx', 'recipes'), { recursive: true });
  await writeFile(join(box.tree, '.sbx', 'recipes', 'pg.yaml'),
    'apiVersion: recipe/v1alpha1\nimage: postgres\ngenerated:\n  - {key: POSTGRES_PASSWORD, bytes: 8, encoding: hex}\n');
  const shadowed = await loadRecipes(box.tree, plugins);
  assert.deepEqual([shadowed.match('postgres:16')?.source, shadowed.match('postgres:16')?.generated?.[0]?.bytes], ['repo', 8]);
  assert.equal(shadowed.match('valkey:8')?.source, 'pack');
  const listed = await listRecipes({ root: box.tree, plugins, workloads: [{ id: 'cache', image: 'valkey:8' }] });
  assert.deepEqual(listed.matches, [{ workload: 'cache', image: 'valkey:8', recipe: 'valkey', source: 'pack' }]);
  assert.deepEqual(listed.recipes.find(({ image }) => image === 'valkey'),
    { image: 'valkey', source: 'pack', pack: 'sample-pack', generated: [], ports: [{ target: 6379, protocol: 'tcp' }] });

  // The plan names the pack, so a grant can pin it. Without a store it names none.
  const plan = compiled(await compilePlan({ tree: box.tree, plugins }));
  assert.deepEqual(plan.plugins, set.plugins);
  assert.equal(compiled(await compilePlan({ tree: box.tree, plugins: { store: join(box.root, 'empty') } })).plugins, undefined);
  const { result } = await cli('recipes', '--tree', box.tree, '--plugin-store', box.store);
  assert.deepEqual(recipes(result).sources, ['repo', 'pack', 'builtin']);

  // A pack that returns too much, or more than recipe data, is refused.
  for (const [mode, code] of [['many', 'PLUGIN_RESPONSE'], ['huge', 'RECIPE_LIMIT'], ['command', 'RECIPE_INVALID'], ['file', 'RECIPE_INVALID']] as const) {
    const hostile = await install(box, 'sample-pack', { mode, passed: 'mark', store: join(box.root, 'store-' + mode) });
    await assert.rejects(loadRecipes(box.tree, { store: hostile.store }), { code }, mode);
    await assert.rejects(compilePlan({ tree: box.tree, plugins: { store: hostile.store } }), { code }, mode);
    assert.equal((await testPlugin(hostile.store, 'sample-pack')).selectable, false, mode);
  }
});

// A scripted `tinydb` client: the database container, as far as the seed steps can tell.
function tinydb({ rows = {}, hook }: DatabaseOptions = {}) {
  const tables = [
    { schema: 'public', name: 'people', columns: [{ name: 'id', type: 'int4', notNull: true }, { name: 'team', type: 'text', notNull: true }],
      unique: [{ columns: ['id'] }], foreignKeys: [{ columns: ['team'], schema: 'public', table: 'teams', references: ['label'], match: 'simple' }] },
    { schema: 'public', name: 'teams', columns: [{ name: 'label', type: 'text', notNull: true }], unique: [{ columns: ['label'] }], ref: 't-1' },
    { schema: 'public', name: 'audit', columns: [{ name: 'id', type: 'int4', notNull: true }], excluded: 'SEED_SYSTEM_TABLE' },
  ];
  const calls: Query[] = [];
  const print = (...lines: unknown[]) => ({ code: 0, stdout: lines.map((line) => JSON.stringify(line)).join('\n') + '\n', stderr: '' });
  const execute: Execute = async (argv, command) => {
    assert.deepEqual(argv.slice(0, 3), ['tinydb', '--json', '-c']);
    const statement = argv[3];
    assert.ok(statement);
    const [verb] = statement.split(' ');
    assert.ok(verb);
    calls.push({ verb, statement, command });
    await hook?.({ verb, statement });
    if (verb === 'CATALOG') return print(...tables);
    if (verb === 'COUNT') return print(0);
    if (verb === 'KEYS') return print([canary]);
    const name = /^INSERT "public"\."(\w+)"/.exec(statement)?.[1];
    assert.ok(name);
    const batch: unknown = JSON.parse(statement.slice(statement.indexOf('[')));
    assert.ok(Array.isArray(batch));
    return rows[name] ? print(rows[name]) : print({ status: 'seeded', rows: batch.length });
  };
  return { calls, execute, verbs: () => calls.map(({ verb }) => verb) };
}

void test('a seeder plug-in only builds statements and reads output, and the core runs the seed steps', async (t) => {
  const box = await sandbox(t);
  const plugins = { store: box.store };
  const settings = { database: 'db', seeder: 'sample-seeder', user: 'wren', name: 'shale', schemas: ['public'], seed: 1, rows: 2, tables: {} };
  const seed = async (db: ReturnType<typeof tinydb>, options: SeedOptions = {}) => {
    const report: Report = { seed: 7, tables: [] };
    const failure = await seedDatabase('sample-seeder', { ...settings, ...options.settings }, report, db.execute,
      options.signal ?? AbortSignal.timeout(30_000), options.timeoutMs, options.plugins ?? plugins).then(() => undefined, (error: unknown) => fault(error));
    return { report, failure };
  };
  await install(box, 'sample-seeder', { passed: false });
  assert.equal((await seed(tinydb())).failure?.code, 'PLUGIN_UNTESTED');
  const tested = await testPlugin(box.store, 'sample-seeder');
  assert.equal(tested.selectable, true, JSON.stringify(tested.checks));
  assert.equal(tested.skipped.length, 2);

  const db = tinydb();
  const { report, failure } = await seed(db);
  assert.ifError(failure);
  // The core ordered the tables by their foreign key, kept the report format and skipped what the dialect excludes.
  assert.deepEqual(report.tables, [
    { schema: 'public', table: 'audit', status: 'skipped', reason: 'SEED_SYSTEM_TABLE' },
    { schema: 'public', table: 'people', status: 'seeded', rows: 2 }, { schema: 'public', table: 'teams', status: 'seeded', rows: 2 },
  ]);
  assert.deepEqual(db.verbs(), ['CATALOG', 'COUNT', 'INSERT', 'COUNT', 'KEYS', 'INSERT']);
  assert.ok(db.calls[2]?.statement.startsWith('INSERT "public"."teams"') && db.calls[5]?.statement.includes(canary));
  // Every command went through the core's execute, with the core's deadline and signal.
  for (const { command } of db.calls) assert.ok(command.signal instanceof AbortSignal && command.timeoutMs > 0 && command.timeoutMs <= 120_000);
  assert.ok(!JSON.stringify(report).includes(canary));
  const again = tinydb();
  await seed(again);
  assert.deepEqual(again.calls.map(({ statement }) => statement), db.calls.map(({ statement }) => statement));

  // The core keeps the row limit and cancellation.
  const limited = await seed(tinydb(), { settings: { rows: 1001 } });
  assert.deepEqual(limited.report.tables.filter(({ table }) => table !== 'audit').map(({ reason }) => reason), ['SEED_LIMIT', 'SEED_LIMIT']);
  const controller = new AbortController();
  const stopping = tinydb({ hook: ({ verb, statement }) => { if (verb === 'COUNT' && statement.includes('people')) controller.abort(new Error('stop')); } });
  const stopped = await seed(stopping, { signal: controller.signal });
  assert.equal(stopped.failure?.message, 'stop');
  assert.equal(stopping.verbs().filter((verb) => verb === 'INSERT').length, 1);
  assert.equal(stopped.report.tables.find(({ table }) => table === 'people')?.reason, 'SEED_INTERRUPTED');

  // A row value where the table result belongs is refused, and it reaches neither the report nor the error.
  for (const rows of [{ people: { status: 'refused', sqlstate: '23505', detail: canary } }, { people: { status: canary } },
    { people: { status: 'refused', sqlstate: '23505', constraint: `Key (id)=(${canary})` } }]) {
    const leaked = await seed(tinydb({ rows }));
    assert.equal(leaked.failure?.code, 'PLUGIN_RESPONSE');
    assert.equal(leaked.failure?.plugin, 'sample-seeder');
    assert.ok(!JSON.stringify([leaked.report, leaked.failure?.message, { ...leaked.failure }]).includes(canary));
    assert.equal(leaked.report.tables.find(({ table }) => table === 'people')?.status, 'skipped');
  }
  // A database error is reported by its code alone.
  const refused = await seed(tinydb({ rows: { teams: { status: 'refused', sqlstate: '23514', constraint: 'teams_guard' } } }));
  assert.deepEqual(refused.report.tables.find(({ table }) => table === 'teams'),
    { schema: 'public', table: 'teams', status: 'skipped', reason: 'SEED_REFUSED', sqlstate: '23514', constraint: 'teams_guard' });

  // A plug-in that hangs fails the job. It does not hold the run.
  const hung = await install(box, 'sample-seeder', { mode: 'hang', passed: 'mark', store: join(box.root, 'store-hang') });
  const late = await seed(tinydb(), { plugins: { store: hung.store, limits: { callMs: 400 } } });
  assert.deepEqual([late.failure?.code, late.failure?.plugin], ['PLUGIN_TIMEOUT', 'sample-seeder']);

  // The overlay names the seeder. The plan records the plug-in, and an untested or absent one is refused there.
  await writeFile(join(box.tree, 'compose.yaml'), 'services:\n  db:\n    image: example.invalid/tinydb:1\n');
  const overlay = (seeder: string) => writeFile(join(box.tree, 'sandbox.yaml'), JSON.stringify({
    apiVersion: 'sandbox/v1alpha1', source: { kind: 'compose', path: 'compose.yaml' },
    jobs: { fill: { stage: 'beforeReady', seed: { database: 'db', seeder, user: 'wren', name: 'shale' } } },
  }));
  await overlay('sample-seeder');
  const plan = compiled(await compilePlan({ tree: box.tree, plugins }));
  assert.equal(plan.jobs?.[0]?.seed?.seeder, 'sample-seeder');
  assert.deepEqual(plan.plugins?.map(({ name, kind }) => [name, kind]), [['sample-seeder', 'seeder']]);
  await assert.rejects(compilePlan({ tree: box.tree, plugins: { store: hung.store.replace('store-hang', 'nowhere') } }), { code: 'PROVIDER_UNKNOWN' });
  await cli('plugin', 'remove', 'sample-seeder', '--plugin-store', box.store);
  await install(box, 'sample-seeder', { passed: false });
  await assert.rejects(compilePlan({ tree: box.tree, plugins }),
    (error) => fault(error).code === 'PLUGIN_UNTESTED' && fault(error).location?.file === 'sandbox.yaml');
});

// One runtime plug-in over one state file, opened the way the wiring opens it.
async function runtime(box: Box, mode = 'ok', { state = join(box.root, 'engine.json'), limits, passed = 'mark', tag = mode }: RuntimeOptions = {}) {
  const store = join(box.root, 'runtime-' + tag);
  const plugin = await install(box, 'sample-runtime', { mode, args: [state], passed, store });
  const registry = await runtimeRegistry({ store, ...limits && { limits } });
  const opened: ReturnType<typeof runtimePort>[] = [];
  return {
    ...plugin, state, registry,
    open() {
      const instance = runtimePort(registry.get('sample-runtime').open({}));
      opened.push(instance);
      return instance;
    },
    close: () => opened.forEach((item) => item.close()),
    objects: async () => Object.values(stateData(JSON.parse(await readFile(state, 'utf8').catch(() => '{"objects":{}}'))).objects),
  };
}

// Both steps for one neutral request, as the journal takes them.
const make = async (opened: ReturnType<typeof runtimePort>, kind: string, { name, labels }: ReturnType<typeof owned>, rest: object = {}) => {
  const [intent] = await opened.plan([{ kind, name, marks: labels, ...rest }]);
  assert.ok(intent);
  return opened.create(intent);
};
const loopbackEndpoint = (target: number) => ({ target, protocol: 'tcp', host: '127.0.0.1', port: 'auto' });

const owned = (logical = 'net') => {
  const run = { id: crypto.randomUUID(), storeId: crypto.randomUUID(), generation: crypto.randomUUID() };
  const resource = { token: crypto.randomUUID(), logical };
  return { name: objectName(run, resource), labels: marks(run, resource) };
};

void test('a runtime plug-in is selected through settings, and plugin test runs the checks that need no image', async (t) => {
  const box = await sandbox(t);
  const engine = await runtime(box, 'ok', { passed: false });
  t.after(engine.close);
  await writeFile(join(box.tree, 'compose.yaml'), 'services:\n  lamp:\n    image: busybox:1.37\n');
  await box.settings('bindings:\n  runtime: sample-runtime\n');
  const wiring = { tree: box.tree, configHome: box.configHome, pluginStore: engine.store };
  // Bound but untested: the plug-in is listed and refused.
  await assert.rejects(resolveProviders(wiring), (error) => fault(error).code === 'PLUGIN_UNTESTED' && /config\.yaml$/.test(fault(error).location?.file ?? ''));
  assert.throws(() => engine.open(), { code: 'PLUGIN_UNTESTED' });

  const tested = await testPlugin(engine.store, 'sample-runtime');
  assert.equal(tested.selectable, true, JSON.stringify(tested.checks));
  assert.deepEqual(tested.checks.filter(({ id }) => id.startsWith('conformance/')).map(({ id, status }) => [id.slice(12, 24), status]),
    [['declares-kno', 'passed'], ['names-one-en', 'passed'], ['plans-a-stab', 'passed'], ['refuses-an-e', 'passed']]);
  assert.match(tested.skipped[0] ?? '', /need an image on a real engine/);
  assert.deepEqual(await engine.objects(), [], 'plugin test removes what it creates');

  const bound = await resolveProviders(wiring);
  assert.deepEqual([bound.runtime.instance.type, bound.runtime.source.layer, bound.runtime.capabilities.includes('find')],
    ['sample-runtime', 'global', true]);
  assert.deepEqual(bound.records.runtime, { instance: 'sample-runtime', type: 'sample-runtime', version: '0.1.0', options: {} });
  assert.deepEqual(bound.plugins, [{ port: 'runtime', name: 'sample-runtime', kind: 'runtime', version: '0.1.0', sha256: engine.sha256 }]);
  const listed = await listProviders(wiring);
  assert.deepEqual(listed.ports[0]?.types, ['apple', 'docker', 'kubernetes', 'podman', 'sample-runtime']);
  // A checkout can ask but not grant: the repo's shared settings cannot put a plug-in on the port.
  await mkdir(join(box.tree, '.sbx'), { recursive: true });
  for (const text of ['bindings:\n  runtime: sample-runtime\n', 'bindings:\n  runtime: {type: sample-runtime}\n',
    'profiles:\n  ci:\n    bindings:\n      runtime: sample-runtime\n']) {
    await box.settings('');
    await writeFile(join(box.tree, '.sbx', 'config.yaml'), settingsHead + text);
    await assert.rejects(resolveProviders({ ...wiring, ...text.startsWith('profiles') && { profile: 'ci' } }),
      (error) => fault(error).code === 'PLUGIN_BINDING' && fault(error).location?.file === '.sbx/config.yaml', text);
  }
  // The machine's own binding still wins over the repo's.
  await box.settings('profiles:\n  ci:\n    bindings:\n      runtime: sample-runtime\n');
  await rm(join(box.tree, '.sbx'), { recursive: true });
  await box.settings('bindings:\n  runtime: sample-runtime\n');
  // Without the store the name means nothing, and the built-in registry is unchanged.
  await assert.rejects(resolveProviders({ ...wiring, pluginStore: join(box.root, 'nowhere') }), { code: 'PROVIDER_UNBOUND' });

  const opened = runtimePort(bound.open('runtime'));
  t.after(() => opened.close());
  assert.equal(await opened.identify(), 'sample-runtime:engine-one');
  const network = owned();
  const { id } = await make(opened, 'network', network);
  assert.deepEqual((await opened.inspect('network', id))?.labels, network.labels);
  const volume = owned('data');
  const container = owned('lamp');
  const made = await make(opened, 'workload', container, {
    image: (await opened.image('busybox:1.37')).id, argv: ['sleep', '60'], env: { LAMP: 'lit' },
    network: { id, aliases: ['lamp'] }, mounts: [], endpoints: [loopbackEndpoint(8080)],
  });
  const expected = { id: made.id, labels: container.labels };
  assert.deepEqual((await opened.start(made.id, expected)).map(({ host, target }) => [host, target]), [['127.0.0.1', 8080]]);
  assert.deepEqual(await opened.state(made.id, expected), { running: true, exitCode: 0 });
  assert.equal((await opened.exec(made.id, expected, ['echo', 'lit'])).stdout, 'lit\n');
  assert.equal(await opened.logs(made.id, expected), '');
  // The core confirms the exact ID and marks itself before each call. The plug-in is not asked to.
  // Omitted claims are intentionally passed at the JavaScript caller boundary.
  const invalidClaim = async (method: 'remove' | 'exec' | 'start', args: unknown[]) => {
    const result: unknown = Reflect.apply(opened[method], opened, args);
    await result;
  };
  for (const claim of [{ ...expected, labels: volume.labels }, { ...expected, id: id }, undefined]) {
    await assert.rejects(invalidClaim('remove', ['container', made.id, claim]), { code: 'OWNERSHIP_MISMATCH' });
    await assert.rejects(invalidClaim('exec', [made.id, claim, ['true']]), { code: 'OWNERSHIP_MISMATCH' });
    await assert.rejects(invalidClaim('start', [made.id, claim]), { code: 'OWNERSHIP_MISMATCH' });
  }
  assert.equal((await engine.objects()).length, 2);
  await assert.rejects(opened.exec(made.id, expected, ['true'], { signal: AbortSignal.abort() }), { name: 'AbortError' });
  await opened.remove('container', made.id, expected);
  await assert.rejects(opened.start(made.id, expected), { code: 'OWNERSHIP_MISMATCH' });
  assert.equal(await opened.state(made.id, expected), null);
  assert.equal(await opened.logs(made.id, expected), '');
  await opened.remove('network', id, { id, labels: network.labels });
  assert.deepEqual(await engine.objects(), []);

  // The grant pins a bound runtime plug-in by version and hash, and the review shows it.
  const authority = { grantStore: box.grantStore, launcher: bin, pluginStore: engine.store, providers: bound.records, plugins: bound.plugins };
  const review = reviewData(await reviewTrust({ tree: box.tree }, authority));
  assert.deepEqual(review.capabilities.filter(({ kind }) => kind === 'plugin'),
    [{ kind: 'plugin', id: 'sample-runtime', scope: { kind: 'runtime', version: '0.1.0', sha256: engine.sha256 } }]);
  assert.deepEqual(review.providers?.runtime, { type: 'sample-runtime', version: '0.1.0', instance: 'sample-runtime' });
  await enrollTrust({ tree: box.tree }, authority, review.reviewId);
  assert.equal(approved(await checkTrust({ tree: box.tree }, authority)).approved, true);
  assert.ok(bound.plugins[0]);
  await assert.rejects(checkTrust({ tree: box.tree }, { ...authority, plugins: [{ ...bound.plugins[0], sha256: '0'.repeat(64) }] }),
    { code: 'TRUST_PLUGIN' });
});

void test('doctor finds a bound runtime plug-in in the store that --plugin-store names', async (t) => {
  const box = await sandbox(t);
  const engine = await runtime(box);
  t.after(engine.close);
  await writeFile(join(box.tree, 'compose.yaml'), 'services:\n  lamp:\n    image: busybox:1.37\n');
  await box.settings('bindings:\n  runtime: sample-runtime\n');
  const before = process.env['XDG_CONFIG_HOME'];
  process.env['XDG_CONFIG_HOME'] = box.configHome;
  t.after(() => (before === undefined ? delete process.env['XDG_CONFIG_HOME'] : (process.env['XDG_CONFIG_HOME'] = before)));

  const found = await cli('doctor', '--tree', box.tree, '--plugin-store', engine.store);
  const entry = doctorData(found.result).prerequisites.find(({ id }) => id === 'sample-runtime');
  assert.deepEqual([found.exitCode, entry?.instance, entry?.source?.layer, entry?.status], [0, 'sample-runtime', 'global', 'ready']);
  // Another store does not hold the plug-in, so the binding names nothing there.
  const absent = await cli('doctor', '--tree', box.tree, '--plugin-store', join(box.root, 'nowhere'));
  assert.deepEqual([absent.exitCode, absent.error?.code], [2, 'PROVIDER_UNBOUND']);
});

void test('the core refuses what a hostile runtime plug-in returns', async (t) => {
  const box = await sandbox(t);
  const open = async (mode: string, options: RuntimeOptions = {}) => {
    const engine = await runtime(box, mode, { state: join(box.root, mode + '.json'), ...options });
    t.after(engine.close);
    return { engine, opened: engine.open() };
  };

  // An intent for another object is refused before anything is created or journaled.
  const replan = await open('replan');
  await assert.rejects(make(replan.opened, 'network', owned()),
    (error) => fault(error).code === 'ENGINE_OPERATION' && fault(error).refused === true && fault(error).plugin === 'sample-runtime');
  assert.deepEqual(await replan.engine.objects(), []);

  // An object that does not carry this run's exact marks is never taken as its own.
  const foreign = await open('foreign');
  await assert.rejects(make(foreign.opened, 'network', owned()), { code: 'OWNERSHIP_MISMATCH' });
  const [left] = await foreign.engine.objects();
  assert.ok(left);
  await assert.rejects(foreign.opened.remove('network', left.id, { id: left.id, labels: owned().labels }), { code: 'OWNERSHIP_MISMATCH' });
  assert.equal((await foreign.engine.objects()).length, 1, 'the foreign object is left alone');

  // A lookup reply is checked again, mark by mark.
  const loose = await open('unmarked-find');
  const [mine, other] = [owned(), owned()];
  await make(loose.opened, 'network', mine);
  await make(loose.opened, 'network', other);
  await assert.rejects(loose.opened.find('network', mine.labels), { code: 'ENGINE_RESPONSE' });
  await assert.rejects(loose.opened.find('network', {}), { code: 'ENGINE_RESPONSE' });

  // The core refuses engine options and a wider endpoint itself, before the plug-in is asked. It creates
  // only an intent this runtime planned, unchanged.
  const strict = await open('ok', { state: join(box.root, 'strict.json'), tag: 'strict' });
  const plain = owned();
  const asked = { kind: 'network', name: plain.name, marks: plain.labels };
  await assert.rejects(strict.opened.plan([{ ...asked, engineOptions: { privileged: true } }]), { code: 'ENGINE_OPTIONS', refused: true });
  await assert.rejects(strict.opened.plan([{ ...asked, kind: 'workload', endpoints: [{ ...loopbackEndpoint(80), host: '0.0.0.0' }] }]),
    { code: 'ENGINE_REQUEST', refused: true });
  await assert.rejects(strict.opened.plan([asked, asked]), { code: 'ENGINE_OPERATION', refused: true });
  const [intent] = await strict.opened.plan([{ ...asked, engineOptions: {} }]);
  assert.ok(intent);
  assert.deepEqual([intent.engine, intent.kind, intent.name], ['sample-runtime', 'network', plain.name]);
  for (const forged of [{ ...intent, marks: owned().labels }, { ...intent, name: owned().name }, { ...intent, privileged: true }, null]) {
    await assert.rejects(strict.opened.create(forged), { code: 'ENGINE_OPERATION', refused: true });
  }
  assert.ok('marks' in intent && intent.marks && typeof intent.marks === 'object');
  Object.assign(intent.marks, { changed: 'after planning' });
  await assert.rejects(strict.opened.create(intent), { code: 'ENGINE_OPERATION', refused: true });
  assert.deepEqual(await strict.engine.objects(), []);

  // A publication on every interface is refused.
  const wide = await open('wildcard');
  const network = owned();
  const { id: networkId } = await make(wide.opened, 'network', network);
  const lamp = owned('lamp');
  const request = { network: { id: networkId, aliases: ['lamp'] }, mounts: [], endpoints: [loopbackEndpoint(80)] };
  const { id } = await make(wide.opened, 'workload', lamp, request);
  await assert.rejects(wide.opened.start(id, { id, labels: lamp.labels }),
    (error) => fault(error).code === 'ENGINE_PUBLICATION' && /127\.0\.0\.1/.test(fault(error).message));

  // The identity must be the plug-in's own.
  const anonymous = await open('anonymous');
  await assert.rejects(anonymous.opened.identify(), { code: 'ENGINE_RESPONSE' });

  // A hung or dead plug-in is an unreachable engine. The next call starts it again, so cleanup still runs.
  const state = join(box.root, 'shared.json');
  const healthy = await open('ok', { state });
  const kept = owned();
  const { id: keptId } = await make(healthy.opened, 'network', kept);
  for (const [mode, pluginCode] of [['hang', 'PLUGIN_TIMEOUT'], ['die', 'PLUGIN_EXITED']] as const) {
    const broken = await open(mode, { state, limits: { callMs: 400 } });
    await assert.rejects(make(broken.opened, 'network', owned()),
      (error) => fault(error).code === 'ENGINE_UNAVAILABLE' && fault(error).pluginCode === pluginCode && fault(error).refused === undefined, mode);
    assert.equal(await broken.opened.identify(), 'sample-runtime:engine-one');
    assert.deepEqual((await broken.opened.find('network', kept.labels)).map((item) => item.id), [keptId]);
    // Cleanup of what the journal recorded goes through the same plug-in, started again.
    if (mode === 'die') {
      await broken.opened.remove('network', keptId, { id: keptId, labels: kept.labels });
      assert.equal(await broken.opened.inspect('network', keptId), null);
    }
  }
});

// The whole runtime suite, driven through the run journal, against the plug-in fixture.
const conformanceBox = await sandbox();
after(() => rm(conformanceBox.root, { recursive: true, force: true }));
const conformanceEngine = runtime(conformanceBox);
runtimeConformance('a runtime plug-in', { open: async () => (await conformanceEngine).open(), timeout: 120_000 });

void test('an evidence plug-in is bound through settings, and anything but a well-formed positive is unknown', async (t) => {
  const box = await sandbox(t);
  const handle = { guard: 4100, monitor: 4000, pid: 4101 };
  const leader = { pid: 4100, group: 4100, parent: 4000 };
  const mine = { pid: 4101, group: 4100 };
  assert.equal(ownedBy(handle, { complete: true, leader, listeners: [mine] }), true);
  assert.equal(ownedBy(handle, { complete: true, leader, listeners: [mine, { pid: 9, group: 9 }] }), false);
  assert.equal(ownedBy(handle, { complete: true, leader, listeners: [] }), false);
  for (const reply of [{ complete: false, leader, listeners: [mine] }, { complete: true, listeners: [mine] },
    { complete: true, leader: { ...leader, parent: 1 }, listeners: [mine] }, { complete: true, leader: { ...leader, group: 7 }, listeners: [mine] }]) {
    assert.throws(() => ownedBy(handle, reply), /Incomplete/);
  }

  // The fixture reads the real process table, so `plugin test` runs the whole evidence suite on it.
  const plugin = await install(box, 'sample-evidence', { passed: false });
  await box.settings('bindings:\n  evidence: sample-evidence\n');
  const wiring = { tree: box.tree, configHome: box.configHome, pluginStore: box.store };
  await assert.rejects(resolveProviders(wiring), { code: 'PLUGIN_UNTESTED' });
  const tested = await testPlugin(box.store, 'sample-evidence');
  assert.equal(tested.selectable, true, JSON.stringify(tested.checks));
  assert.equal(tested.checks.filter(({ id, status }) => id.startsWith('conformance/') && status === 'passed').length, 5);

  const bound = await resolveProviders(wiring);
  assert.deepEqual([bound.evidence.type, bound.evidence.source.layer], ['sample-evidence', 'global']);
  assert.deepEqual(bound.plugins, [{ port: 'evidence', name: 'sample-evidence', kind: 'evidence', version: '0.1.0', sha256: plugin.sha256 }]);
  assert.deepEqual(bound.records, (await resolveProviders({ tree: box.tree, pluginStore: box.store, configHome: join(box.root, 'none') })).records);
  const listed = await listProviders(wiring);
  const evidence = listed.ports.find(({ port }) => port === 'evidence');
  assert.ok(evidence && 'bound' in evidence && evidence.bound);
  assert.deepEqual(evidence, {
    port: 'evidence', configurable: true, types: ['darwin', 'linux', 'sample-evidence'],
    bound: { type: 'sample-evidence', binding: 'sample-evidence', source: evidence.bound.source, overridden: ['builtin'] },
  });
  assert.deepEqual(listed.ignored, []);
  // The repo's shared settings cannot bind the port to a plug-in. They may still name a platform source.
  await box.settings('');
  await mkdir(join(box.tree, '.sbx'), { recursive: true });
  await writeFile(join(box.tree, '.sbx', 'config.yaml'), settingsHead + 'bindings:\n  evidence: sample-evidence\n');
  await assert.rejects(resolveProviders(wiring), (error) => fault(error).code === 'PLUGIN_BINDING' && fault(error).location?.line === 3);
  const shared = (await listProviders(wiring)).ports.find(({ port }) => port === 'evidence');
  assert.ok(shared && 'error' in shared);
  assert.deepEqual([shared.bound, shared.error.code], [null, 'PLUGIN_BINDING']);
  await writeFile(join(box.tree, '.sbx', 'config.yaml'), settingsHead + `bindings:\n  evidence: ${process.platform === 'linux' ? 'linux' : 'darwin'}\n`);
  assert.equal((await resolveProviders(wiring)).evidence.source.layer, 'shared');
  await rm(join(box.tree, '.sbx'), { recursive: true });
  // The default is the platform's own source, and an unknown name is refused.
  const plain = await resolveProviders({ tree: box.tree, pluginStore: box.store, configHome: join(box.root, 'none') });
  assert.deepEqual([plain.evidence.type, plain.evidence.source.layer, plain.plugins], [process.platform === 'linux' ? 'linux' : 'darwin', 'builtin', []]);
  await box.settings('bindings:\n  evidence: sonar\n');
  await assert.rejects(resolveProviders(wiring), { code: 'PROVIDER_UNKNOWN' });

  // A foreign listener: this test process is in no guarded group.
  const source = bound.open('evidence');
  function isSource(value: unknown): value is ReturnType<typeof pluginEvidence> {
    return !!value && typeof value === 'object' && 'listenerOwned' in value && typeof value.listenerOwned === 'function' &&
      'close' in value && typeof value.close === 'function' && 'plugin' in value && 'type' in value;
  }
  assert.ok(isSource(source));
  t.after(() => source.close());
  const server = createListener();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const mineHere = { guard: process.pid, monitor: process.ppid, pid: process.pid };
  const answer = await source.listenerOwned(mineHere, port(server), AbortSignal.timeout(20_000)).catch(() => 'unknown');
  assert.notEqual(answer, true);

  // A plug-in that hangs, says its picture is incomplete or adds a field of its own leaves the answer unknown.
  for (const mode of ['hang', 'partial', 'malformed']) {
    const store = join(box.root, 'evidence-' + mode);
    await install(box, 'sample-evidence', { mode, passed: 'mark', store });
    const hostile = pluginEvidence(await selectPlugin('evidence', 'sample-evidence', { store }), { callMs: mode === 'hang' ? 400 : 8_000 });
    t.after(() => hostile.close());
    await assert.rejects(hostile.listenerOwned(mineHere, port(server), AbortSignal.timeout(20_000)), /Incomplete listener ownership/, mode);
    // The verifier that guards every endpoint reads that as not owned.
    const verify = listenerVerifier(hostile.listenerOwned);
    const child = { closed: false, guard: process.pid, pid: process.pid, identity: { pid: process.ppid } };
    assert.notEqual(await verify(child, port(server), AbortSignal.timeout(20_000)).catch(() => false), true, mode);
  }
  await assert.rejects(pluginEvidence(await selectPlugin('evidence', 'sample-evidence', { store: box.store }))
    .listenerOwned(mineHere, 1, AbortSignal.abort()), /Incomplete/);

  // A plug-in that claims every listener fails the suite, so it can never be bound.
  const claim = join(box.root, 'evidence-claim');
  await install(box, 'sample-evidence', { mode: 'claim', passed: false, store: claim });
  const report = await testPlugin(claim, 'sample-evidence');
  assert.equal(report.selectable, false);
  assert.ok(report.checks.some(({ id, status }) => id.startsWith('conformance/answers-false') && status === 'failed'));
  await box.settings('bindings:\n  evidence: sample-evidence\n');
  await assert.rejects(resolveProviders({ ...wiring, pluginStore: claim }), { code: 'PLUGIN_UNTESTED' });
  assert.deepEqual((await evidenceRegistry({ store: claim })).types(), ['darwin', 'linux', 'sample-evidence']);
});

void test('a check runner judges a response the core fetched, and answers pass or fail with a code only', async (t) => {
  const box = await sandbox(t);
  const secret = 'bearer-7f3a';
  const server = createServer((request, response) => {
    response.setHeader('set-cookie', 'session=' + secret);
    response.statusCode = request.url === '/missing' ? 404 : 200;
    response.end(JSON.stringify(request.url === '/good' ? { ok: true } : { ok: false, token: secret }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${port(server)}`;
  const ask = async (store: string, path: string, options: PluginLimits = {}) => {
    // The stage's own path: the check names its runner, and the runner comes from the check registry.
    const runners = await checkRegistry({ store, ...options });
    assert.deepEqual(runners.types(), ['command', 'http', 'sample-check']);
    const check: import('../src/checks/contracts.ts').HttpCheck = {
      id: 'api', location: { file: 'sandbox.yaml' }, runner: 'sample-check',
      argv: undefined, environment: {}, references: [],
      url: { kind: 'reference', phase: 'hostEndpoint', target: 'web', field: 'origin',
        namespace: 'services', path: 'services.web.origin', type: 'string', domain: 'string' },
    };
    return runCheck(check, {
      values: { value: () => origin + path, argv: () => assert.fail('unexpected argv') },
      workloads: new Map(), timeoutMs: 20_000, endpoint: async () => undefined,
      start: async () => assert.fail('unexpected start'), wait: async () => assert.fail('unexpected wait'),
      run: { id: 'fixture', generation: 'one' }, signal: AbortSignal.timeout(20_000),
      target: () => ({ origin, port: port(server), current: () => true }),
    }, runners);
  };
  await install(box, 'sample-check', { passed: false });
  await assert.rejects(ask(box.store, '/good'), { code: 'PLUGIN_UNTESTED' });
  const tested = await testPlugin(box.store, 'sample-check');
  assert.equal(tested.selectable, true, JSON.stringify(tested.checks));

  assert.deepEqual(await ask(box.store, '/good'), { actualStatus: 200, expectedStatus: 200 });
  // The built-in registry holds no plug-in, and a plug-in cannot take a built-in runner's name.
  assert.deepEqual(checkRunners.types(), ['command', 'http']);
  assert.deepEqual(await ask(box.store, '/bad'), { code: 'CHECK_NOT_OK', actualStatus: 200, expectedStatus: 200 });
  // The core compares the status itself, before the runner is asked.
  assert.deepEqual(await ask(box.store, '/missing'), { code: 'CHECK_STATUS', actualStatus: 404, expectedStatus: 200 });

  const variant = async (mode: string) => (await install(box, 'sample-check', { mode, passed: 'mark', store: join(box.root, 'check-' + mode) })).store;
  // The runner is sent the check ID, the status and the body. It gets no header, URL or environment.
  assert.equal((await ask(await variant('keys'), '/bad')).code, 'CHECK_GOT_BODY_ID_STATUS');
  // A reply that repeats the body, as a field or as the code, fails the check and is not kept.
  for (const mode of ['leak', 'wordy']) {
    const result = await ask(await variant(mode), '/bad');
    assert.deepEqual(result, { code: 'CHECK_RUNNER', actualStatus: 200, expectedStatus: 200 }, mode);
    assert.ok(!JSON.stringify(result).includes(secret));
  }
  assert.equal((await ask(await variant('hang'), '/good', { limits: { callMs: 400 } })).code, 'CHECK_RUNNER');

  // The overlay names the runner on an HTTP check. The plan and the grant record it.
  await writeFile(join(box.tree, 'sandbox.yaml'), JSON.stringify({
    apiVersion: 'sandbox/v1alpha1', source: { kind: 'overlay' },
    services: { web: { run: 'native', workload: {}, argv: [process.execPath, 'server.js'], endpoint: { port: 'auto' } } },
    checks: { api: { url: '${services.web.origin}/good', runner: 'sample-check' } },
  }));
  const plugins = { store: box.store };
  const plan = compiled(await compilePlan({ tree: box.tree, plugins }));
  assert.equal(plan.checks?.[0]?.runner, 'sample-check');
  assert.deepEqual(plan.plugins?.map(({ name, kind }) => [name, kind]), [['sample-check', 'check']]);
  const authority = { grantStore: box.grantStore, launcher: bin, pluginStore: box.store, executableDirs: [dirname(process.execPath)] };
  const review = reviewData(await reviewTrust({ tree: box.tree }, authority));
  assert.deepEqual(pluginRows(review.capabilities), [['sample-check', 'check', '0.1.0']]);
  assert.equal(review.capabilities.find(({ kind }) => kind === 'check')?.scope?.runner, 'sample-check');
  await assert.rejects(compilePlan({ tree: box.tree, plugins: { store: join(box.root, 'check-keys').replace('keys', 'none') } }),
    { code: 'PLUGIN_NOT_INSTALLED' });
  // A command check takes no runner.
  await writeFile(join(box.tree, 'sandbox.yaml'), JSON.stringify({
    apiVersion: 'sandbox/v1alpha1', source: { kind: 'overlay' }, checks: { api: { argv: ['true'], runner: 'sample-check' } },
  }));
  await assert.rejects(compilePlan({ tree: box.tree, plugins }), { code: 'INVALID_OVERLAY' });
});

void test('every plug-in a plan uses is pinned in the grant, and a changed one needs a new test and a new review', async (t) => {
  const box = await sandbox(t);
  const flags = ['--plugin-store', box.store];
  const pack = await install(box, 'sample-pack');
  await install(box, 'sample-seeder');
  await install(box, 'sample-check');
  await writeFile(join(box.tree, 'compose.yaml'), 'services:\n  cache:\n    image: valkey:8\n  db:\n    image: example.invalid/tinydb:1\n');
  await writeFile(join(box.tree, 'sandbox.yaml'), JSON.stringify({
    apiVersion: 'sandbox/v1alpha1', source: { kind: 'compose', path: 'compose.yaml' },
    services: { web: { run: 'native', workload: {}, argv: [process.execPath, 'server.js'], endpoint: { port: 'auto' } } },
    jobs: { fill: { stage: 'beforeReady', seed: { database: 'db', seeder: 'sample-seeder', user: 'wren', name: 'shale' } } },
    checks: { api: { url: '${services.web.origin}/', runner: 'sample-check' } },
  }));
  const authority = { grantStore: box.grantStore, launcher: bin, pluginStore: box.store, executableDirs: [dirname(process.execPath)] };
  const review = reviewData(await reviewTrust({ tree: box.tree }, authority));
  assert.deepEqual(pluginRows(review.capabilities),
    [['sample-check', 'check', '0.1.0'], ['sample-pack', 'recipe-pack', '0.1.0'], ['sample-seeder', 'seeder', '0.1.0']]);
  assert.equal(review.capabilities.find(({ id }) => id === 'sample-pack')?.scope?.sha256, pack.sha256);
  await enrollTrust({ tree: box.tree }, authority, review.reviewId);
  assert.equal(approved(await checkTrust({ tree: box.tree }, authority)).grantId, review.reviewId);

  // A changed pack: the same name and version, other bytes.
  await writeFile(join(pack.source, 'main.mts'), await readFile(join(pack.source, 'main.mts'), 'utf8') + '// changed\n');
  await cli('plugin', 'remove', 'sample-pack', ...flags);
  assert.equal((await cli('plugin', 'add', pack.source, ...flags)).exitCode, 0);
  // Untested, it is not asked at all. The plan then asks for less than the grant holds.
  assert.deepEqual(pluginRows(approved(await checkTrust({ tree: box.tree }, authority)).capabilities).map(([name]) => name),
    ['sample-check', 'sample-seeder']);
  assert.equal((await cli('plugin', 'test', 'sample-pack', ...flags)).exitCode, 0);
  // Tested, it is still outside the grant, and it is not started.
  await assert.rejects(checkTrust({ tree: box.tree }, authority), { code: 'TRUST_PLUGIN', plugin: 'sample-pack' });
  const second = reviewData(await reviewTrust({ tree: box.tree }, authority));
  assert.notEqual(second.reviewId, review.reviewId);
  assert.notEqual(second.capabilities.find(({ id }) => id === 'sample-pack')?.scope?.sha256, pack.sha256);
  await enrollTrust({ tree: box.tree }, authority, second.reviewId);
  assert.equal(approved(await checkTrust({ tree: box.tree }, authority)).grantId, second.reviewId);

  // A plan that uses no plug-in has no plug-in rows, with or without a store.
  await rm(join(box.tree, 'sandbox.yaml'));
  await writeFile(join(box.tree, 'compose.yaml'), 'services:\n  cache:\n    image: redis:7\n');
  const bare = reviewData(await reviewTrust({ tree: box.tree }, { ...authority, pluginStore: join(box.root, 'empty') }));
  assert.deepEqual(pluginRows(bare.capabilities), []);
});

void test('seeder exchange rejects out-of-phase answers before using untrusted output', async t => {
  const { selectPlugin } = await import('../src/plugins/provider.ts');
  const { pluginDialect } = await import('../src/plugins/seeder.ts');
  const { maxStatement } = await import('../src/seed/client.ts');
  const box = await sandbox(t);
  await install(box, 'sample-seeder', { passed: 'mark' });
  const provider = await selectPlugin('seeder', 'sample-seeder', { store: box.store });
  const session = await provider.open();
  t.after(() => session.close());
  const settings = { schemas: ['public'], file: 'fixture.db', rows: 1, tables: {} };
  const calls: string[][] = [];
  let build: import('../src/plugins/methods.ts').SeedReply = { tables: [] };
  let parsed: import('../src/plugins/methods.ts').SeedReply = { hasRows: false };
  const dialect = pluginDialect({ ...session, seed: async step => {
    assert.deepEqual(step.settings, { schemas: ['public'], file: 'fixture.db' });
    return step.phase === 'build' ? build : parsed;
  } }, 'test');
  const query = dialect.connect(settings, async argv => {
    calls.push([...argv]);
    return { code: 0, stdout: '', stderr: '' };
  }, AbortSignal.timeout(5000));
  const catalog = () => dialect.catalog(query, settings);
  await assert.rejects(catalog(), { code: 'SEED_RESPONSE' });
  build = { argv: ['client', 'x'.repeat(maxStatement + 1)] };
  await assert.rejects(catalog(), { code: 'SEED_STATEMENT_LIMIT' });
  assert.equal(calls.length, 0);
  build = { argv: ['client'] };
  await assert.rejects(catalog(), { code: 'SEED_RESPONSE' });
  parsed = { failed: '42000' };
  await assert.rejects(catalog(), { code: 'SEED_QUERY', sqlstate: '42000' });
  assert.deepEqual(calls, [['client'], ['client']]);
});

void test('check runner closes cancelled sessions and propagates unexpected failures', async t => {
  const { selectPlugin } = await import('../src/plugins/provider.ts');
  const { checkRunner } = await import('../src/plugins/check-runner.ts');
  const box = await sandbox(t);
  await install(box, 'sample-check', { passed: 'mark' });
  const provider = await selectPlugin('check', 'sample-check', { store: box.store });
  const input = { status: 200, body: '{}' };
  let closed = 0;
  const wrapped = { ...provider, open: async () => {
    const session = await provider.open();
    return { ...session, close: async () => { closed++; return session.close(); },
      check: async () => ({ passed: false }) };
  } };
  assert.equal(await checkRunner(wrapped, 'test')(input), 'CHECK_RUNNER');
  const cancelled = { ...wrapped, open: async () => ({ ...await wrapped.open(),
    check: () => new Promise<{ passed: boolean }>(() => {}) }) };
  await assert.rejects(checkRunner(cancelled, 'test', AbortSignal.abort())(input), { name: 'AbortError' });
  assert.equal(closed, 2);
  await assert.rejects(checkRunner({ ...provider, open: async () => { throw new Error('adapter failure'); } },
    'test')(input), /adapter failure/);
});

void test('runtime validates plan cardinality and inspection identity before exposing stamped objects', async t => {
  const { selectPlugin } = await import('../src/plugins/provider.ts');
  const { openPluginRuntime } = await import('../src/plugins/runtime.ts');
  const box = await sandbox(t);
  await install(box, 'sample-runtime', { passed: 'mark', args: [join(box.root, 'runtime.json')] });
  const provider = await selectPlugin('runtime', 'sample-runtime', { store: box.store });
  const labels = { job: 'test' };
  const expected = { id: 'object', stamp: 'first', labels };
  const session = await provider.open();
  let short = true;
  const runtime = openPluginRuntime({ ...provider, open: async () => ({ ...session,
    plan: async input => short ? { intents: [] } : session.plan(input),
    create: async () => expected, inspect: async () => ({ object: expected }),
  }) }, ['networks']);
  t.after(() => runtime.close());
  const plan = () => runtime.plan([{ kind: 'network', name: 'fixture', marks: labels }]);
  await assert.rejects(plan(), { code: 'ENGINE_OPERATION' });
  short = false;
  const [intent] = await plan();
  assert.ok(intent);
  assert.deepEqual(await runtime.create(intent), { id: expected.id, stamp: expected.stamp });
  await assert.rejects(runtime.inspect('network', 'other'), { code: 'ENGINE_RESPONSE' });
  const broken = openPluginRuntime({ ...provider, open: async () => { throw new Error('open failed'); } }, []);
  await assert.rejects(broken.identify(), /open failed/);
});
