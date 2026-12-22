import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { compilePlan } from '../src/plan/compiler.ts';
import { prepareRuntime } from '../src/run/preflight.ts';
import type { ProcessHandle } from '../src/run/processes.ts';
import { createContext, required, liveStatus, publish } from '../src/run/stages/context.ts';
import type { Context, Current } from '../src/run/stages/contracts.ts';
import { startControl } from '../src/run/stages/lifecycle.ts';
import { startProcess, waitCommand } from '../src/run/stages/commands.ts';
import { health, awaitReadiness, nativeOwnershipFailure } from '../src/run/stages/readiness.ts';
import { endpointFor } from '../src/run/stages/listeners.ts';
import { runJob, waitContainer } from '../src/run/stages/jobs.ts';
import { executeChecks } from '../src/run/stages/checks.ts';
import { inertRun } from './fixtures/inert-run.ts';

function child(): ProcessHandle {
  return {
    child: new ChildProcess(),
    identity: { pid: 12, start: 'fixture' },
    closed: false,
    exit: Promise.resolve({ spawnFailed: true }),
    drained: Promise.resolve(),
  };
}
async function fixture(t: TestContext): Promise<Context> {
  const tree = await realpath(await mkdtemp(join(tmpdir(), 'sbx-stages-')));
  t.after(() => rm(tree, { recursive: true, force: true }));
  await writeFile(
    join(tree, 'sandbox.yaml'),
    JSON.stringify({
      apiVersion: 'sandbox/v1alpha1',
      source: { kind: 'overlay' },
      services: { app: { run: 'native', workload: {}, argv: [process.execPath, 'app'] } },
    }),
  );
  const plan = await compilePlan({ tree });
  const executables = [
    {
      id: 'app',
      phase: 'native',
      path: await realpath(process.execPath),
      device: '1',
      inode: '1',
      owner: 1,
      sha256: 'a'.repeat(64),
    },
  ];
  const prepared = prepareRuntime(plan, executables);
  const run = inertRun(() => assert.fail('unexpected journal mutation'), {
    workPath: tree,
    async update() {},
    async stopRequested() {
      return false;
    },
    resources: () => [],
    async retireProcess() {},
    emit() {},
  });
  return createContext(
    {
      plan,
      run,
      prepared,
      executables,
      plugins: {},
      imageGrants: [],
      log: { full: false, append() {}, close() {} },
    },
    { tree },
    { grantStore: tree },
    { clock: () => 500 },
    {
      async inspect() {
        return null;
      },
      async stop() {},
      async forget() {},
      async start() {
        return child();
      },
    },
    async () => true,
  );
}

void test('control stops on request, expiry, vanished tree or journal failure and retains only unexpected errors', async (t) => {
  for (const reason of ['request', 'expiry', 'missing', 'failure', 'cancel']) {
    const ctx = await fixture(t);
    const fault = new Error('journal unavailable');
    ctx.run.stopRequested = async () => {
      if (reason === 'failure') throw fault;
      return reason === 'request';
    };
    ctx.run.expiresAt = reason === 'expiry' ? 500 : 501;
    ctx.plan.instance.expireWhenTreeVanishes = true;
    if (reason === 'missing') await rm(ctx.root, { recursive: true });
    const pending = startControl(ctx);
    if (reason === 'cancel') ctx.cancel.abort();
    await pending;
    assert.equal(ctx.signal.aborted, true);
    assert.equal(ctx.controlFailure, reason === 'failure' ? fault : undefined);
    assert.equal(liveStatus(ctx).state, 'stopping');
  }
});

void test('a moved expiry outlives the first one and still ends the run', async (t) => {
  const ctx = await fixture(t);
  let now = 400;
  let polls = 0;
  ctx.clock = () => now;
  ctx.run.expiresAt = 500;
  ctx.run.stopRequested = async () => {
    polls++;
    if (polls === 1) ctx.run.expiresAt = 600;
    if (polls === 2) now = 599;
    if (polls === 4) now = 600;
    return false;
  };
  await startControl(ctx);
  assert.deepEqual([polls, ctx.signal.aborted, ctx.controlFailure], [4, true, undefined]);
});

void test('absent engine, job identity, command and approval fail before execution', async (t) => {
  const ctx = await fixture(t);
  const app = required(ctx.workloads, 'app');
  await ctx.containers.prepare([]);
  for (const op of [ctx.containers.prepare([app]), ctx.containers.start(app), ctx.containers.restore('x', [])])
    await assert.rejects(op, { code: 'ENGINE_UNAVAILABLE' });
  await assert.rejects(runJob(ctx, { ...app, run: 'container' }), { code: 'RESOURCE_MISSING' });
  await assert.rejects(waitContainer(ctx, app, { generation: 'gen' }), { code: 'RESOURCE_MISSING' });
  await assert.rejects(startProcess(ctx, app, 'native', undefined, {}, ctx.signal), {
    code: 'PROCESS_PATH_CHANGED',
  });
  await assert.rejects(startProcess(ctx, app, 'absent', ['node'], {}, ctx.signal), {
    code: 'PROCESS_PATH_CHANGED',
  });
  await assert.rejects(executeChecks(ctx, ctx.signal), { code: 'CHECK_APPROVAL' });
  assert.equal(ctx.jobStates.size, 0);
});

void test('command retirement runs in order on spawn failure and pre-cancellation', async (t) => {
  const ctx = await fixture(t);
  const calls: string[] = [];
  ctx.processes.stop = async () => {
    calls.push('stop');
  };
  ctx.run.retireProcess = async () => {
    calls.push('retire');
  };
  ctx.processes.forget = async () => {
    calls.push('forget');
  };
  assert.deepEqual(await waitCommand(ctx, child(), 500, ctx.signal), { code: null });
  ctx.cancel.abort(new Error('cancelled'));
  await assert.rejects(waitCommand(ctx, child(), 500, ctx.signal), /cancelled/);
  assert.deepEqual(calls, ['stop', 'retire', 'forget', 'stop', 'retire', 'forget']);
});

void test('build evidence requires canonical outputs and missing workloads fail closed', async (t) => {
  const ctx = await fixture(t);
  ctx.buildGeneration = 1;
  const file = join(ctx.root, 'output');
  ctx.outputs.push(file);
  assert.equal((await health(ctx))?.code, 'RESOURCE_MISSING');
  await writeFile(file, 'done');
  assert.equal(await health(ctx), undefined);
  const link = join(ctx.root, 'link');
  await symlink(file, link);
  ctx.outputs.push(link);
  assert.equal((await health(ctx))?.step, 'build-output');
  ctx.outputs.pop();
  ctx.live.set('unknown', { generation: 'gen' });
  assert.equal((await health(ctx))?.code, 'RESOURCE_UNKNOWN');
  ctx.cancel.abort();
  assert.equal(await health(ctx), null);
});

void test('listener target tracks ownership, generation replacement and terminal child evidence', async (t) => {
  const ctx = await fixture(t);
  const app = required(ctx.workloads, 'app');
  const endpoint = { workload: 'app', host: '127.0.0.1', port: 12345, protocol: 'tcp' };
  const current: Current = { generation: 'gen', endpoint, child: child(), readyAt: 500 };
  ctx.endpoints.set('app', [endpoint]);
  ctx.live.set('app', current);
  const target = await endpointFor(ctx, 'app');
  assert.ok(target);
  assert.ok(target.current());
  ctx.verifyListener = async () => {
    throw new Error('reader offline');
  };
  assert.equal((await nativeOwnershipFailure(ctx, 'app', current))?.unavailable, true);
  assert.equal(target.current(), false);
  assert.equal(target.failure(), 'ENDPOINT_OWNERSHIP');
  ctx.verifyListener = async () => false;
  await assert.rejects(endpointFor(ctx, 'app'), { code: 'ENDPOINT_OWNERSHIP' });
  ctx.verifyListener = async () => true;
  await awaitReadiness(ctx, app, current);
  assert.equal(target.failure(), undefined);
  await publish(ctx, 'degraded', 'lost', 'app');
  assert.equal(liveStatus(ctx).reason, 'lost');
  ctx.live.set('app', { generation: 'new' });
  assert.equal(target.current(), false);
  assert.ok(current.child);
  current.child.result = { code: 98, signal: null };
  await assert.rejects(awaitReadiness(ctx, app, current), { code: 'WORKLOAD_EXITED', exitCode: 98 });
});
