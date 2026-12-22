import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Data } from '../src/compose/yaml.ts';
import { newIdentity } from '../src/domain/identity.ts';
import { openControl } from '../src/run/control.ts';
import { RunError } from '../src/run/errors.ts';
import type { RunRecord } from '../src/run/journal.ts';
import type { UsageReport } from '../src/run/stages/usage.ts';
import { usageReader, type Measured } from '../src/run/stages/usage.ts';
import { openRunStore } from '../src/run/store.ts';
import { containerUsage, groupMeter, parseProc, parsePs, unmeasured, type HostProcess, type Usage } from '../src/run/usage.ts';
import { usageWatch, type UsageSample } from '../src/run/usage-watch.ts';
import { watchRuns } from '../src/run/watch.ts';
import { field, json, present, textField } from './json.mts';

const machine = 4_000_000_000;
const running = {
  read: '2026-12-22T20:29:24.323069886Z', pids_stats: { current: 3 }, cpu_stats: { cpu_usage: { total_usage: 1_500_000_000 } },
  memory_stats: { usage: 5_000, limit: 9_000, stats: { inactive_file: 1_000 } },
  networks: { eth0: { rx_bytes: 486, tx_bytes: 84 }, eth1: { rx_bytes: 14, tx_bytes: 16 } },
};

void test('container statistics become plain amounts, and anything missing is unavailable and never zero', () => {
  assert.deepEqual(containerUsage(running, machine), {
    cpuSeconds: 1.5, memoryBytes: 4_000, memoryLimitBytes: 9_000, networkReceivedBytes: 500, networkSentBytes: 100, processes: 3,
  });
  // What Docker answers for a container that does not run.
  const zeros = { read: '0001-01-01T00:00:00Z', pids_stats: {}, cpu_stats: { cpu_usage: { total_usage: 0 } }, memory_stats: {} };
  for (const stats of [zeros, {}, null, 'text', { ...running, read: 7 }]) assert.equal(containerUsage(stats, machine), null);
  assert.deepEqual(containerUsage({ read: running.read, memory_stats: { stats: { inactive_file: 0 } }, networks: {} }, machine), unmeasured);
  const odd = { ...running, cpu_stats: { cpu_usage: { total_usage: -1 } }, networks: { eth0: { rx_bytes: 1 } }, memory_stats: { usage: 5, limit: 0, stats: { inactive_file: 9 } } };
  assert.deepEqual(containerUsage(odd, machine), { ...unmeasured, networkReceivedBytes: 1, processes: 3, memoryBytes: 5 });
  // Without a limit of its own, a container reports the memory of the machine or more.
  for (const limit of [machine, 2 ** 64]) assert.equal(containerUsage({ ...running, memory_stats: { limit } }, machine)?.memoryLimitBytes, 'none');
  assert.equal(containerUsage({ ...running, memory_stats: { limit: 7 } }, undefined)?.memoryLimitBytes, 7);
});

void test('process lists are read on macOS and Linux', () => {
  const text = '  10    10  2048   0:00.50\n  11    10     8   1:02.25\n  12    10     1 1-02:03:04\n  13    99     1   0:01.00\nnoise\n';
  assert.deepEqual(parsePs(text, new Set([10])), [
    { pid: 10, group: 10, memoryBytes: 2_097_152, cpuSeconds: 0.5 },
    { pid: 11, group: 10, memoryBytes: 8_192, cpuSeconds: 62.25 },
    { pid: 12, group: 10, memoryBytes: 1_024, cpuSeconds: 93_784 },
  ]);
  const stat = '42 (a ) b) S 1 40 40 0 -1 4194560 1 0 0 0 150 25 0 0 20 0 1 0 1 1 1';
  assert.deepEqual(parseProc(42, stat, 'Name:\ta\nVmRSS:\t     12 kB\n'), { pid: 42, group: 40, cpuSeconds: 1.75, memoryBytes: 12_288 });
  assert.equal(parseProc(42, stat, '')?.memoryBytes, 0);
  assert.equal(parseProc(42, 'broken', ''), undefined);
});

void test('the CPU time of a group never falls when a process ends or its number is used again', async () => {
  let list: HostProcess[] = [];
  const meter = groupMeter(() => Promise.resolve(list));
  const seconds = async () => (await meter(new Set([1]))).get(1)?.cpuSeconds;
  const one = (pid: number, cpuSeconds: number): HostProcess => ({ pid, group: 1, cpuSeconds, memoryBytes: 10 });
  list = [one(1, 50)];
  assert.equal(await seconds(), undefined, 'the guard is not part of the workload');
  list = [one(1, 50), one(2, 3), one(3, 4)];
  assert.equal(await seconds(), 7);
  list = [one(1, 50), one(2, 5)];
  assert.equal(await seconds(), 9);
  list = [one(2, 1)];
  assert.equal(await seconds(), 10);
  assert.deepEqual((await meter(new Set([1]))).get(1), { ...unmeasured, cpuSeconds: 10, memoryBytes: 10, memoryLimitBytes: 'none', processes: 1 });
  assert.equal((await meter(new Set())).size, 0);
});

void test('a real process group is measured on this machine', async (t) => {
  // The leader stands for the guard. Its child does the work.
  const work = 'while(process.cpuUsage().user<300000);console.log("up");setInterval(()=>{},1000)';
  const guard = `require('child_process').spawn(process.execPath,['-e',${JSON.stringify(work)}],{stdio:'inherit'});setInterval(()=>{},1000)`;
  const leader = spawn(process.execPath, ['-e', guard], { detached: true, stdio: ['ignore', 'pipe', 'inherit'] });
  const group = present(leader.pid);
  t.after(() => process.kill(-group, 'SIGKILL'));
  await once(leader.stdout, 'data');
  const usage = present((await groupMeter()(new Set([group]))).get(group));
  assert.equal(usage.processes, 1);
  assert.ok(typeof usage.cpuSeconds === 'number' && usage.cpuSeconds >= 0.25 && usage.cpuSeconds < 30, String(usage.cpuSeconds));
  assert.ok(typeof usage.memoryBytes === 'number' && usage.memoryBytes > 5_000_000, String(usage.memoryBytes));
  assert.equal(usage.networkSentBytes, 'unavailable');
});

function readerContext(usage: ((id: string) => Promise<Usage | null>) | undefined, isRunning = true): Measured {
  return {
    live: new Map<string, { generation: string; id?: string; child?: { closed: boolean; guard: number; result?: { code: number; signal: null } } }>([
      ['web', { generation: 'g1', id: 'c1' }], ['db', { generation: 'g2', id: 'c2' }], ['api', { generation: 'g3', child: { closed: false, guard: 70 } }],
      ['done', { generation: 'g4', child: { closed: false, guard: 71, result: { code: 0, signal: null } } }], ['new', { generation: 'g5' }]]),
    run: { inspectResource: (_kind, id, read) => Promise.resolve(read({ id, labels: {} }, { running: isRunning })) },
    clock: () => 5, engine: usage && { usage },
  };
}

void test('a supervisor measures each workload by itself, once for all clients that ask together', async () => {
  const web = present(containerUsage(running, machine));
  let calls = 0;
  const read = usageReader(readerContext((id) => {
    calls += 1;
    return id === 'c1' ? Promise.resolve(web) : Promise.reject(new RunError('ENGINE_UNAVAILABLE', 'gone'));
  }), (groups) => {
    assert.deepEqual([...groups], [70]);
    return Promise.resolve(new Map([[70, { ...unmeasured, processes: 2 }]]));
  });
  const [first, second] = await Promise.all([read(), read()]);
  assert.equal(first, second);
  assert.equal(calls, 2);
  assert.deepEqual(first, { workloads: {
    web: { generation: 'g1', sampledAt: 5, ...web }, db: { generation: 'g2', sampledAt: null, ...unmeasured },
    api: { generation: 'g3', sampledAt: 5, ...unmeasured, processes: 2 },
    done: { generation: 'g4', sampledAt: null, ...unmeasured }, new: { generation: 'g5', sampledAt: null, ...unmeasured },
  } });
  const failing = () => Promise.reject(new Error('no ps'));
  for (const ctx of [readerContext(undefined), readerContext(() => assert.fail('it does not run'), false)]) {
    const { workloads } = await usageReader(ctx, failing)();
    assert.deepEqual(workloads['web'], { generation: 'g1', sampledAt: null, ...unmeasured });
    assert.deepEqual(workloads['api'], { generation: 'g3', sampledAt: null, ...unmeasured });
  }
});

void test('a container that never answers delays only itself, and is not asked again meanwhile', async () => {
  const web = present(containerUsage(running, machine));
  const calls: string[] = [];
  let now = 100;
  const ctx = { ...readerContext((id) => {
    calls.push(id);
    return id === 'c1' ? new Promise(() => {}) : Promise.resolve(web);
  }), clock: () => now };
  const meter = () => Promise.resolve(new Map([[70, { ...unmeasured, processes: 2 }]]));
  const read = usageReader(ctx, meter, 50);
  const first = await Promise.race([read(), delay(2_000)]);
  assert.ok(first, 'the others are reported in time');
  assert.deepEqual(first.workloads['web'], { generation: 'g1', sampledAt: null, ...unmeasured });
  assert.deepEqual(first.workloads['db'], { generation: 'g2', sampledAt: 100, ...web });
  assert.equal(first.workloads['api']?.processes, 2);
  now = 200;
  assert.equal((await read()).workloads['db']?.sampledAt, 200);
  assert.deepEqual(calls, ['c1', 'c2', 'c2']);

  // The same holds for a process list that hangs.
  let lists = 0;
  const stuck = usageReader(ctx, () => { lists += 1; return new Promise(() => {}); }, 50);
  for (let round = 0; round < 2; round++) assert.equal((await stuck()).workloads['api']?.processes, 'unavailable');
  assert.equal(lists, 1);
});

async function fixture(t: TestContext) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-usage-')));
  const path = join(base, 'runs');
  await mkdir(path, { mode: 0o700 });
  const store = await openRunStore(path, { initialize: true });
  async function add(status: RunRecord['status'], usage?: () => Promise<UsageReport>): Promise<RunRecord> {
    const run: RunRecord = { version: 1, id: newIdentity('run'), storeId: present(store.id), generation: newIdentity('generation'), tree: base,
      createdAt: Date.now(), expiresAt: null, status, engine: null, resources: [], processes: [],
      summary: { workloads: { web: { generation: 'g1', id: 'c1' } }, evidence: { at: Date.now(), validUntil: Date.now() + 60_000, reason: null } } };
    await store.lock(run.id, () => store.save(run), true);
    await mkdir(store.workPath(run.id), { mode: 0o700 });
    if (usage) {
      const stop = new AbortController();
      const refuse = () => assert.fail('unexpected request');
      const close = await openControl({ ...run, workPath: store.workPath(run.id) }, stop.signal,
        { check: refuse, status: refuse, drain: refuse, extend: refuse, exec: refuse, usage });
      t.after(close);
    }
    return run;
  }
  t.after(() => rm(base, { recursive: true, force: true }));
  async function watch(until: (lines: Data[]) => boolean, options: { usageMs?: number; behind?: () => boolean } = {}): Promise<Data[]> {
    const stop = new AbortController();
    const lines: Data[] = [];
    const timer = setTimeout(() => stop.abort(), 6_000);
    await watchRuns({ store: path, all: true, signal: stop.signal, pollMs: 20, heartbeatMs: 100, ...options, write(line) {
      lines.push(json(line));
      if (until(lines)) stop.abort();
    } });
    clearTimeout(timer);
    assert.ok(until(lines), 'the stream ended before the expected lines');
    return lines;
  }
  return { store, add, watch };
}
const only = (lines: Data[], type: string) => lines.filter((line) => textField(line, 'type') === type);
const report = (seconds: number): UsageReport => ({ workloads: { web: { ...unmeasured, generation: 'g1', sampledAt: 1_000, cpuSeconds: seconds } } });

void test('watch asks for use only on request, and one silent supervisor holds up nobody', async (t) => {
  const f = await fixture(t);
  let asked = 0;
  const good = await f.add('ready', () => Promise.resolve(report(++asked)));
  const silent = await f.add('ready', () => new Promise(() => {}));
  const gone = await f.add('degraded');
  const stopped = await f.add('stopped', () => assert.fail('a finished run is not asked'));
  await f.watch((lines) => only(lines, 'heartbeat').length === 3);
  assert.equal(asked, 0);

  const lines = await f.watch((seen) => only(seen, 'usage').filter((line) => field(line, 'run') === good.id).length >= 3 &&
    only(seen, 'usage').some((line) => field(line, 'run') === gone.id), { usageMs: 60 });
  const samples = only(lines, 'usage');
  const first = present(samples.find((line) => field(line, 'run') === good.id));
  assert.equal(field(first, 'answered'), true);
  assert.deepEqual(field(first, 'workloads'), { web: { ...unmeasured, generation: 'g1', sampledAt: '1970-01-01T00:00:01.000Z', cpuSeconds: 1 } });
  const missing = present(samples.find((line) => field(line, 'run') === gone.id));
  assert.equal(field(missing, 'answered'), false);
  assert.deepEqual(field(missing, 'workloads'), { web: { ...unmeasured, generation: 'g1', sampledAt: null } });
  assert.ok(!samples.some((line) => [silent.id, stopped.id].some((id) => id === field(line, 'run'))));
});

void test('a reader that has fallen behind gets only the newest sample', async (t) => {
  const f = await fixture(t);
  let asked = 0;
  await f.add('ready', () => Promise.resolve(report(++asked)));
  const lines = await f.watch((seen) => only(seen, 'usage').length === 1, { usageMs: 20, behind: () => asked < 5 });
  const seconds = field(present(only(lines, 'usage')[0]), 'workloads', 'web', 'cpuSeconds');
  assert.ok(typeof seconds === 'number' && seconds >= 4, String(seconds));
});

void test('a reply that makes no sense counts as not measured', async (t) => {
  const f = await fixture(t);
  const run = await f.add('ready');
  const replies = [{ statusCode: 400, result: {} }, { statusCode: 200, result: { workloads: 'x' } },
    { statusCode: 200, result: { workloads: { web: { generation: 7, sampledAt: 1e300, cpuSeconds: -1, memoryLimitBytes: 'none', processes: 'many' }, db: null } } }];
  const seen: UsageSample[] = [];
  for (const reply of replies) {
    const usage = usageWatch(10, () => Promise.resolve(reply));
    usage.ask(f.store, [run], 0);
    await delay(20);
    seen.push(...usage.take());
    // A run that is over takes its last sample with it.
    usage.ask(f.store, [run], 100);
    await delay(20);
    usage.ask(f.store, [], 200);
    assert.deepEqual(usage.take(), []);
    usage.close();
  }
  assert.deepEqual(seen.map(({ answered }) => answered), [false, false, true]);
  assert.deepEqual(present(seen[2]).workloads, {
    web: { ...unmeasured, generation: null, sampledAt: null, memoryLimitBytes: 'none' }, db: { ...unmeasured, generation: null, sampledAt: null },
  });
});
