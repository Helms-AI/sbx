import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { chmod, link, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { openRunStore } from '../src/run/store.ts';
import { newIdentity } from '../src/domain/identity.ts';
import { openRunLog, readRunLog, openEventLog, redactLogStream } from '../src/run/logs.ts';
import { checkRun, httpAssertion } from '../src/run/checks.ts';
import { RunError } from '../src/run/errors.ts';
import { lifetimeLimit } from '../src/run/lifetime.ts';
import { openControl, callControl, readBody, receive } from '../src/run/control.ts';
import { startGateway, openLoopback } from '../src/run/gateway.ts';
import type { HttpCheck } from '../src/checks/contracts.ts';
import { field, json, textField } from './json.mts';

async function fixture(t: TestContext, managed = true) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-observe-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const tree = join(base, 'tree'), path = join(base, 'store');
  await mkdir(tree);
  await mkdir(path, { mode: 0o700 });
  const store = await openRunStore(path, { initialize: true });
  const storeId = store.id;
  assert.ok(storeId);
  const id = newIdentity('run'), generation = newIdentity('generation');
  await store.lock(id, () => store.save({ version: 1, storeId, id, generation, tree, managed, status: 'ready',
    engine: null, processes: [], resources: [], createdAt: 0, expiresAt: null }), true);
  const workPath = store.workPath(id);
  await mkdir(workPath, { mode: 0o700 });
  return { run: { id, generation, workPath }, store, selection: { tree, store: path, id }, base };
}

void test('private logs enforce truncation, tree scope and single link ownership', async t => {
  const { run, store, selection, base } = await fixture(t, false);
  await assert.rejects(checkRun(selection), { code: 'CHECK_UNAVAILABLE' });
  const other = join(base, 'other');
  await mkdir(other);
  await assert.rejects(readRunLog({ ...selection, tree: other }), { code: 'RUN_TREE_MISMATCH' });
  await assert.rejects(readRunLog(selection), { code: 'RUN_LOG_UNAVAILABLE' });
  const path = store.logPath(run.id);
  const marker = '\n[log limit reached]\n';
  for (const extra of [0, 7]) {
    const log = openRunLog(path);
    try {
      log.append(Buffer.alloc(128 * 1024 - marker.length - extra, 65));
      assert.ok(!log.full);
      log.append(Buffer.alloc(8, 66));
      assert.ok(log.full);
      log.append(Buffer.from('lost'));
    } finally { log.close(); }
    const data = await readRunLog(selection);
    assert.ok(data.truncated);
    assert.ok(data.text.endsWith('A' + 'B'.repeat(extra) + marker));
    await chmod(path, 0o644);
    await assert.rejects(readRunLog(selection), { code: 'RUN_LOG_INVALID' });
    await rm(path);
  }
  const stream = () => assert.fail('no log data');
  assert.equal(redactLogStream(stream, []), stream);
  assert.equal(redactLogStream(stream, ['']), stream);
  const events = openEventLog(path);
  assert.ok(events);
  events.append({ at: 'now', run: run.id, generation: run.generation, type: 'status', note: 'x'.repeat(262144) });
  events.close();
  assert.match(await readFile(path, 'utf8'), /"type":"truncated"/);
  await link(path, join(base, 'linked'));
  assert.equal(openEventLog(path, false), null);
  await assert.rejects(readRunLog(selection), { code: 'RUN_LOG_INVALID' });
});

void test('check control separates busy, unavailable, approval and response identity failures', async t => {
  const { store, run, selection } = await fixture(t);
  await assert.rejects(checkRun(selection), { code: 'CHECK_UNAVAILABLE' });
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let turn = 0;
  const close = await openControl(run, AbortSignal.timeout(30000), {
    check: async () => {
      switch (++turn) {
        case 1: entered.resolve(); await release.promise; return { checks: [] };
        case 2: throw Object.assign(Error('approval'), { code: 'CHECK_APPROVAL' });
        case 3: throw Error('unavailable');
        case 4: return { checks: [{}] };
        default: return { checks: [], generation: 'other' };
      }
    },
    status: () => { throw Error('unavailable'); },
    drain: () => ({ accepted: true }),
    extend: () => assert.fail('unexpected extension'),
    exec: () => assert.fail('unexpected command'),
    usage: () => assert.fail('unexpected measurement'),
  });
  t.after(close);
  const first = checkRun(selection);
  try {
    await Promise.race([entered.promise, first]);
    await assert.rejects(checkRun(selection), { code: 'CHECK_BUSY' });
    assert.equal((await callControl(store, run, 'status', 3000)).result['code'], 'CONTROL_UNAVAILABLE');
    assert.equal((await callControl(store, run, 'unsupported', 3000)).statusCode, 400);
  } finally { release.resolve(); }
  assert.deepEqual((await first).checks, []);
  for (const code of ['CHECK_APPROVAL', 'CHECK_UNAVAILABLE', 'CHECK_IDENTITY', 'CHECK_IDENTITY']) {
    await assert.rejects(checkRun(selection), { code });
  }
});

void test('an extension is signed with its amount, and its refusal keeps its code', async t => {
  const { store, run } = await fixture(t);
  const amounts: number[] = [];
  const close = await openControl(run, AbortSignal.timeout(30000), {
    check: () => ({ checks: [] }),
    status: () => ({ status: {} }),
    drain: () => ({ accepted: true }),
    exec: () => { throw new RunError('EXEC_APPROVAL', 'approval'); },
    usage: () => assert.fail('unexpected measurement'),
    extend: (_signal, _replied, argument) => {
      const seconds = Number(argument);
      amounts.push(seconds);
      if (seconds > 60) throw lifetimeLimit();
      return { expiresAt: seconds };
    },
  });
  t.after(close);
  assert.equal((await callControl(store, run, 'extend/60', 3000)).result['expiresAt'], 60);
  assert.deepEqual((await callControl(store, run, 'extend/61', 3000)), { statusCode: 403, result: { code: 'RUN_LIFETIME_LIMIT' } });
  // The amount belongs to `extend` alone, and `extend` needs one.
  const digest = 'a'.repeat(32);
  assert.deepEqual(await callControl(store, run, 'exec/' + digest, 3000), { statusCode: 403, result: { code: 'EXEC_APPROVAL' } });
  for (const type of ['extend', 'check/60', 'drain/60', 'exec', 'exec/60', 'extend/' + digest]) assert.equal((await callControl(store, run, type, 3000)).statusCode, 400);
  await assert.rejects(callControl(store, run, 'extend/0', 3000), { code: 'CONTROL_IDENTITY' });
  // A proof for one amount does not pass for another.
  const info = json(await readFile(join(run.workPath, 'check-control.json'), 'utf8'));
  const key = textField(info, 'key');
  const port = Number(field(info, 'port'));
  const nonce = Date.now() + '.' + randomUUID();
  const proof = createHmac('sha256', Buffer.from(key, 'hex')).update('request\n' + nonce + '\nextend/5').digest('hex');
  const attempt = (path: string) => receive(request, { host: '127.0.0.1', port, path, method: 'POST',
    headers: { 'x-sbx-check-nonce': nonce, 'x-sbx-check-proof': proof } }, (res) => res.statusCode);
  assert.equal(await attempt('/extend/50'), 404);
  assert.equal(await attempt('/extend/5'), 200);
  assert.deepEqual(amounts, [60, 61, 5]);
});

void test('loopback gateway refuses absent targets and checks revalidate after reading the body', async t => {
  const run = { id: 'test', generation: 'first' };
  const listener = { id: 'ui', location: { file: 'sandbox.yaml' } };
  const signal = AbortSignal.timeout(10000);
  const origin = await openLoopback(createServer((_req, res) => res.end('payload')));
  t.after(() => origin.close());
  const gateway = await startGateway(listener, [
    { listener: 'ui', match: { kind: 'exact', path: '/none' }, target: undefined, websocket: true },
    { listener: 'ui', match: { kind: 'prefix', path: '/' }, target: 'web', stripPrefix: true },
  ], run, undefined, () => ({ port: origin.port, current: () => true, failure: () => undefined }), signal);
  t.after(() => gateway.close());
  const get = (path: string, headers = {}) => receive(request, { host: '127.0.0.1', port: gateway.port, headers, path, signal },
    async res => [res.statusCode, await readBody(res, 1024)]);
  assert.deepEqual(await get('/none'), [503, '']);
  assert.deepEqual(await get('/none', { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13',
    'sec-websocket-key': 'AAAAAAAAAAAAAAAAAAAAAA==' }), [503, '']);
  assert.deepEqual(await get('/', { host: 'other.invalid' }), [421, '']);
  assert.deepEqual(await get('/?x=1'), [200, 'payload']);
  await assert.rejects(receive(request, { host: '127.0.0.1', port: origin.port, signal }, async res => {
    res.setEncoding('utf8');
    return readBody(res, 100);
  }), { code: 'CONTROL_UNAVAILABLE' });
  const check: HttpCheck = { id: 'test', location: listener.location, environment: {}, references: [], argv: undefined,
    bodyIncludes: 'payload', url: { kind: 'reference', phase: 'listener', target: 'ui', namespace: 'listeners',
      field: 'origin', path: 'listeners.ui.origin', type: 'string', domain: 'string' } };
  const values = { value: () => gateway.origin, argv: () => assert.fail('unexpected command') };
  for (const failure of [undefined, () => 'REPLACED']) {
    let calls = 0;
    const actual = await httpAssertion(check, values, () => ({ ...gateway, current: () => ++calls === 1,
      ...(failure && { failure }) }), signal, run);
    assert.equal(actual.code, failure ? 'REPLACED' : 'CHECK_IDENTITY');
  }
  assert.deepEqual(await httpAssertion({ ...check, url: { kind: 'literal', type: 'string', value: 'invalid' } }, values, () => undefined, signal, run), { code: 'CHECK_IDENTITY' });
});

void test('recovery requires a complete lifetime observation before declaring a process dead', async t => {
  const { eligible } = await import('../src/run/recovery.ts');
  const { ChildProcess } = await import('node:child_process');
  const { store, run } = await fixture(t);
  const record = await store.read(run.id);
  const process = { pid: 15, start: 'first' };
  record.processes.push({ ...process, state: 'recorded' });
  const clock = () => 10;
  assert.equal(await eligible(record, clock, {}), null);
  for (const managed of [true, false]) {
    for (const identity of [process, { ...process, pid: 18 }, { ...process, start: 'later' }]) {
      const observed = await eligible({ ...record, managed }, clock, { workPath: store.workPath, processes: {
        inspect: async (pid, expected, directory) => {
          assert.equal(pid, process.pid);
          assert.equal(expected?.start, process.start);
          assert.equal(directory, managed ? run.workPath : undefined);
          return { ...identity, handle: { identity, child: new ChildProcess(), closed: false,
            drained: Promise.resolve(), exit: Promise.resolve({ spawnFailed: true }) } };
        },
        stop: async () => assert.fail('observation cannot signal a process'),
      } });
      assert.equal(observed, identity.start === 'later' ? 'dead' : null);
    }
  }
  record.processes = [];
  record.engine = 'fixture:one';
  record.resources.push({ kind: 'container', state: 'intent', logical: 'app', token: newIdentity('resource'), name: 'requested' });
  const engine = { identify: async () => 'fixture:one', inspect: async () => assert.fail('no confirmed ID'),
    remove: async () => assert.fail('no deletion') };
  assert.equal(await eligible(record, clock, { engine }), null);
});

void test('forwarding requires a live target and reuses the same binding after its restart cooldown', async t => {
  const { forwarders } = await import('../src/run/forwards.ts');
  const { ChildProcess } = await import('node:child_process');
  const { run } = await fixture(t);
  const events: string[] = [];
  const ports: number[] = [];
  let running = true;
  const instance = forwarders({
    signal: AbortSignal.timeout(5000),
    run: { workPath: run.workPath, async recordProcess() {}, async retireProcess() { events.push('retire'); },
      async inspectResource(_, id, observe) {
        return observe({ id, labels: {} }, { running });
      } },
    engine: { async forward(_, __, binding) {
      ports.push(binding.port);
      return { executable: 'fixture', args: [], env: {} };
    } },
    processes: {
      async start() {
        events.push('start');
        return { identity: { pid: 4, start: 'fixture' }, child: new ChildProcess(), closed: true,
          drained: Promise.resolve(), exit: Promise.resolve({ code: 0, signal: null }) };
      },
      async inspect() { return null; },
      async stop() { events.push('stop'); },
      async forget() { events.push('forget'); },
    },
  });
  const port = { target: 8080, protocol: 'tcp' };
  let now = 3000;
  t.mock.method(Date, 'now', () => now);
  const opened = await instance.open('container', [port]);
  await instance.restore('container', opened);
  assert.deepEqual(events, ['start']);
  now += 1000;
  await instance.restore('container', opened);
  assert.deepEqual(events, ['start', 'stop', 'retire', 'forget', 'start']);
  assert.equal(ports[0], ports[1]);
  running = false;
  await assert.rejects(instance.open('container', [port]), { code: 'RESOURCE_MISSING' });
  assert.equal(ports.length, 2);
});
