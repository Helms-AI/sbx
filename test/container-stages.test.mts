import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { compilePlan } from '../src/plan/compiler.ts';
import type { Expected } from '../src/run/runtime-contracts.ts';
import type { ResourceKind, Observation } from '../src/run/docker-contracts.ts';
import type { Operations, Current } from '../src/run/stages/contracts.ts';
import { prepareRuntime } from '../src/run/preflight.ts';
import { captureContainerLogs, createContext, required } from '../src/run/stages/context.ts';
import { inspectPublication, inspect } from '../src/run/stages/readiness.ts';
import { endpointFor } from '../src/run/stages/listeners.ts';
import { runJob, waitContainer } from '../src/run/stages/jobs.ts';
import { followContainers } from '../src/run/stages/output.ts';
import { start } from '../src/run/stages/start.ts';
import { authorizeExec } from '../src/run/stages/exec.ts';
import { outputKey } from '../src/run/output.ts';
import { enrollTrust, reviewTrust } from '../src/trust/index.ts';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { inertRun } from './fixtures/inert-run.ts';

async function fixture(t: TestContext) {
  const tree = await realpath(await mkdtemp(join(tmpdir(), 'sbx-stage-')));
  t.after(() => rm(tree, { recursive: true, force: true }));
  await writeFile(join(tree, 'compose.yaml'), 'services:\n  app:\n    image: busybox:1.37\n');
  const plan = await compilePlan({ tree });
  const data = { reads: 0, missing: false, text: 'one', captured: '', stateCalls: 0 };
  const engine: Operations = {
    type: 'fake',
    capabilities: () => ['state', 'networks', 'containers', 'images', 'logs', 'publish'],
    async image() {
      return { id: 'image', volumes: [] };
    },
    async logs() {
      return data.text;
    },
    async state() {
      return { running: data.stateCalls++ === 0, exitCode: 7 };
    },
    async exec() {
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  const live: Observation = { id: 'cid', labels: {}, running: true };
  type Read<T> = (expected: Expected, live: Observation) => T | Promise<T>;
  function inspectResource(kind: ResourceKind, id: string): Promise<Observation | null>;
  function inspectResource<T>(kind: ResourceKind, id: string, read: Read<T>): Promise<T | null>;
  async function inspectResource<T>(
    kind: ResourceKind,
    id: string,
    read?: Read<T>,
  ): Promise<Observation | T | null> {
    assert.equal(kind, 'container');
    assert.equal(id, 'cid');
    data.reads++;
    if (data.missing) return null;
    return read ? read(live, live) : live;
  }
  const run = inertRun(() => assert.fail('unexpected journal mutation'), {
    workPath: tree,
    inspectResource,
    emit() {},
    async pinEngine() {},
    resources: () => [{ kind: 'container', logical: 'app', id: 'cid' }],
  });
  const ctx = createContext(
    {
      plan,
      run,
      prepared: prepareRuntime(plan, [], engine),
      executables: [],
      plugins: {},
      imageGrants: [],
      log: {
        full: false,
        append(bytes) {
          data.captured += bytes.toString();
        },
        close() {},
      },
    },
    { tree },
    { grantStore: tree },
    { engine, clock: () => 5000 },
    {
      async start() {
        throw new Error('unexpected process');
      },
      async stop() {},
      async forget() {},
      async inspect() {
        return null;
      },
    },
    async () => true,
  );
  const app = required(ctx.workloads, 'app');
  const current: Current = { generation: 'gen', id: live.id, readyAt: 5000 };
  return { ctx, app, current, live, data };
}
void test('container jobs poll until exit and refuse to treat a missing state as completion', async (t) => {
  const { ctx, app, current, data } = await fixture(t);
  await assert.rejects(runJob(ctx, app, current), { code: 'JOB_FAILED', exitCode: 7 });
  assert.equal(data.stateCalls, 2);
  assert.deepEqual(ctx.jobStates.get('app'), { status: 'failed', reason: 'JOB_FAILED', exitCode: 7, at: 5000 });
  data.missing = true;
  await assert.rejects(waitContainer(ctx, app, current), { code: 'RESOURCE_MISSING' });
  ctx.cancel.abort(new Error('cancelled'));
  await assert.rejects(waitContainer(ctx, app, current), /cancelled/);
});
void test('diagnostic logs redact before overlap matching and skip private or missing sources', async (t) => {
  const { ctx, data } = await fixture(t);
  ctx.passwords.push('hide');
  data.text = 'one\nhide\n';
  await captureContainerLogs(ctx, true);
  data.text = 'hide\ntwo';
  await captureContainerLogs(ctx);
  assert.equal(data.reads, 1);
  await captureContainerLogs(ctx, true);
  assert.equal(data.captured, 'one\n[redacted]\ntwo');
  ctx.privateLogs.add('app');
  await captureContainerLogs(ctx, true);
  assert.equal(data.reads, 2);
  ctx.privateLogs.clear();
  data.missing = true;
  await captureContainerLogs(ctx, true);
  assert.equal(data.reads, 3);
  assert.equal(ctx.logCursors.get('cid'), 'two');
});
void test('concurrent listeners share only the pending publication read and reject drift and malformed responses', async (t) => {
  const { ctx, app, current, live, data } = await fixture(t);
  ctx.live.set('app', current);
  ctx.endpoints.set('app', [{ workload: 'app', target: 80, protocol: 'tcp', host: '127.0.0.1', port: 8080 }]);
  const binding = { IP: '127.0.0.1', PrivatePort: 80, PublicPort: 8080, Type: 'tcp' };
  live.ports = [null, {}, binding];
  const targets = await Promise.all([endpointFor(ctx, 'app'), endpointFor(ctx, 'app')]);
  assert.ok(targets.every((target) => target?.current()));
  assert.equal(data.reads, 1);
  for (const ports of [
    'invalid',
    [],
    [{ ...binding, Type: 'udp' }],
    [{ ...binding, PrivatePort: 90 }],
    [{ ...binding, IP: '127.0.0.2' }],
  ]) {
    live.ports = ports;
    assert.equal((await inspect(ctx, app, current, ctx.signal))?.code, 'RESOURCE_MISSING');
  }
  live.running = false;
  live.ports = [];
  assert.equal(await endpointFor(ctx, 'app'), undefined);
  assert.equal((await inspect(ctx, app, current, ctx.signal))?.code, 'WORKLOAD_EXITED');
  assert.equal(await inspectPublication(ctx, 'app', { generation: 'unknown' }), null);
});
void test('image capability mismatch prevents launch and a completed container takes the job path', async (t) => {
  const { ctx, app, data } = await fixture(t);
  await assert.rejects(
    ctx.containers.prepare([{ ...app, imageSource: { source: 'fake', capability: 'unsupported' } }]),
    { code: 'PROVIDER_CAPABILITY', step: 'app' },
  );
  ctx.containers.start = async () => ({ id: 'cid', publications: [], forwards: [] });
  ctx.completed.add('app');
  data.stateCalls = 1;
  await assert.rejects(start(ctx, app), { code: 'JOB_FAILED', step: 'app' });
  assert.equal(ctx.live.has('app'), false);
});

void test('polled output keeps a record of its own past the log limit and marks a poll that missed lines', async (t) => {
  const { ctx, data } = await fixture(t);
  const seen: string[] = [];
  ctx.output = { write: (id, stream, chunk) => { seen.push(`${id} ${stream} ${chunk.toString()}`); }, note: (id, reason) => { seen.push(`${id} ${reason}`); }, close() {} };
  ctx.log = { ...ctx.log, full: true };
  data.text = 'one\ntwo\n';
  await captureContainerLogs(ctx, true);
  data.text = 'two\nthree\n';
  await captureContainerLogs(ctx, true);
  data.text = 'nine\n';
  await captureContainerLogs(ctx, true);
  assert.deepEqual(seen, ['app combined one\ntwo\n', 'app combined three\n', 'app OUTPUT_INTERRUPTED', 'app combined nine\n']);
});
void test('followed output survives a broken stream, hides secrets and collects last words before it closes', async (t) => {
  const { ctx, data, live } = await fixture(t);
  const seen: string[] = [];
  ctx.output = { write: (id, stream, chunk) => { seen.push(`${id} ${stream} ${chunk.toString()}`); }, note: (id, reason) => { seen.push(`${id} ${reason}`); }, close() {} };
  ctx.passwords.push('hide');
  const requests: { live: boolean; since?: number }[] = [];
  assert.ok(ctx.engine);
  ctx.engine = { ...ctx.engine, async follow(_id, _expected, { signal, ...request }, write) {
    requests.push(request);
    if (requests.length === 1) {
      write('stdout', Buffer.from('my hi'));
      write('stderr', Buffer.from('oops'));
      write('stdout', Buffer.from('de ok'));
      throw new Error('the engine went away');
    }
    write('stdout', Buffer.from('back'));
    await delay(20_000, undefined, { signal });
  } };
  const following = followContainers(ctx);
  for (const limit = Date.now() + 5_000; Date.now() < limit && !seen.some((line) => line.endsWith('back'));) await delay(10);
  // The stream of a running container would never end, so closing does not wait for it.
  const asked = Date.now();
  await following.close();
  assert.ok(Date.now() - asked < 900);
  assert.deepEqual(seen, ['app stdout my ', 'app stderr oops', 'app stdout [redacted]', 'app stdout  ok', 'app OUTPUT_INTERRUPTED', 'app stdout back',
    // It still runs, so what it writes while it stops is not recorded.
    'app OUTPUT_INTERRUPTED']);
  assert.deepEqual(requests, [{ live: true }, { live: true, since: 5 }]);

  // A container that failed at once is read when the run closes, even if no stream was opened in time.
  seen.length = 0;
  live.running = false;
  ctx.engine = { ...ctx.engine, async follow(_id, _expected, request, write) {
    if (!request.live) write('stderr', Buffer.from('fatal'));
  } };
  await followContainers(ctx).close();
  assert.deepEqual(seen, ['app stderr fatal']);
  ctx.privateLogs.add('app');
  await followContainers(ctx).close();
  assert.equal(seen.length, 1);
  assert.equal(data.captured, '');
});
void test('output written between a broken stream and the exit of its container is still collected', async (t) => {
  for (const closeEarly of [false, true]) {
    const { ctx, live } = await fixture(t);
    const seen: string[] = [];
    ctx.output = { write: (id, stream, chunk) => { seen.push(`${id} ${stream} ${chunk.toString()}`); }, note: (id, reason) => { seen.push(`${id} ${reason}`); }, close() {} };
    assert.ok(ctx.engine);
    let calls = 0;
    ctx.engine = { ...ctx.engine, async follow(_id, _expected, _request, write) {
      if (++calls === 1) {
        write('stdout', Buffer.from('start'));
        live.running = false;
        throw new Error('the engine went away');
      }
      write('stderr', Buffer.from('fatal'));
      return Promise.resolve();
    } };
    const following = followContainers(ctx);
    for (const limit = Date.now() + 5_000; Date.now() < limit && (closeEarly ? !seen.length : calls < 2);) await delay(10);
    await following.close();
    assert.deepEqual(seen, ['app stdout start', 'app OUTPUT_INTERRUPTED', 'app stderr fatal']);
    // A stream that ended with its container is complete, so it is not read again.
    assert.equal(calls, 2);
  }
});
void test('a stream resumes from its last output, not from its last failure, and always closes', async (t) => {
  const { ctx } = await fixture(t);
  let now = 5_000;
  ctx.clock = () => now;
  ctx.output = { write() {}, note() {}, close() {} };
  const requests: (number | undefined)[] = [];
  let open = 0;
  assert.ok(ctx.engine);
  ctx.engine = { ...ctx.engine, async follow(_id, _expected, { signal, since }, write) {
    requests.push(since);
    if (requests.length === 1) write('stdout', Buffer.from('start'));
    if (requests.length < 3) {
      now += 60_000;
      throw new Error('the engine went away');
    }
    open++;
    await delay(20_000, undefined, { signal }).finally(() => { open--; });
  } };
  const following = followContainers(ctx);
  for (const limit = Date.now() + 5_000; Date.now() < limit && !open;) await delay(10);
  assert.deepEqual(requests, [undefined, 5, 5]);
  // The engine stops answering just as the run closes.
  ctx.run.inspectResource = () => Promise.reject(new Error('unavailable'));
  await following.close();
  assert.equal(open, 0);
});

void test('a command is allowed only in a running container of a run that is still approved', async (t) => {
  const { ctx, app, current, live, data } = await fixture(t);
  const grantStore = await realpath(await mkdtemp(join(tmpdir(), 'sbx-grants-')));
  t.after(() => rm(grantStore, { recursive: true, force: true }));
  const authority = { grantStore, launcher: fileURLToPath(new URL('../bin/sbx.ts', import.meta.url)) };
  const key = outputKey('app');
  const approved = { ...ctx, authority };
  await assert.rejects(authorizeExec(approved, key), { code: 'EXEC_APPROVAL' });
  await enrollTrust(ctx.options, authority, (await reviewTrust(ctx.options, authority)).reviewId);
  await assert.rejects(authorizeExec(approved, outputKey('other')), { code: 'EXEC_WORKLOAD' });
  ctx.live.delete('app');
  await assert.rejects(authorizeExec(approved, key), { code: 'EXEC_UNAVAILABLE' });
  ctx.live.set('app', { generation: current.generation });
  await assert.rejects(authorizeExec(approved, key), { code: 'EXEC_UNAVAILABLE' });
  ctx.live.set('app', current);
  assert.deepEqual(await authorizeExec(approved, key), { workload: app.id, confinement: 'container', container: live.id });
  data.missing = true;
  await assert.rejects(authorizeExec(approved, key), { code: 'EXEC_UNAVAILABLE' });
});
