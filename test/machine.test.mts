import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createMachine, listMachines, removeMachine } from '../src/machines/template.ts';
import { runtimeProviders } from '../src/run/providers.ts';
import { enrollTrust, reviewTrust } from '../src/trust/index.ts';
import { field, json, textField } from './json.mts';

const launcher = fileURLToPath(new URL('../bin/sbx.ts', import.meta.url));
const image = 'docker.io/library/busybox@sha256:5b0da975d434fb4475a57a353c505122dffbe8b066b7414a3a4391e20bc41028';

async function fixture(t: TestContext) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-machine-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const [store, grants, runs, files] = [join(base, 'machines'), join(base, 'grants'), join(base, 'runs'), join(base, 'files')];
  for (const path of [grants, runs, files]) await mkdir(path, { mode: 0o700 });
  await mkdir(join(files, 'docs'));
  await writeFile(join(files, 'docs', 'note.txt'), 'hello');
  await writeFile(join(files, '.env'), 'TOKEN=x');
  return { base, store, grants, runs, files };
}

async function sbx(args: string[]) {
  const child = spawn(process.execPath, [launcher, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stdout.setEncoding('utf8').on('data', (text: string) => { out += text; });
  child.stderr.setEncoding('utf8').on('data', (text: string) => { err += text; });
  const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
  return { code, out, err };
}

void test('a template is a private tree with limits and a lifetime for every engine it supports', async (t) => {
  const f = await fixture(t);
  const made = await createMachine({ store: f.store, name: 'blank', image });
  assert.deepEqual(made, { name: 'blank', tree: join(f.store, 'blank'), image });
  for (const path of [f.store, made.tree]) assert.equal((await lstat(path)).mode & 0o777, 0o700);
  assert.deepEqual(await readdir(f.store), ['blank']);
  const overlay = json(await readFile(join(made.tree, 'sandbox.yaml'), 'utf8'));
  assert.deepEqual(field(overlay, 'instance'), { ttlSeconds: 3600, maxTtlSeconds: 28_800, expireWhenTreeVanishes: true });
  const options = field(field(field(overlay, 'services'), 'machine'), 'engineOptions');
  assert.ok(options && typeof options === 'object');
  // An engine without a block would run the machine with no limits and no warning.
  const engines = runtimeProviders.types().filter((type) => runtimeProviders.get(type).workloads === 'container');
  assert.deepEqual(Object.keys(options).sort(), engines.sort());
  for (const engine of ['docker', 'podman', 'apple']) assert.deepEqual(field(options, engine), { memory: '2g', cpus: 2, pidsLimit: 512 });
  assert.deepEqual(field(field(options, 'kubernetes'), 'resources'),
    { requests: { cpu: '100m', memory: '64Mi' }, limits: { cpu: '2', memory: '2Gi' } });
});

void test('approval belongs to one template, and a changed template needs a new one', async (t) => {
  const f = await fixture(t);
  const authority = { launcher, grantStore: f.grants };
  const one = await createMachine({ store: f.store, name: 'one', image });
  const two = await createMachine({ store: f.store, name: 'two', image });
  const review = await reviewTrust({ tree: one.tree }, authority);
  assert.notEqual(review.project, (await reviewTrust({ tree: two.tree }, authority)).project);
  await enrollTrust({ tree: one.tree }, authority, review.reviewId);
  assert.equal((await sbx(['trust', 'check', '--tree', one.tree, '--grant-store', f.grants])).code, 0);
  assert.notEqual((await sbx(['trust', 'check', '--tree', two.tree, '--grant-store', f.grants])).code, 0);
  const path = join(one.tree, 'sandbox.yaml');
  await writeFile(path, (await readFile(path, 'utf8')).replace('"2g"', '"4g"'));
  assert.notEqual((await sbx(['trust', 'check', '--tree', one.tree, '--grant-store', f.grants])).code, 0);
});

void test('files enter as a read-only copy, without secrets, and the review names it', async (t) => {
  const f = await fixture(t);
  const umask = process.umask(0o077);
  const made = await createMachine({ store: f.store, name: 'files', image, files: f.files }).finally(() => process.umask(umask));
  assert.deepEqual(made.files, { copied: 1, skipped: { secret: 1 } });
  await writeFile(join(f.files, 'docs', 'note.txt'), 'changed later');
  assert.equal(await readFile(join(made.tree, 'files', 'docs', 'note.txt'), 'utf8'), 'hello');
  // An image may run as a user other than the owner. The template folder above stays private.
  assert.equal((await lstat(join(made.tree, 'files', 'docs'))).mode & 0o777, 0o755);
  assert.equal((await lstat(join(made.tree, 'files', 'docs', 'note.txt'))).mode & 0o777, 0o644);
  const review = await reviewTrust({ tree: made.tree }, { launcher, grantStore: f.grants });
  assert.deepEqual(review.capabilities.filter(({ kind }) => kind === 'mount').map(({ scope }) => scope),
    [{ kind: 'tree', host: join(made.tree, 'files'), target: '/files', readOnly: true }]);
});

void test('a template is refused whole, and never replaces another', async (t) => {
  const f = await fixture(t);
  await createMachine({ store: f.store, name: 'taken', image });
  const before = await readFile(join(f.store, 'taken', 'sandbox.yaml'), 'utf8');
  const other = image.replace('busybox', 'alpine');
  await assert.rejects(createMachine({ store: f.store, name: 'taken', image: other }), { code: 'MACHINE_EXISTS' });
  assert.equal(await readFile(join(f.store, 'taken', 'sandbox.yaml'), 'utf8'), before);
  for (const name of ['', '.', '..', 'a/b', '../x', 'A', '-a', 'a-', 'a'.repeat(41), 'a\n']) {
    await assert.rejects(createMachine({ store: f.store, name, image }), { code: 'MACHINE_NAME' }, name);
  }
  for (const loose of ['busybox:1.37', 'busybox']) {
    await assert.rejects(createMachine({ store: f.store, name: 'x', image: loose }), { code: 'IMAGE_REFERENCE' });
  }
  await assert.rejects(createMachine({ store: f.store, name: 'x', image, files: join(f.base, 'missing') }), { code: 'MACHINE_FILES' });
  await assert.rejects(createMachine({ store: f.store, name: 'x', image, files: f.base }), { code: 'MACHINE_FILES' });
  await writeFile(join(f.files, 'large'), '');
  await truncate(join(f.files, 'large'), 16 * 1024 * 1024 + 1);
  await assert.rejects(createMachine({ store: f.store, name: 'x', image, files: f.files }), { code: 'MACHINE_FILES', message: /16 MiB/ });
  assert.deepEqual(await readdir(f.store), ['taken']);
  const linked = join(f.base, 'linked');
  await symlink(f.store, linked);
  await assert.rejects(createMachine({ store: linked, name: 'x', image }), { code: 'MACHINE_STORE' });
});

void test('removing a template refuses one that is unknown or still has a run', async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await listMachines(f.store), []);
  const made = await createMachine({ store: f.store, name: 'gone', image });
  assert.deepEqual(await listMachines(f.store), [made]);
  await assert.rejects(removeMachine({ store: f.store, name: 'other', runStore: f.runs }), { code: 'MACHINE_UNKNOWN' });
  const busy = () => Promise.resolve(true);
  await assert.rejects(removeMachine({ store: f.store, name: 'gone', runStore: f.runs, busy }), { code: 'MACHINE_IN_USE' });
  assert.deepEqual(await listMachines(f.store), [made]);
  await removeMachine({ store: f.store, name: 'gone', runStore: join(f.base, 'no-runs-yet') });
  assert.deepEqual(await listMachines(f.store), []);
});

void test('a damaged template is listed by name beside the others, and can be removed', async (t) => {
  const f = await fixture(t);
  const good = await createMachine({ store: f.store, name: 'good', image });
  const damaged = ['broken', 'empty', 'other'];
  for (const name of damaged) await createMachine({ store: f.store, name, image });
  await writeFile(join(f.store, 'broken', 'sandbox.yaml'), '{');
  await rm(join(f.store, 'empty', 'sandbox.yaml'));
  await writeFile(join(f.store, 'other', 'sandbox.yaml'), '{"apiVersion":"sandbox/v1alpha2","source":{"kind":"overlay"}}');
  assert.deepEqual(await listMachines(f.store),
    [...damaged.map((name) => ({ name, tree: join(f.store, name), problem: 'MACHINE_INVALID' })), good]
      .sort((a, b) => a.name.localeCompare(b.name)));
  for (const name of damaged) await removeMachine({ store: f.store, name, runStore: f.runs });
  assert.deepEqual(await listMachines(f.store), [good]);
});

void test('the command creates, lists and removes a template', async (t) => {
  const f = await fixture(t);
  const at = ['--machine-store', f.store];
  const made = await sbx(['machine', 'create', 'blank', '--image', image, '--files', f.files, ...at]);
  assert.equal(made.code, 0, made.err);
  assert.equal(textField(field(json(made.out), 'created'), 'tree'), join(f.store, 'blank'));
  assert.match((await sbx(['machine', 'ls', ...at])).out, /"name": "blank"/);
  assert.equal((await sbx(['machine', 'remove', 'blank', '--run-store', f.runs, ...at])).code, 0);
  assert.doesNotMatch((await sbx(['machine', 'ls', ...at])).out, /blank/);
});

const socket = process.env['SBX_TEST_DOCKER_SOCKET'];
const limited = process.env['CI'] === 'true';
void test('a blank machine runs on Docker without a checkout and leaves nothing on the engine', {
  skip: process.env['SBX_TEST_DOCKER'] !== '1' && 'set SBX_TEST_DOCKER=1 to use a local Docker engine', timeout: 170_000,
}, async (t) => {
  assert.ok(socket, 'set SBX_TEST_DOCKER_SOCKET');
  const f = await fixture(t);
  const made = await createMachine({ store: f.store, name: 'blank', image, files: f.files });
  if (!limited) {
    // A nested engine may refuse memory and CPU limits. The CI machines do not.
    const path = join(made.tree, 'sandbox.yaml');
    await writeFile(path, (await readFile(path, 'utf8')).replaceAll(/"memory":"2g","cpus":2,/g, ''));
  }
  const authority = { launcher, grantStore: f.grants };
  await enrollTrust({ tree: made.tree }, authority, (await reviewTrust({ tree: made.tree }, authority)).reviewId);
  const tree = ['--tree', made.tree], runs = ['--run-store', f.runs, ...tree], engine = ['--docker-socket', socket];
  const pulled = await sbx(['image', 'pull', image, '--grant-store', f.grants, ...tree, ...engine]);
  assert.equal(pulled.code, 0, pulled.err);
  // One approval covers every run of the template.
  for (let run = 0; run < 2; run++) {
    const up = await sbx(['up', '--detach', '--grant-store', f.grants, ...runs, ...engine]);
    assert.equal(up.code, 0, up.err);
    const id = textField(json(up.out), 'id');
    const inside = async (script: string) => (await sbx(['exec', id, '--workload', 'machine', ...runs, '--', 'sh', '-c', script])).out;
    assert.equal(await inside('cat /files/docs/note.txt'), 'hello');
    assert.match(await inside('touch /files/x 2>&1; touch /root/y && echo wrote'), /Read-only[^]*wrote/);
    if (limited) {
      assert.deepEqual((await inside('cat /sys/fs/cgroup/memory.max /sys/fs/cgroup/cpu.max /sys/fs/cgroup/pids.max')).trim().split('\n'),
        [String(2 * 1024 ** 3), '200000 100000', '512']);
    }
    const inUse = await sbx(['machine', 'remove', 'blank', '--machine-store', f.store, '--run-store', f.runs]);
    assert.match(inUse.err, /MACHINE_IN_USE/);
    const down = await sbx(['down', id, ...runs, ...engine]);
    assert.equal(down.code, 0, down.err);
    const { request } = await import('node:http');
    const left = (path: string) => new Promise<string>((resolve, reject) => {
      const filters = encodeURIComponent(JSON.stringify({ label: ['io.sandbox.run=' + id] }));
      request({ socketPath: socket, path: `${path}filters=${filters}` }, (response) => {
        let text = '';
        response.setEncoding('utf8').on('data', (part: string) => { text += part; }).on('end', () => { resolve(text.trim()); });
      }).on('error', reject).end();
    });
    assert.equal(await left('/containers/json?all=1&'), '[]');
    assert.equal(await left('/networks?'), '[]');
    assert.match(await left('/volumes?'), /"Volumes":(?:null|\[\])/);
  }
  assert.equal((await sbx(['machine', 'remove', 'blank', '--machine-store', f.store, '--run-store', f.runs])).code, 0);
});
