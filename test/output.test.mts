import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, chmod, mkdir, mkdtemp, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { Data } from '../src/compose/yaml.ts';
import { newIdentity } from '../src/domain/identity.ts';
import { followRunLog, type FollowOptions } from '../src/run/follow.ts';
import type { RunRecord } from '../src/run/journal.ts';
import { redactLogStream } from '../src/run/logs.ts';
import { openOutput, outputKey, readOutput, segmentLimit } from '../src/run/output.ts';
import { readRunStatus } from '../src/run/status.ts';
import { openRunStore } from '../src/run/store.ts';
import { enrollTrust, reviewTrust } from '../src/trust/index.ts';
import { field, json, numberField, present, textField } from './json.mts';

const launcher = fileURLToPath(new URL('../bin/sbx.ts', import.meta.url));

async function fixture(t: TestContext, limit = segmentLimit) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-output-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const [tree, path] = [join(base, 'tree'), join(base, 'runs')];
  await mkdir(tree);
  await mkdir(path, { mode: 0o700 });
  const store = await openRunStore(path, { initialize: true });
  const run: RunRecord = { version: 1, id: newIdentity('run'), storeId: present(store.id), generation: newIdentity('generation'), tree,
    createdAt: Date.now(), expiresAt: null, status: 'ready', engine: null, resources: [], processes: [] };
  await store.save(run);
  const directory = store.outputPath(run.id);
  const output = openOutput(directory, ['web', 'Web', 'db'], Date.now, limit);
  t.after(() => output.close());
  async function follow(until: (lines: Data[]) => boolean, options: Partial<FollowOptions> = {}): Promise<Data[]> {
    const lines: Data[] = [];
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), 10_000);
    await followRunLog({ store: path, tree, id: run.id, pollMs: 5, ...options, signal: stop.signal, write(line) {
      if (stop.signal.aborted) return;
      lines.push(json(line));
      if (until(lines)) stop.abort();
    } });
    clearTimeout(timer);
    return lines;
  }
  return { base, tree, path, store, run, directory, output, follow };
}
const kinds = (lines: Data[]) => lines.map((line) => textField(line, 'type'));
const bytes = (lines: Data[], workload: string, stream = 'stdout') => Buffer.concat(lines.filter((line) => textField(line, 'type') === 'output' &&
  textField(line, 'workload') === workload && textField(line, 'stream') === stream).map((line) => Buffer.from(textField(line, 'data'), 'base64')));

void test('redaction holds across chunks and streams, and ordinary text is released at once', () => {
  const seen = { stdout: '', stderr: '' };
  const [out, err] = (['stdout', 'stderr'] as const).map((name) =>
    redactLogStream((chunk) => { seen[name] += chunk.toString(); }, ['invented-secret', 'inv']));
  assert.ok(out && err);
  out(Buffer.from('Password: '));
  assert.equal(seen.stdout, 'Password: ');
  out(Buffer.from('invented-'));
  err(Buffer.from('noise secret'));
  assert.deepEqual(seen, { stdout: 'Password: ', stderr: 'noise secret' });
  out(Buffer.from('secret ok in'));
  assert.equal(seen.stdout, 'Password: [redacted] ok ');
  out.flush?.();
  assert.equal(seen.stdout, 'Password: [redacted] ok in');
  // A longer secret that never completes still hides the shorter one it began with.
  out(Buffer.from('invented-sec!'));
  out.flush?.();
  assert.equal(seen.stdout, 'Password: [redacted] ok in[redacted]ented-sec!');
});

void test('follow keeps exact bytes, streams and order, resumes without repeats and ends with the run', async (t) => {
  const f = await fixture(t);
  const raw = Buffer.from([0xff, 0x00, 0xe4, 0x0a]);
  f.output.write('web', 'stdout', raw);
  f.output.write('web', 'stderr', Buffer.from('warn'));
  f.output.write('Web', 'stdout', Buffer.from('other case'));
  const first = await f.follow((lines) => lines.length === 3);
  assert.deepEqual([bytes(first, 'web'), bytes(first, 'web', 'stderr').toString(), bytes(first, 'Web').toString()], [raw, 'warn', 'other case']);
  assert.deepEqual(first.filter((line) => textField(line, 'workload') === 'web').map((line) => field(line, 'sequence')), [1, 2]);

  const since = textField(present(first[1]), 'cursor');
  f.output.write('web', 'stdout', Buffer.from('later'));
  const handled = new Set(first.slice(0, 2).map((line) => textField(line, 'data')));
  setTimeout(() => {
    f.output.write('db', 'stdout', Buffer.alloc(100_000, 'x'));
    f.output.close();
  }, 50);
  const rest = await f.follow(() => false, { since });
  assert.ok(rest.every((line) => textField(line, 'type') === 'end' || !handled.has(textField(line, 'data'))));
  assert.equal(bytes(rest, 'web').toString(), 'later');
  assert.equal(bytes(rest, 'db').length, 100_000);
  assert.equal(kinds(rest).at(-1), 'end');
  const filtered = await f.follow(() => false, { workload: 'Web' });
  assert.deepEqual(kinds(filtered), ['output', 'end']);
});

void test('output past the size limit is dropped with a marker for new, slow and returning readers', async (t) => {
  const f = await fixture(t, 4_096);
  f.output.write('web', 'stdout', Buffer.from('first'));
  const [first] = await f.follow((lines) => lines.length === 1);
  f.output.write('db', 'stdout', Buffer.from('quiet'));
  for (let index = 0; index < 200; index++) f.output.write('web', 'stdout', Buffer.from('line ' + index + '\n'));
  f.output.note('web', 'OUTPUT_INTERRUPTED');
  for (const since of [undefined, textField(present(first), 'cursor')]) {
    const lines = await f.follow((seen) => seen.some((line) => textField(line, 'type') === 'gap' && textField(line, 'reason') === 'OUTPUT_INTERRUPTED') &&
      bytes(seen, 'db').length > 0, { since });
    const [gap] = lines.filter((line) => textField(line, 'workload') === 'web');
    assert.ok(gap);
    assert.equal(textField(gap, 'reason'), 'OUTPUT_DROPPED');
    // What is missing and what is left add up to everything that was written.
    const kept = lines.filter((line) => textField(line, 'workload') === 'web').length - 1;
    assert.equal(numberField(gap, 'dropped') + kept, since === undefined ? 202 : 201);
    assert.match(bytes(lines, 'web').toString(), /line 199\n$/);
    // A busy workload does not push out the output of a quiet one.
    assert.equal(bytes(lines, 'db').toString(), 'quiet');
  }
  for (const name of await readdir(f.directory)) assert.ok((await stat(join(f.directory, name))).size <= 4_096);
});

void test('output continues with a marker after its files could not be rotated', async (t) => {
  const f = await fixture(t, 1_024);
  const fill = (text: string) => { for (let index = 0; index < 20; index++) f.output.write('web', 'stdout', Buffer.from(text)); };
  fill('before');
  await chmod(f.directory, 0o500);
  fill('lost');
  await chmod(f.directory, 0o700);
  // The other half of a rotation that stopped in the middle: the old name is gone and the new file does not exist yet.
  await rm(join(f.directory, outputKey('web') + '.new.jsonl'));
  assert.ok(readOutput(f.directory, new Map(), 'web')?.has('web'));
  f.output.write('web', 'stdout', Buffer.from('after'));
  const lines = await f.follow((seen) => bytes(seen, 'web').toString().endsWith('after'), { workload: 'web' });
  assert.match(bytes(lines, 'web').toString(), /after$/);
  assert.ok(lines.some((line) => textField(line, 'type') === 'gap' && textField(line, 'reason') === 'OUTPUT_DROPPED'));
});

void test('follow waits for a slow reader and then reports what it missed', async (t) => {
  const f = await fixture(t, 4_096);
  f.output.write('web', 'stdout', Buffer.from('first'));
  const reading = Promise.withResolvers<void>();
  const lines: Data[] = [];
  const stop = new AbortController();
  const following = followRunLog({ store: f.path, tree: f.tree, id: f.run.id, pollMs: 5, signal: stop.signal, async write(line) {
    lines.push(json(line));
    if (lines.length === 1) await reading.promise;
  } });
  while (!lines.length) await delay(5);
  for (let index = 0; index < 200; index++) f.output.write('web', 'stdout', Buffer.from('line ' + index));
  await delay(50);
  assert.equal(lines.length, 1);
  reading.resolve();
  f.output.close();
  await following;
  assert.equal(textField(present(lines[1]), 'reason'), 'OUTPUT_DROPPED');
  assert.match(bytes(lines, 'web').toString(), /line 199$/);
});

void test('a reader that rotates with the writer never repeats or silently skips a record', async (t) => {
  const f = await fixture(t, 8_192);
  let index = 0;
  const writer = setInterval(() => {
    for (let burst = 0; burst < 7 && index < 700; burst++) f.output.write('web', 'stdout', Buffer.from(String(index++)));
    if (index === 700) {
      clearInterval(writer);
      f.output.close();
    }
  }, 1);
  const lines = await f.follow(() => false, { workload: 'web' });
  let expected = 1;
  for (const line of lines.slice(0, -1)) {
    const sequence = numberField(line, 'sequence');
    if (textField(line, 'type') === 'gap') expected += numberField(line, 'dropped') - 1;
    else assert.equal(Buffer.from(textField(line, 'data'), 'base64').toString(), String(sequence - 1));
    assert.equal(sequence, expected++);
  }
  assert.equal(expected, 701);
});

void test('follow refuses a foreign cursor, an unknown workload, a missing log and a file others can read', async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.follow(() => true, { workload: 'wbe' }), { code: 'LOG_WORKLOAD' });
  f.output.write('web', 'stdout', Buffer.from('x'));
  const [line] = await f.follow(() => true);
  const other = { ...f.run, id: newIdentity('run'), status: 'stopped' as const };
  await f.store.save(other);
  await assert.rejects(f.follow(() => true, { id: other.id, since: textField(present(line), 'cursor') }), { code: 'LOG_CURSOR' });
  await assert.rejects(f.follow(() => true, { since: 'bm90IGpzb24' }), { code: 'LOG_CURSOR' });
  const [id, generation, key] = [f.run.id, f.run.generation, outputKey('web')];
  for (const value of [null, [1, id, generation], [2, id, generation, []], [1, id, 'other', []], [1, id, generation, {}], [1, id, generation, [7]],
    [1, id, generation, [[key]]], [1, id, generation, [['web', 1]]], [1, id, generation, [[key, 0]]], [1, id, generation, [[key, '1']]]]) {
    const since = Buffer.from(JSON.stringify(value)).toString('base64url');
    await assert.rejects(f.follow(() => true, { since }), { code: 'LOG_CURSOR' });
  }
  await assert.rejects(f.follow(() => true, { since: 'a'.repeat(200_000) }), { code: 'LOG_CURSOR' });
  await assert.rejects(f.follow(() => true, { id: other.id }), { code: 'RUN_LOG_UNAVAILABLE' });
  await assert.rejects(f.follow(() => true, { tree: join(f.base, 'elsewhere') }), { code: 'RUN_TREE_MISMATCH' });
  const [name] = (await readdir(f.directory)).filter((file) => file.endsWith('.jsonl'));
  await chmod(join(f.directory, present(name)), 0o644);
  await assert.rejects(f.follow(() => false), { code: 'RUN_LOG_INVALID' });
});

void test('damaged records are skipped with a marker, and records others can reach are refused', async (t) => {
  const f = await fixture(t);
  f.output.write('web', 'stdout', Buffer.from('one'));
  const file = join(f.directory, outputKey('web') + '.new.jsonl');
  const position = { workload: 'web', sequence: 2, at: new Date().toISOString() };
  const damaged = ['{"cut', 'null', '7', JSON.stringify(position), JSON.stringify({ ...position, data: 7, stream: 'stdout' }),
    JSON.stringify({ ...position, reason: 7 }), JSON.stringify({ ...position, sequence: 'x', reason: 'x' }), JSON.stringify({ ...position, at: 7, data: '', stream: '' })];
  await appendFile(file, damaged.join('\n') + '\n');
  await appendFile(file, JSON.stringify({ ...position, sequence: 4, stream: 'stdout', data: Buffer.from('four').toString('base64') }) + '\n');
  f.output.close();
  // A writer that is closed, or does not know the workload, keeps nothing.
  f.output.write('web', 'stdout', Buffer.from('late'));
  f.output.close();
  const lines = await f.follow(() => false);
  assert.deepEqual(kinds(lines), ['output', 'gap', 'output', 'end']);
  assert.equal(numberField(present(lines[1]), 'dropped'), 2);
  assert.equal(bytes(lines, 'web').toString(), 'onefour');

  await rm(file);
  await symlink(join(f.base, 'elsewhere'), file);
  await assert.rejects(f.follow(() => false), { code: 'RUN_LOG_INVALID' });
  await chmod(f.directory, 0o755);
  await assert.rejects(f.follow(() => false), { code: 'RUN_LOG_INVALID' });
  // A reader that has already left gets nothing and no error.
  await followRunLog({ store: f.path, tree: f.tree, id: f.run.id, signal: AbortSignal.abort(), write: () => assert.fail('unexpected line') });
});

void test('a live run streams its processes, hides secrets, withholds private workloads and stays responsive', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-output-')));
  const [tree, store, grantStore] = [join(base, 'tree'), join(base, 'runs'), join(base, 'grants')];
  await Promise.all([tree, store, grantStore].map((path) => mkdir(path, { mode: 0o700 })));
  const native = (script: string, extra: object = {}) => ({ run: 'native', workload: {}, argv: [process.execPath, '-e', script], ...extra });
  await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify({
    apiVersion: 'sandbox/v1alpha2', source: { kind: 'overlay' }, instance: { ttlSeconds: 120 }, identities: { lark: {} },
    services: {
      noisy: native(`const b=Buffer.alloc(65536,'y\\n');(function w(){while(process.stdout.write(b));process.stdout.once('drain',w)})()`),
      calm: native(`console.error('ready');process.on('SIGTERM',()=>{console.log('bye');process.exit()});setInterval(()=>{},1000)`),
      hidden: native(`console.log(process.env.LOGIN);setInterval(()=>{},1000)`, { addEnv: { LOGIN: '$' + '{identities.lark.password}' } }),
    },
  }));
  const authority = { launcher, grantStore, executableDirs: [dirname(process.execPath)] };
  await enrollTrust({ tree }, authority, (await reviewTrust({ tree }, authority)).reviewId);
  const scope = ['--run-store', store, '--tree', tree];
  const sbx = (...args: string[]) => spawn(process.execPath, [launcher, ...args, ...scope], { stdio: ['ignore', 'pipe', 'inherit'] });
  async function result(...args: string[]): Promise<string> {
    const child = sbx(...args);
    let out = '';
    child.stdout.setEncoding('utf8').on('data', (text: string) => { out += text; });
    await once(child, 'close');
    return out;
  }
  const id = textField(json(await result('up', '--detach', '--grant-store', grantStore)), 'id');
  t.after(async () => {
    await result('down', id);
    await rm(base, { recursive: true, force: true });
  });
  // Long enough for the noisy workload to fill its segments many times.
  await delay(1_500);
  const asked = Date.now();
  assert.equal((await readRunStatus({ store, tree, id })).live, true);
  assert.ok(Date.now() - asked < 2_000);
  const following = result('logs', id, '--follow', '--workload', 'calm');
  // A reader that stops reading gets a marker, not everything it missed.
  const slow = sbx('logs', id, '--follow', '--workload', 'noisy');
  await once(slow.stdout, 'readable');
  await delay(1_500);
  let text = '';
  for await (const chunk of slow.stdout.setEncoding('utf8') as AsyncIterable<string>) {
    text += chunk;
    if (/"type":"output"[^]*"reason":"OUTPUT_DROPPED"/.test(text)) break;
  }
  slow.kill();
  assert.match(text, /"type":"output"[^]*"reason":"OUTPUT_DROPPED"/);
  await delay(1_000);
  await result('down', id);
  const calm = (await following).trim().split('\n').map(json);
  assert.deepEqual([bytes(calm, 'calm', 'stderr').toString(), bytes(calm, 'calm').toString()], ['ready\n', 'bye\n']);
  assert.deepEqual([kinds(calm).at(-1), textField(present(calm.at(-1)), 'status')], ['end', 'stopped']);
  const hidden = (await result('logs', id, '--follow', '--workload', 'hidden')).trim().split('\n').map(json);
  assert.deepEqual(hidden.map((line) => textField(line, 'type')), ['gap', 'end']);
  assert.equal(textField(present(hidden[0]), 'reason'), 'OUTPUT_WITHHELD');
  assert.match(await result('logs', id, '--follow', '--workload', 'noisy'), /"reason":"OUTPUT_DROPPED"/);
});
