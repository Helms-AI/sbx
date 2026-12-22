import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { RunRecord } from '../src/run/journal.ts';
import { extendedExpiry, lifetimeOf } from '../src/run/lifetime.ts';
import { openRunStore } from '../src/run/store.ts';
import { compilePlan } from '../src/plan/compiler.ts';
import { enrollTrust, reviewTrust } from '../src/trust/index.ts';
import { field, json, objectField, textField } from './json.mts';

const launcher = fileURLToPath(new URL('../bin/sbx.ts', import.meta.url));

async function fixture(t: TestContext, instance: object, overlay: object = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-lifetime-')));
  const [tree, store, grants] = [join(base, 'tree'), join(base, 'runs'), join(base, 'grants')];
  await Promise.all([tree, store, grants].map((path) => mkdir(path, { mode: 0o700 })));
  await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify({ apiVersion: 'sandbox/v1alpha2', source: { kind: 'overlay' }, instance, ...overlay }));
  const authority = { launcher, grantStore: grants, executableDirs: [dirname(process.execPath)] };
  const { reviewId } = await reviewTrust({ tree }, authority);
  await enrollTrust({ tree }, authority, reviewId);
  const scope = ['--run-store', store, '--tree', tree];
  async function cli(...args: string[]) {
    const child = spawn(process.execPath, [launcher, ...args, ...scope, ...(args[0] === 'up' ? ['--grant-store', grants] : [])],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { err += chunk.toString(); });
    await once(child, 'close');
    return { code: child.exitCode, out, error: err ? objectField(json(err), 'error') : undefined };
  }
  const records = async (): Promise<RunRecord[]> => {
    const opened = await openRunStore(store);
    return Promise.all((await opened.ids()).map((id) => opened.read(id)));
  };
  t.after(async () => {
    for (const { id, status } of await records()) if (status !== 'stopped') await cli('down', id);
    await rm(base, { recursive: true, force: true });
  });
  return { base, tree, store, grants, cli, records };
}

async function until(accept: () => Promise<boolean>, seconds = 20): Promise<void> {
  const limit = Date.now() + seconds * 1_000;
  while (!await accept()) {
    assert.ok(Date.now() < limit, 'Timed out.');
    await delay(50);
  }
}

void test('a requested lifetime stays inside the approved maximum', () => {
  const none = { ttlSeconds: undefined };
  assert.equal(lifetimeOf(none), undefined);
  assert.equal(lifetimeOf(none, 90), 90);
  assert.equal(lifetimeOf({ ttlSeconds: 60 }), 60);
  assert.equal(lifetimeOf({ ttlSeconds: 60 }, 30), 30);
  assert.equal(lifetimeOf({ ttlSeconds: 60, maxTtlSeconds: 600 }, 600), 600);
  assert.equal(lifetimeOf({ ttlSeconds: undefined, maxTtlSeconds: 600 }), 600);
  assert.throws(() => lifetimeOf({ ttlSeconds: 60 }, 61), { code: 'RUN_LIFETIME_LIMIT' });
  assert.throws(() => lifetimeOf({ ttlSeconds: 60, maxTtlSeconds: 600 }, 601), { code: 'RUN_LIFETIME_LIMIT' });
  // The maximum counts from the start of the run, so repeated extensions cannot pass it.
  const run = { createdAt: 0, expiresAt: 60_000 };
  const instance = { ttlSeconds: 60, maxTtlSeconds: 100 };
  assert.equal(extendedExpiry(run, instance, 60, 40_000), 100_000);
  assert.equal(extendedExpiry(run, instance, 5, 10_000), 60_000);
  assert.throws(() => extendedExpiry(run, instance, 61, 40_000), { code: 'RUN_LIFETIME_LIMIT' });
  assert.equal(extendedExpiry({ createdAt: 0, expiresAt: null }, none, 5, 10_000), null);
  assert.throws(() => extendedExpiry(run, instance, 5, 60_000), { code: 'RUN_EXPIRED' });
});

void test('the approved maximum is part of the plan and the grant', async (t) => {
  const f = await fixture(t, { ttlSeconds: 60, maxTtlSeconds: 600 });
  assert.equal((await compilePlan({ tree: f.tree })).instance.maxTtlSeconds, 600);
  await writeFile(join(f.tree, 'sandbox.yaml'), JSON.stringify({ apiVersion: 'sandbox/v1alpha2', source: { kind: 'overlay' },
    instance: { ttlSeconds: 60, maxTtlSeconds: 6000 } }));
  const refused = await f.cli('up');
  assert.equal(refused.code, 2);
  assert.match(textField(refused.error ?? null, 'code'), /^TRUST_/);
  assert.deepEqual(await f.records(), []);
  await writeFile(join(f.tree, 'sandbox.yaml'), JSON.stringify({ apiVersion: 'sandbox/v1alpha2', source: { kind: 'overlay' },
    instance: { ttlSeconds: 60, maxTtlSeconds: 6 } }));
  await assert.rejects(compilePlan({ tree: f.tree }), { code: 'INVALID_LIFETIME' });
});

void test('up --detach returns when the run is ready, and extend moves its expiry within the maximum', async (t) => {
  const f = await fixture(t, { ttlSeconds: 600, maxTtlSeconds: 6_000 });
  const tooLong = await f.cli('up', '--detach', '--ttl', '6001');
  assert.equal(field(tooLong.error ?? null, 'code'), 'RUN_LIFETIME_LIMIT');
  assert.deepEqual(await f.records(), []);

  const up = await f.cli('up', '--detach', '--ttl', '1000');
  assert.deepEqual([up.code, up.error], [0, undefined]);
  const id = textField(json(up.out), 'id');
  assert.equal(field(json(up.out), 'status'), 'ready');
  const [record] = await f.records();
  assert.ok(record?.expiresAt);
  assert.equal(record.expiresAt - record.createdAt, 1_000_000);

  const extended = await f.cli('extend', id, '--ttl', '3000');
  assert.deepEqual([extended.code, extended.error], [0, undefined]);
  const expiresAt = field(json(extended.out), 'expiresAt');
  assert.ok(typeof expiresAt === 'number' && expiresAt > record.expiresAt);
  assert.equal((await f.records())[0]?.expiresAt, expiresAt);
  assert.equal(field((await f.cli('extend', id, '--ttl', '6000')).error ?? null, 'code'), 'RUN_LIFETIME_LIMIT');
  assert.equal((await f.records())[0]?.expiresAt, expiresAt);

  assert.equal((await f.cli('down', id)).code, 0);
  assert.equal(field((await f.cli('extend', id, '--ttl', '5')).error ?? null, 'code'), 'CONTROL_UNAVAILABLE');
});

// Starts a detached run from a program, force-quits the program once the run is ready and waits for the expiry.
async function forceQuit(t: TestContext, f: Awaited<ReturnType<typeof fixture>>, ...extra: string[]): Promise<RunRecord> {
  const args = [launcher, 'up', '--detach', '--run-store', f.store, '--grant-store', f.grants, '--tree', f.tree, ...extra];
  const script = `require('node:child_process').spawn(process.execPath, ${JSON.stringify(args)}, {stdio:['ignore','inherit','inherit']})
    .on('exit', (code) => { if (code) process.exit(code); });
    setInterval(()=>{},1000);`;
  const parent = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'], detached: true });
  t.after(() => { if (parent.signalCode === null) parent.kill('SIGKILL'); });
  const ready: unknown[] = await Promise.race([once(parent.stdout, 'data', { signal: AbortSignal.timeout(60_000) }), once(parent, 'exit')]);
  assert.match(String(ready[0]), /"status": "ready"/);
  assert.ok(parent.pid);
  process.kill(-parent.pid, 'SIGKILL');
  await once(parent, 'close');
  await until(async () => (await f.records())[0]?.status === 'stopped', 60);
  const [record] = await f.records();
  assert.ok(record?.expiresAt && Date.now() >= record.expiresAt);
  return record;
}

void test('a detached run outlives a force-quit parent and still ends on time', async (t) => {
  const f = await fixture(t, { ttlSeconds: 8 }, { services: { lamp: { run: 'native', workload: {},
    argv: [process.execPath, '-e', 'setInterval(()=>{},1000)'] } } });
  const { processes } = await forceQuit(t, f);
  assert.ok(processes.length);
  assert.deepEqual(processes.filter(({ state }) => state !== 'removed'), []);
});

void test('a detached container run leaves nothing on Docker after its parent is force-quit', {
  skip: process.env['SBX_TEST_DOCKER'] !== '1' && 'set SBX_TEST_DOCKER=1 to use a local Docker engine',
}, async (t) => {
  const socket = process.env['SBX_TEST_DOCKER_SOCKET'] ?? '/var/run/docker.sock';
  const f = await fixture(t, { ttlSeconds: 15 }, { services: { lamp: { run: 'container',
    workload: { image: 'busybox:1.37' }, argv: ['sleep', '600'] } } });
  const { id, resources } = await forceQuit(t, f, '--docker-socket', socket);
  assert.ok(resources.some(({ kind }) => kind === 'container'));
  const labelled = (path: string) => new Promise<string>((resolve, reject) => {
    const filters = encodeURIComponent(JSON.stringify({ label: [`io.sandbox.run=${id}`] }));
    get({ socketPath: socket, path: `${path}?all=1&filters=${filters}` }, (res) => {
      let body = '';
      res.setEncoding('utf8').on('data', (text: string) => { body += text; }).once('end', () => resolve(body));
    }).once('error', reject);
  });
  assert.deepEqual([json(await labelled('/containers/json')), json(await labelled('/networks'))], [[], []]);
});

void test('Ctrl-C before the run is ready stops a detached start and cleans it up', async (t) => {
  const f = await fixture(t, {}, { services: { lamp: { run: 'native', argv: [process.execPath, '-e', 'setInterval(()=>{},1000)'],
    workload: {}, endpoint: { port: 'auto' },
    probe: { kind: 'http', url: '$' + '{services.lamp.origin}/', timeoutMs: 60_000 } } } });
  const child = spawn(process.execPath, [launcher, 'up', '--detach', '--run-store', f.store, '--grant-store', f.grants, '--tree', f.tree],
    { stdio: 'ignore' });
  await until(async () => (await f.records())[0]?.processes.some(({ state }) => state === 'recorded') ?? false, 60);
  child.kill('SIGINT');
  await once(child, 'close');
  const [record] = await f.records();
  assert.equal(record?.status, 'stopped');
  assert.deepEqual(record.processes.filter(({ state }) => state !== 'removed'), []);
});

void test('up --detach reports a start that fails with its code and leaves nothing running', async (t) => {
  const f = await fixture(t, {}, { services: { lamp: { run: 'native', workload: {}, argv: [process.execPath, '-e', 'process.exit(3)'],
    endpoint: { port: 'auto' } } } });
  const failed = await f.cli('up', '--detach');
  assert.ok(failed.code);
  assert.equal(typeof field(failed.error ?? null, 'code'), 'string');
  assert.equal(failed.out, '');
  assert.ok((await f.records()).every(({ status }) => status === 'stopped' || status === 'failed'));
});
