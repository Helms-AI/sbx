import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { enrollTrust, reviewTrust, revokeTrust } from '../src/trust/index.ts';
import { field, json, objectField, present, textField } from './json.mts';

const launcher = fileURLToPath(new URL('../bin/sbx.ts', import.meta.url));
const driver = fileURLToPath(new URL('./fixtures/terminal.py', import.meta.url));
type Step = ['expect' | 'send', string] | ['resize', number, number] | ['wait', number] | ['close'];

async function fixture(t: TestContext, services: object, ...flags: string[]) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-exec-')));
  const [tree, store, grantStore] = [join(base, 'tree'), join(base, 'runs'), join(base, 'grants')];
  await Promise.all([tree, store, grantStore].map((path) => mkdir(path, { mode: 0o700 })));
  await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify({
    apiVersion: 'sandbox/v1alpha2', source: { kind: 'overlay' }, instance: { ttlSeconds: 180 }, identities: { lark: {} }, services,
  }));
  const authority = { launcher, grantStore, executableDirs: [dirname(process.execPath)] };
  const review = await reviewTrust({ tree }, authority);
  await enrollTrust({ tree }, authority, review.reviewId);
  const scope = ['--run-store', store, '--tree', tree];

  function begin(args: string[], input?: Buffer) {
    const [head, tail] = args.includes('--') ? [args.slice(0, args.indexOf('--')), args.slice(args.indexOf('--'))] : [args, []];
    const child = spawn(process.execPath, [launcher, ...head, ...scope, ...tail], { stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks: { out: Buffer[]; err: Buffer[] } = { out: [], err: [] };
    child.stdout.on('data', (chunk: Buffer) => { chunks.out.push(chunk); });
    child.stderr.on('data', (chunk: Buffer) => { chunks.err.push(chunk); });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    const done = once(child, 'close').then(() => ({
      code: child.exitCode, out: Buffer.concat(chunks.out).toString(), err: Buffer.concat(chunks.err).toString(),
    }));
    return { child, done };
  }
  const sbx = (args: string[], input?: Buffer) => begin(args, input).done;
  const started = await sbx(['up', '--detach', '--grant-store', grantStore, ...flags]);
  assert.equal(started.code, 0, started.err);
  const id = textField(json(started.out), 'id');
  t.after(async () => {
    await sbx(['down', id]);
    await rm(base, { recursive: true, force: true });
  });
  const start = (args: string[]) => begin(['exec', id, ...args]);
  const exec = (args: string[], input?: Buffer) => sbx(['exec', id, ...args], input);
  async function terminal(args: string[], steps: Step[]) {
    const [head, tail] = args.includes('--') ? [args.slice(0, args.indexOf('--')), args.slice(args.indexOf('--'))] : [args, []];
    const child = spawn('python3', [driver, JSON.stringify(steps), process.execPath, launcher, 'exec', id, ...head, ...scope, ...tail],
      { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, TERM: 'xterm-256color', SHELL: '/bin/sh' } });
    let out = '';
    child.stdout.setEncoding('utf8').on('data', (text: string) => { out += text; });
    await once(child, 'close');
    const result = json(out);
    assert.equal(field(result, 'failed'), null, out);
    return { output: textField(result, 'output'), code: field(result, 'code'), restored: field(result, 'restored') };
  }
  // Follows the run until a line reports what `workload` uses.
  async function usage(workload: string) {
    const { child, done } = begin(['watch', '--usage', '1']);
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString();
      if (out.split('\n').slice(0, -1).some((line) => textField(json(line), 'type') === 'usage' && field(json(line), 'sampledAt') !== null)) child.kill('SIGTERM');
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
    await done;
    clearTimeout(timer);
    const lines = out.trim().split('\n').map(json);
    return objectField(present(lines.find((line) => textField(line, 'type') === 'usage' && field(line, 'sampledAt') !== null)), 'workloads', workload);
  }
  const status = async () => textField(json((await sbx(['status', id])).out), 'run', 'status');
  return { base, tree, id, authority, review, sbx, exec, start, terminal, status, usage };
}
const code = ({ err }: { err: string }) => textField(json(err.trim().split('\n').at(-1) ?? ''), 'error', 'code');

async function until(accept: () => Promise<boolean>, seconds = 15): Promise<void> {
  for (const limit = Date.now() + seconds * 1_000; !await accept(); await delay(50)) assert.ok(Date.now() < limit, 'Timed out.');
}
const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
const idle = [process.execPath, '-e', 'setInterval(()=>{},1000)'];
const native = (extra: object = {}) => ({ run: 'native', workload: {}, argv: idle, ...extra });

void test('exec runs a command beside a native service with its environment, streams and exit code', async (t) => {
  const secret = '$' + '{identities.lark.password}';
  const f = await fixture(t, { lamp: native({ addEnv: { COLOUR: 'amber', LOGIN: secret } }), moth: native() });
  // The review names every service that a command can be started in.
  assert.deepEqual(f.review.capabilities.filter(({ kind }) => kind === 'exec').map(({ id, scope }) => [id, scope['confinement']]),
    [['lamp', 'none'], ['moth', 'none']]);

  const used = await f.usage('moth');
  assert.match(textField(used, 'generation'), /^[a-f0-9-]{36}$/);
  assert.deepEqual([used['processes'], used['memoryLimitBytes'], used['networkSentBytes']], [1, 'none', 'unavailable']);
  // The system counts in steps of 0.01 s, which an idle service may not have reached.
  assert.ok(typeof used['cpuSeconds'] === 'number' && Number(used['memoryBytes']) > 5_000_000, JSON.stringify(used));

  const script = 'process.stdout.write(process.argv.slice(1).join());process.stderr.write("warn");process.exit(7)';
  const plain = await f.exec(['--workload', 'moth', '--', process.execPath, '-e', script, '--', '--tty', '-x', 'a b', '']);
  assert.deepEqual([plain.code, plain.out, plain.err], [7, '--tty,-x,a b,', 'warn']);

  const env = await f.exec(['--workload', 'lamp', '--', process.execPath, '-p', 'JSON.stringify([process.env.COLOUR,process.env.LOGIN,process.env.SBX_RUN_ID,process.cwd()])']);
  assert.deepEqual(json(env.out), ['amber', null, f.id, f.tree]);
  assert.match(env.err, /LOGIN/);

  const count = await f.exec(['--workload', 'moth', '--interactive', '--', 'wc', '-c'], Buffer.alloc(5_000_000, 'x'));
  assert.equal(count.out.trim(), '5000000');
  // Without --interactive the command has no input to wait for.
  assert.equal((await f.exec(['--workload', 'moth', '--', 'wc', '-c'], Buffer.from('ignored'))).out.trim(), '0');
  assert.equal((await f.exec(['--workload', 'moth', '--', '/bin/sh', '-c', 'kill -TERM $$'])).code, 143);

  assert.equal(code(await f.exec(['--workload', 'mth', '--', 'ls'])), 'EXEC_WORKLOAD');
  assert.equal(code(await f.exec(['--workload', 'moth', '--', 'no-such-program'])), 'EXEC_START');
  assert.equal(code(await f.exec(['--workload', 'moth', '--cwd', 'nowhere', '--', 'ls'])), 'EXEC_CWD');
  assert.equal(code(await f.exec(['--workload', 'moth', '--tty', '--', 'ls'])), 'EXEC_TERMINAL');
  assert.equal(await f.status(), 'ready');
  await revokeTrust(f.tree, f.authority);
  assert.equal(code(await f.exec(['--workload', 'moth', '--', 'ls'])), 'EXEC_APPROVAL');
});

// Draws on the alternate screen, reads single keys and follows the size of its window.
const fullScreen = `const o=process.stdout,i=process.stdin;i.setRawMode(true);o.write('\\x1b[?1049h');
const draw=()=>o.write('size '+o.rows+'x'+o.columns+' ');draw();o.on('resize',draw);
i.on('data',(k)=>{if(k[0]===3)o.write('interrupt ');if(k[0]===113){o.write('\\x1b[?1049lbye');i.setRawMode(false);process.exit(5)}})`;

void test('a full-screen program works, resizes and exits correctly in a native service', async (t) => {
  const f = await fixture(t, { moth: native() });
  const screen = await f.terminal(['--workload', 'moth', '--interactive', '--tty', '--', process.execPath, '-e', fullScreen],
    [['expect', 'size 24x80'], ['resize', 40, 120], ['expect', 'size 40x120'], ['send', '\x03'], ['expect', 'interrupt'], ['send', 'q'], ['expect', 'bye']]);
  assert.deepEqual([screen.code, screen.restored], [5, true]);

  const shell = await f.terminal(['--workload', 'moth', '--shell'],
    [['send', 'echo $((40+2)); stty size\n'], ['expect', '42'], ['expect', '24 80'], ['send', 'echo go; sleep 30\n'], ['expect', 'go\r\n'], ['resize', 30, 90], ['wait', 0.5],
      // Ctrl-C also discards what was typed ahead, so the next line waits for the prompt.
      ['send', '\x03'], ['wait', 1], ['send', 'stty size; exit 3\n'], ['expect', '30 90']]);
  assert.equal(shell.code, 3);
  assert.equal(await f.status(), 'ready');
});

void test('closing the client, or the run, ends the command and never the other way round', async (t) => {
  const f = await fixture(t, { moth: native() });
  // It ignores the hang-up, so it has to be forced.
  const holds = (name: string) => `require('fs').writeFileSync(${JSON.stringify(join(f.base, name))},String(process.pid));process.on('SIGHUP',()=>{});console.log('holding');setInterval(()=>{},1000)`;
  const pid = async (name: string) => Number(await readFile(join(f.base, name), 'utf8').catch(() => '0'));
  const args = (name: string) => ['--workload', 'moth', '--', process.execPath, '-e', holds(name)];

  await f.terminal(['--tty', '--interactive', ...args('hangup')], [['expect', 'holding'], ['close']]);
  const first = await pid('hangup');
  assert.ok(first);
  await until(() => Promise.resolve(!alive(first)));
  assert.equal(await f.status(), 'ready');

  // The command itself ends on the hang-up. What it started does not, and goes with it.
  const parent = `require('child_process').spawn(process.execPath,['-e',${JSON.stringify(holds('child'))}],{stdio:'inherit'});setInterval(()=>{},1000)`;
  const family = f.start(['--workload', 'moth', '--', process.execPath, '-e', parent]);
  await until(async () => await pid('child') > 0);
  family.child.kill('SIGHUP');
  assert.equal((await family.done).code, 129);
  await until(async () => !alive(await pid('child')));

  const running = f.exec(args('down'));
  await until(async () => await pid('down') > 0);
  await f.sbx(['down', f.id]);
  assert.equal((await running).code, 137);
  assert.equal(alive(await pid('down')), false);
  assert.ok(code(await f.exec(['--workload', 'moth', '--', 'ls'])));
});

void test('exec opens commands and terminals in a container and ends them with the client', {
  skip: process.env['SBX_TEST_DOCKER'] !== '1' && 'set SBX_TEST_DOCKER=1 to use a local Docker engine',
}, async (t) => {
  const socket = process.env['SBX_TEST_DOCKER_SOCKET'] ?? '/var/run/docker.sock';
  const f = await fixture(t, { lamp: { run: 'container', workload: { image: 'busybox:1.37' }, argv: ['sleep', '600'] } }, '--docker-socket', socket);
  const lamp = ['--workload', 'lamp'];
  const used = await f.usage('lamp');
  t.diagnostic('usage ' + JSON.stringify(used));
  assert.ok(Number(used['cpuSeconds']) > 0, JSON.stringify(used));
  assert.notEqual(used['memoryBytes'], 0);
  const plain = await f.exec([...lamp, '--cwd', '/tmp', '--', 'sh', '-c', 'pwd; echo warn >&2; exit 7']);
  assert.deepEqual([plain.code, plain.out, plain.err], [7, '/tmp\n', 'warn\n']);
  assert.equal((await f.exec([...lamp, '--interactive', '--', 'wc', '-c'], Buffer.alloc(5_000_000, 'x'))).out, '5000000\n');
  assert.equal((await f.exec([...lamp, '--', 'sh', '-c', 'yes | head -c 5000000'])).out.length, 5_000_000);
  assert.equal((await f.exec([...lamp, '--', 'no-such-program'])).code, 127);
  assert.equal(code(await f.exec([...lamp, '--cwd', 'tmp', '--', 'ls'])), 'EXEC_CWD');

  const editor = await f.terminal([...lamp, '--interactive', '--tty', '--', 'sh', '-c', 'vi /tmp/note; echo "code $?"; cat /tmp/note; stty size; exit 5'],
    // This vi can lose a key that arrives while it redraws for a new size, so typing waits for the last row.
    [['expect', '/tmp/note'], ['resize', 40, 120], ['expect', '\x1b[40;1H'], ['send', 'ihello lamp'], ['expect', 'hello lamp'],
      // An escape with a key right behind it reads as one key.
      ['send', '\x1b'], ['wait', 1], ['send', ':wq\r'],
      ['expect', 'code 0'], ['expect', 'hello lamp'], ['expect', '40 120']]);
  assert.deepEqual([editor.code, editor.restored], [5, true]);
  assert.equal((await f.terminal([...lamp, '--shell'], [['send', 'echo $((40+2))\n'], ['expect', '42'], ['send', 'exit 3\n']])).code, 3);

  const processes = async () => (await f.exec([...lamp, '--', 'ps', '-o', 'args'])).out;
  await f.terminal([...lamp, '--interactive', '--tty', '--', 'sh', '-c', 'trap "" HUP; sleep 501 & echo holding; wait; sleep 502'],
    [['expect', 'holding'], ['close']]);
  await until(async () => !/sleep 50\d/.test(await processes()));
  assert.match(await processes(), /sleep 600/);
  // A command without the mark cannot be found, and sbx does not claim that it ended.
  const bare = f.start([...lamp, '--', 'env', '-i', '/bin/sleep', '20']);
  await until(async () => (await processes()).includes('/bin/sleep 20'));
  bare.child.kill('SIGTERM');
  assert.equal(code(await bare.done), 'EXEC_ABANDONED');
  assert.equal(await f.status(), 'ready');
});
