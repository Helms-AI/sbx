import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { RunId } from '../src/domain/identity.ts';
import { newIdentity } from '../src/domain/identity.ts';
import type { RunRecord } from '../src/run/journal.ts';
import { openRunStore } from '../src/run/store.ts';
import { watchRuns, type WatchLine } from '../src/run/watch.ts';
import { field, json, listField, present, textField } from './json.mts';

const launcher = fileURLToPath(new URL('../bin/sbx.ts', import.meta.url));

async function fixture(t: TestContext) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-watch-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const path = join(base, 'runs');
  await mkdir(path, { mode: 0o700 });
  const store = await openRunStore(path, { initialize: true });
  const record = (tree: string, fields: Partial<RunRecord> = {}): RunRecord => ({
    version: 1, id: newIdentity('run'), storeId: present(store.id), generation: newIdentity('generation'), tree,
    createdAt: Date.now(), expiresAt: null, status: 'starting', engine: null, resources: [], processes: [], ...fields,
  });
  const event = (id: string, type: string) => appendFile(store.eventsPath(id), JSON.stringify({ run: id, type }) + '\n', { mode: 0o600 });
  return { base, path, store, record, event, tree: join(base, 'tree') };
}
function watchLine(value: unknown): WatchLine {
  assert.ok(isWatchLine(value));
  return value;
}
const isWatchLine = (value: unknown): value is WatchLine => value !== null && typeof value === 'object' &&
  ['version', 'type', 'sequence', 'at', 'cursor'].every((key) => Object.hasOwn(value, key));
type Fixture = Awaited<ReturnType<typeof fixture>>;

const evidence = (validUntil: number) => ({ at: 1, validUntil, reason: null });

// Runs one connection until `until` accepts its lines, then disconnects.
async function connect(f: Fixture, until: (lines: WatchLine[]) => boolean, options: { since?: string; all?: boolean; act?: () => Promise<unknown> } = {}) {
  const stop = new AbortController();
  const lines: WatchLine[] = [];
  const timer = setTimeout(() => stop.abort(), 5_000);
  let acted = false;
  const { act, ...rest } = options;
  await watchRuns({
    store: f.path, tree: f.tree, all: true, ...rest, signal: stop.signal, pollMs: 10,
    write(text) {
      const line = watchLine(json(text));
      lines.push(line);
      if (line.type === 'snapshot' && act && !acted) {
        acted = true;
        void act();
      }
      if (until(lines)) stop.abort();
    },
  });
  clearTimeout(timer);
  assert.ok(until(lines), 'The stream ended early: ' + JSON.stringify(lines));
  return lines;
}
const events = (lines: WatchLine[]) => lines.flatMap((line) => line.type === 'event' ? [textField(json(JSON.stringify(line.event)), 'type')] : []);
const last = (lines: WatchLine[]) => present(lines.at(-1)).cursor;

void test('watch prints one snapshot of every run, then numbered changes from all trees', async (t) => {
  const f = await fixture(t);
  const started = randomUUID();
  const one = f.record('/one', { status: 'ready', summary: { evidence: evidence(Date.now() + 60_000), log: '/private/log', secret: 'hidden',
    listeners: [{ id: 'main', origin: 'http://127.0.0.1:1' }], endpoints: [], workloads: { api: { generation: started, pid: 9 }, odd: { generation: 7 } } } });
  await f.store.save(one);
  const two = f.record('/two');
  const lines = await connect(f, (seen) => events(seen).length === 1 && seen.some((line) => line.type === 'run'), {
    async act() {
      await f.store.save(two);
      await f.event(two.id, 'job');
    },
  });
  const [first] = lines;
  assert.ok(first?.type === 'snapshot');
  assert.equal(first.resumed, false);
  assert.deepEqual(first.runs.map(({ id }) => id), [one.id]);
  assert.deepEqual(first.runs[0]?.listeners, [{ id: 'main', origin: 'http://127.0.0.1:1' }]);
  assert.deepEqual(first.runs[0]?.workloads, { api: { generation: started }, odd: { generation: null } });
  assert.ok(!JSON.stringify(lines).includes('hidden') && !JSON.stringify(lines).includes('/private/log'));
  assert.deepEqual(lines.map(({ sequence }) => sequence), lines.map((_, index) => index + 1));
  assert.ok(lines.some((line) => line.type === 'run' && line.run.id === two.id));

  const scoped = await connect({ ...f, tree: '/one' }, (seen) => seen.length === 1, { all: false });
  assert.ok(scoped[0]?.type === 'snapshot');
  assert.deepEqual(scoped[0].runs.map(({ id }) => id), [one.id]);
});

void test('a client that reconnects with its cursor receives every event it missed exactly once', async (t) => {
  const f = await fixture(t);
  const kept = f.record('/one');
  await f.store.save(kept);
  await f.event(kept.id, 'status');
  const before = await connect(f, (seen) => events(seen).length === 1, { act: () => f.event(kept.id, 'probe') });
  assert.deepEqual(events(before), ['probe']);
  // While nobody listens, one run moves on and ends, and another starts and ends.
  await f.event(kept.id, 'check');
  await f.store.save({ ...kept, status: 'stopped' });
  const brief = f.record('/two', { status: 'stopped' });
  await f.store.save(brief);
  await f.event(brief.id, 'job');
  const after = await connect(f, (seen) => events(seen).length === 2, { since: last(before) });
  assert.ok(after[0]?.type === 'snapshot');
  assert.equal(after[0].resumed, true);
  assert.equal(after[0].sequence, present(before.at(-1)).sequence + 1);
  assert.deepEqual(events(after).sort(), ['check', 'job']);
  assert.ok(!after.some(({ type }) => type === 'gap'));
  // A client that stops reading right after the snapshot has not seen the replayed events yet.
  const cut = await connect(f, (seen) => events(seen).length === 2, { since: present(after[0]).cursor });
  assert.deepEqual(events(cut).sort(), ['check', 'job']);
  const idle = await connect(f, (seen) => seen.length > 0, { since: last(after) });
  assert.deepEqual(events(idle), []);
});

void test('watch reports events it cannot replay and refuses a cursor it did not issue', async (t) => {
  const f = await fixture(t);
  const run = f.record('/one');
  await f.store.save(run);
  await f.event(run.id, 'status');
  const before = await connect(f, (seen) => events(seen).length === 1, { act: () => f.event(run.id, 'probe') });
  await writeFile(f.store.eventsPath(run.id), '');
  const reset = await connect(f, (seen) => seen.some(({ type }) => type === 'gap'), { since: last(before) });
  assert.ok(reset.some((line) => line.type === 'gap' && line.reason === 'EVENTS_RESET' && line.run === run.id));
  await f.event(run.id, 'truncated');
  const cut = await connect(f, (seen) => seen.some((line) => line.type === 'gap' && line.reason === 'EVENTS_TRUNCATED'), { since: last(reset) });
  assert.ok(cut.some((line) => line.type === 'gap' && line.run === run.id));
  await rm(join(f.path, run.id + '.json'));
  const gone = await connect(f, (seen) => seen.some(({ type }) => type === 'gap'), { since: last(cut) });
  assert.ok(gone.some((line) => line.type === 'gap' && line.reason === 'RUN_MISSING'));

  const other = await fixture(t);
  const refuse = (since: string, target = f) => assert.rejects(connect(target, () => true, { since }), { code: 'WATCH_CURSOR' });
  // Every part of a cursor is checked, because it comes from outside.
  const known = newIdentity('run');
  for (const value of [null, [], [2, null, 1, 1, []], [1, 7, 1, 1, []], [1, null, -1, 1, []], [1, null, 1, 'x', []], [1, null, 1, 1, {}],
    [1, null, 1, 1, [7]], [1, null, 1, 1, [[known]]], [1, null, 1, 1, [['../x', 'g', 0]]], [1, null, 1, 1, [[known, 7, 0]]], [1, null, 1, 1, [[known, 'g', -1]]]]) {
    await refuse(Buffer.from(JSON.stringify(value)).toString('base64url'));
  }
  await refuse('a'.repeat(2_000_000));
  await refuse(last(before), other);
  for (const bad of ['nonsense', Buffer.from('{}').toString('base64url'), Buffer.from('null').toString('base64url'), 'x'.repeat(200_000)]) await refuse(bad);
});

void test('watch marks stale evidence, expiry and cleanup, and one bad record does not end it', async (t) => {
  const f = await fixture(t);
  const run = f.record('/one', { status: 'ready', expiresAt: Date.now() + 60_000, summary: { evidence: evidence(Date.now() + 150) } });
  await f.store.save(run);
  const stale = await connect(f, (seen) => seen.some((line) => line.type === 'run' && line.run.status === 'unknown'));
  assert.ok(stale[0]?.type === 'snapshot');
  assert.deepEqual([stale[0].runs[0]?.status, stale[0].runs[0]?.expiresAt], ['ready', run.expiresAt]);
  assert.ok(stale.some((line) => line.type === 'run' && line.run.reason === 'EVIDENCE_STALE'));

  const token = newIdentity('resource');
  const leftover = { kind: 'network' as const, token, logical: 'net', name: `workbench-run-${run.id}-${token}`, state: 'recorded' as const, id: 'n1' };
  await f.store.save({ ...run, status: 'stopping', engine: 'engine', resources: [leftover] });
  const pending = await connect(f, (seen) => seen.length === 1);
  assert.ok(pending[0]?.type === 'snapshot');
  assert.deepEqual(pending[0].runs[0]?.cleanup, { pending: true, resources: 1, processes: 0 });

  const broken: RunId = newIdentity('run');
  const lines = await connect(f, (seen) => events(seen).length === 1 && seen.some(({ type }) => type === 'gap'), {
    async act() {
      await writeFile(join(f.path, broken + '.json'), '{}', { mode: 0o600 });
      await chmod(join(f.path, broken + '.json'), 0o600);
      await delay(40);
      await f.event(run.id, 'job');
    },
  });
  assert.equal(lines.filter((line) => line.type === 'gap' && line.reason === 'RUN_RECORD_INVALID' && line.run === broken).length, 1);
});

void test('the watch command waits for a first store, sends heartbeats and ends when its reader goes away', async (t) => {
  const f = await fixture(t);
  const home = join(f.base, 'home');
  await mkdir(home);
  const child = spawn(process.execPath, [launcher, 'watch', '--all', '--heartbeat', '1'],
    { env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'inherit'] });
  const first: unknown = (await once(child.stdout, 'data'))[0];
  assert.ok(Buffer.isBuffer(first));
  const line = json(present(first.toString().split('\n')[0]));
  assert.deepEqual([field(line, 'version'), field(line, 'type'), field(line, 'store'), listField(line, 'runs')], [1, 'snapshot', null, []]);
  const second: unknown = (await once(child.stdout, 'data'))[0];
  assert.ok(Buffer.isBuffer(second));
  assert.equal(textField(json(second.toString().trim()), 'type'), 'heartbeat');
  child.stdout.destroy();
  assert.deepEqual(await once(child, 'close'), [0, null]);
});

void test('watch reports an event file that stops being private while the stream is open, once', async (t) => {
  const f = await fixture(t);
  const run = f.record('/one');
  await f.store.save(run);
  await f.event(run.id, 'status');
  const lines = await connect(f, (seen) => events(seen).includes('job'), {
    async act() {
      await chmod(f.store.eventsPath(run.id), 0o644);
      await delay(60);
      await chmod(f.store.eventsPath(run.id), 0o600);
      await f.event(run.id, 'job');
    },
  });
  assert.equal(lines.filter((line) => line.type === 'gap' && line.reason === 'EVENTS_INVALID').length, 1);
});

void test('watch reports a moved expiry', async (t) => {
  const f = await fixture(t);
  const run = f.record('/one', { expiresAt: 1_000 });
  await f.store.save(run);
  const moved = (lines: WatchLine[]) => lines.some((line) => line.type === 'run' && line.run.expiresAt === 2_000);
  assert.ok(moved(await connect(f, moved, { act: () => f.store.save({ ...run, expiresAt: 2_000 }) })));
});
