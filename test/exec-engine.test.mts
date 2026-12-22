import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { newIdentity } from '../src/domain/identity.ts';
import { openControl } from '../src/run/control.ts';
import { RunError } from '../src/run/errors.ts';
import { marks, objectName, type RunRecord } from '../src/run/journal.ts';
import { outputKey } from '../src/run/output.ts';
import type { ExecTarget } from '../src/run/stages/exec.ts';
import { openRunStore } from '../src/run/store.ts';
import { field, json, listField, objectField, present, textField } from './json.mts';

const launcher = fileURLToPath(new URL('../bin/sbx.ts', import.meta.url));
const driver = fileURLToPath(new URL('./fixtures/terminal.py', import.meta.url));
type Step = ['expect' | 'send', string] | ['signal', number] | ['resize', number, number] | ['wait', number] | ['close'];
interface Exec { argv: string[]; env: string[]; tty: boolean; stdin: boolean; cwd?: string; child?: ChildProcess; code?: number; sizes: string[] }

async function body(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request as AsyncIterable<Buffer>) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}
function frame(channel: number, data: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header[0] = channel;
  header.writeUInt32BE(data.length, 4);
  return Buffer.concat([header, data]);
}

/** An engine with one container. Its commands are processes of this machine, and it can be told to misbehave. */
async function engine(socket: string, container: string, labels: () => Record<string, string>) {
  const execs = new Map<string, Exec>();
  const state = { id: 'engine-1', running: true, shell: '/bin/sh', shellCode: 0, canEnd: true, refuse: false, missed: false, cut: false, report: {}, slowSize: 0, refusedSizes: 0 };
  const server = createServer((request, response) => {
    void (async () => {
      const path = (request.url ?? '').replace('/v1.48', '');
      const reply = (value: unknown, status = 200) => response.writeHead(status).end(value === undefined ? '' : JSON.stringify(value));
      if (path === '/info') {
        reply({ ID: state.id, ServerVersion: '28.5.2', OSType: 'linux', OperatingSystem: 'Docker Desktop' });
      } else if (path.startsWith('/containers/json')) {
        reply([{ Id: container, Labels: labels(), State: state.running ? 'running' : 'exited' }]);
      } else if (path === `/containers/${container}/exec`) {
        const asked = json(await body(request));
        const id = randomBytes(32).toString('hex');
        const cwd = objectField(asked)['WorkingDir'];
        execs.set(id, { argv: listField(asked, 'Cmd').map(String), env: listField(asked, 'Env').map(String), sizes: [],
          tty: field(asked, 'Tty') === true, stdin: field(asked, 'AttachStdin') === true, ...(typeof cwd === 'string' && { cwd }) });
        reply({ Id: id }, 201);
      } else {
        const [, , id = '', action = ''] = path.split(/[/?]/);
        const exec = present(execs.get(id));
        if (action === 'resize') {
          if (state.refusedSizes-- > 0) {
            reply({ message: 'not running yet' }, 500);
            return;
          }
          const wait = state.slowSize;
          state.slowSize = 0;
          await delay(wait);
          exec.sizes.push(path.split('?')[1] ?? '');
          reply(undefined);
        } else reply({ ID: id, ContainerID: container, Running: exec.code === undefined, ExitCode: exec.code ?? null, ...state.report });
      }
    })();
  });
  server.on('upgrade', (request: IncomingMessage, peer: Duplex, head: Buffer) => {
    const exec = present(execs.get((request.url ?? '').split('/')[3] ?? ''));
    peer.on('error', () => {});
    if (state.refuse) {
      peer.end('HTTP/1.1 409 Conflict\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    peer.write('HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n');
    const send = (channel: number, data: Buffer) => peer.write(exec.tty ? data : frame(channel, data));
    const finish = (code: number) => {
      exec.code = code;
      peer.end();
    };
    const [program = '', ...args] = exec.argv;
    const script = args[1] ?? '';
    if (script.startsWith('command -v')) {
      send(1, Buffer.from(state.shell + '\n'));
      finish(state.shellCode);
      return;
    }
    if (script.includes('/proc/[0-9]*')) {
      const marked = [...execs.values()].filter(({ env }) => env.includes('SBX_EXEC_ID=' + String(args.at(-1))));
      if (state.canEnd && !state.missed) for (const { child } of marked) child?.kill('SIGKILL');
      finish(state.canEnd ? 0 : 1);
      return;
    }
    // The start request has a body, which arrives before anything that is typed.
    const length = Number(request.headers['content-length']);
    let skip = length;
    const child = spawn(program, args, { cwd: exec.cwd ?? tmpdir(), env: { PATH: process.env['PATH'], ...Object.fromEntries(exec.env.map((item) => [item.slice(0, item.indexOf('=')), item.slice(item.indexOf('=') + 1)])) } });
    exec.child = child;
    const input = (data: Buffer) => {
      const rest = data.subarray(Math.min(skip, data.length));
      skip -= data.length - rest.length;
      if (rest.length && exec.stdin) child.stdin.write(rest);
    };
    child.stdin.on('error', () => {});
    input(head);
    peer.on('data', input);
    peer.on('end', () => child.stdin.end());
    if (!exec.stdin) child.stdin.end();
    child.stdout.on('data', (data: Buffer) => {
      send(1, data);
      // The connection breaks in the middle of a frame, and the command runs on.
      if (state.cut) peer.end(Buffer.from([1, 0, 0]));
    });
    child.stderr.on('data', (data: Buffer) => send(2, data));
    child.on('error', () => finish(127));
    child.on('close', (code) => finish(code ?? 137));
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  return { state, execs, close() {
    for (const { child } of execs.values()) child?.kill('SIGKILL');
    server.closeAllConnections();
    server.close();
  } };
}

async function fixture(t: TestContext) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-attach-')));
  const [tree, path, socket] = [join(base, 'tree'), join(base, 'runs'), join(base, 's')];
  await mkdir(tree);
  await mkdir(path, { mode: 0o700 });
  const store = await openRunStore(path, { initialize: true });
  const container = randomBytes(32).toString('hex');
  const base64 = { id: newIdentity('run'), storeId: present(store.id), generation: newIdentity('generation') };
  const token = newIdentity('resource');
  const run: RunRecord = { version: 1, ...base64, tree, managed: true, status: 'ready', engine: 'docker:engine-1', createdAt: Date.now(), expiresAt: null, processes: [],
    providers: { runtime: { instance: 'docker', type: 'docker', version: null, options: { socket } } },
    resources: [{ kind: 'container', token, logical: 'lamp', name: objectName(base64, { token }), state: 'recorded', id: container }] };
  await store.lock(run.id, () => store.save(run), true);
  await mkdir(store.workPath(run.id), { mode: 0o700 });
  const labels = { ...marks(base64, { token }) };
  const fake = await engine(socket, container, () => labels);
  const reply: { target: ExecTarget; before: () => Promise<void> } = { target: { workload: 'lamp', confinement: 'container', container }, before: async () => {} };
  const close = await openControl({ id: run.id, generation: run.generation, workPath: store.workPath(run.id) }, new AbortController().signal, {
    check: () => assert.fail(), status: () => assert.fail(), drain: () => assert.fail(), extend: () => assert.fail(), usage: () => assert.fail(),
    async exec(_signal, _replied, key) {
      assert.equal(key, outputKey('lamp'));
      await reply.before();
      return { target: reply.target };
    },
  });
  t.after(async () => {
    await close();
    fake.close();
    await rm(base, { recursive: true, force: true });
  });
  const line = (args: string[], command: string[]) => [launcher, 'exec', run.id, '--workload', 'lamp', '--run-store', path, '--tree', tree, ...args,
    ...(command.length ? ['--', ...command] : [])];
  function start(args: string[], command: string[]) {
    const child = spawn(process.execPath, line(args, command), { stdio: ['pipe', 'pipe', 'pipe'] });
    const seen = { out: '', err: '' };
    child.stdout.setEncoding('utf8').on('data', (text: string) => { seen.out += text; });
    child.stderr.setEncoding('utf8').on('data', (text: string) => { seen.err += text; });
    child.stdin.on('error', () => {});
    const done = once(child, 'close').then(() => ({ code: child.exitCode, ...seen }));
    return { child, seen, done };
  }
  async function exec(args: string[], command: string[], input = '') {
    const { child, done } = start(args, command);
    child.stdin.end(input);
    return done;
  }
  const refused = async (args: string[], command: string[]) => textField(json((await exec(args, command)).err), 'error', 'code');
  async function terminal(args: string[], command: string[], steps: Step[]) {
    const child = spawn('python3', [driver, JSON.stringify(steps), process.execPath, ...line(args, command)],
      { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, TERM: 'vt100', COLORTERM: 'truecolor' } });
    let out = '';
    child.stdout.setEncoding('utf8').on('data', (text: string) => { out += text; });
    await once(child, 'close');
    const result = json(out);
    assert.equal(field(result, 'failed'), null, out);
    return result;
  }
  const latest = () => present([...fake.execs.values()].at(-1));
  return { fake, path, tree, store, run, reply, labels, exec, start, refused, terminal, latest };
}

void test('exec passes streams, input, directory and exit code through an engine', async (t) => {
  const f = await fixture(t);
  const plain = await f.exec(['--cwd', '/'], ['/bin/sh', '-c', 'pwd; echo warn >&2; cat; exit 7'], 'ignored');
  assert.deepEqual(plain, { code: 7, out: '/\n', err: 'warn\n' });
  assert.deepEqual([f.latest().tty, f.latest().stdin], [false, false]);
  assert.equal((await f.exec(['--interactive'], ['cat'], 'typed')).out, 'typed');
  assert.equal((await f.exec(['--interactive', '--shell'], [], 'exit 4\n')).code, 4);
  assert.deepEqual(f.latest().argv, ['/bin/sh']);
});

void test('a terminal session sends its size, its type and single keys, and restores the terminal', async (t) => {
  const f = await fixture(t);
  const script = 'const i=process.stdin;console.log("up",process.env.TERM);i.on("data",(k)=>{if(k[0]===3)console.log("key 3");if(k[0]===113)process.exit(5)})';
  const result = await f.terminal(['--interactive', '--tty'], [process.execPath, '-e', script],
    [['expect', 'up vt100'], ['resize', 40, 120], ['send', '\x03'], ['expect', 'key 3'], ['wait', 0.5], ['send', 'q']]);
  assert.deepEqual([field(result, 'code'), field(result, 'restored')], [5, true]);
  assert.ok(f.latest().env.includes('COLORTERM=truecolor'));
  assert.deepEqual([f.latest().sizes[0], f.latest().sizes.at(-1)], ['h=24&w=80', 'h=40&w=120']);
});

void test('a terminal ends at its latest size when the engine is slow or not ready for one', async (t) => {
  const f = await fixture(t);
  const script = 'console.log("up");process.stdin.on("data",()=>process.exit(0))';
  for (const trouble of [{ slowSize: 700 }, { refusedSizes: 2 }]) {
    Object.assign(f.fake.state, { slowSize: 0, refusedSizes: 0 }, trouble);
    await f.terminal(['--interactive', '--tty'], [process.execPath, '-e', script],
      [['expect', 'up'], ['resize', 40, 120], ['wait', 1.5], ['send', 'q']]);
    assert.equal(f.latest().sizes.at(-1), 'h=40&w=120', JSON.stringify(trouble));
  }
});

void test('a client that leaves ends its command, and says so when it cannot', async (t) => {
  const f = await fixture(t);
  const leave = async (signal: NodeJS.Signals) => {
    const { child, seen, done } = f.start([], ['/bin/sh', '-c', 'echo up; exec sleep 30']);
    while (!seen.out.includes('up') && child.exitCode === null) await once(child.stdout, 'data');
    child.kill(signal);
    return done;
  };
  assert.equal((await leave('SIGTERM')).code, 143);
  assert.equal(f.latest().code, 0);
  assert.equal((await leave('SIGINT')).code, 130);
  // The script finds nothing, but the engine still runs the command: it dropped its mark.
  f.fake.state.missed = true;
  assert.equal(textField(json((await leave('SIGTERM')).err), 'error', 'code'), 'EXEC_ABANDONED');
  f.fake.state.missed = false;
  f.fake.state.canEnd = false;
  const abandoned = await leave('SIGHUP');
  assert.equal(textField(json(abandoned.err), 'error', 'code'), 'EXEC_ABANDONED');
});

void test('exec refuses a container, engine or run that is not the one it was approved for', async (t) => {
  const f = await fixture(t);
  const { state } = f.fake;
  const ls = ['ls'];
  assert.equal(await f.refused(['--cwd', 'tmp'], ls), 'EXEC_CWD');
  state.shellCode = 1;
  assert.equal(await f.refused(['--shell'], []), 'EXEC_SHELL');
  state.refuse = true;
  assert.equal(await f.refused([], ls), 'ENGINE_OPERATION');
  state.refuse = false;
  state.id = 'engine-2';
  assert.equal(await f.refused([], ls), 'ENGINE_CHANGED');
  state.id = 'engine-1';
  const created = f.fake.execs.size;
  state.running = false;
  assert.equal(await f.refused([], ls), 'OWNERSHIP_MISMATCH');
  state.running = true;
  f.labels['io.sandbox.generation'] = randomUUID();
  assert.equal(await f.refused([], ls), 'OWNERSHIP_MISMATCH');
  assert.equal(f.fake.execs.size, created, 'nothing starts in a foreign container');

  const { target } = f.reply;
  f.reply.target = { workload: 'lamp', confinement: 'container', container: 'f'.repeat(64) };
  assert.equal(await f.refused([], ls), 'OWNERSHIP_MISMATCH');
  // A supervisor of another version may answer with fields this client does not know.
  Object.assign(f.reply, { target: { workload: 'lamp', confinement: 'none', cwd: '/', environment: { A: 1 }, withheld: [] } });
  assert.equal(await f.refused([], ls), 'CONTROL_UNAVAILABLE');
  f.reply.target = target;
  await f.store.lock(f.run.id, () => f.store.save({ ...f.run, providers: { runtime: { instance: 'other', type: 'other', version: null, options: {} } } }));
  assert.equal(await f.refused([], ls), 'EXEC_UNSUPPORTED');
  // The run begins to stop while its approval is checked.
  f.reply.before = () => f.store.lock(f.run.id, () => f.store.save({ ...f.run, status: 'stopping' }));
  assert.equal(await f.refused([], ls), 'EXEC_UNAVAILABLE');
});

void test('a journal that cannot be read for a moment does not end a native command', async (t) => {
  const f = await fixture(t);
  f.reply.target = { workload: 'lamp', confinement: 'none', cwd: f.tree, environment: {}, withheld: [] };
  const { child, seen, done } = f.start([], [process.execPath, '-e', 'console.log("up");setTimeout(()=>process.exit(6),6000)']);
  while (!seen.out.includes('up') && child.exitCode === null) await once(child.stdout, 'data');
  await chmod(f.path, 0o000);
  await delay(2_500);
  await chmod(f.path, 0o700);
  assert.equal((await done).code, 6);
});

void test('a native terminal passes on typed signals and hangs up when its client is told to stop', async (t) => {
  const f = await fixture(t);
  f.reply.target = { workload: 'lamp', confinement: 'none', cwd: f.tree, environment: {}, withheld: [] };
  const script = 'process.on("SIGINT",()=>console.log("typed"));process.on("SIGHUP",()=>{console.log("hung up");process.exit(4)});console.log("up");setInterval(()=>{},1000)';
  const result = await f.terminal(['--interactive', '--tty'], [process.execPath, '-e', script],
    [['expect', 'up'], ['send', '\x03'], ['expect', 'typed'], ['signal', 15], ['expect', 'hung up']]);
  assert.equal(field(result, 'code'), 4);
});

void test('exec ends its command when the engine breaks off or gives an answer that makes no sense', async (t) => {
  const f = await fixture(t);
  const { state } = f.fake;
  state.cut = true;
  assert.equal(await f.refused([], ['/bin/sh', '-c', 'echo up; exec sleep 30']), 'ENGINE_RESPONSE');
  assert.ok([...f.fake.execs.values()].every(({ code }) => code !== undefined), 'the command has ended');
  state.cut = false;
  for (const report of [{ ID: 'f'.repeat(64) }, { ContainerID: 'f'.repeat(64) }, { Running: 'no' }, { ExitCode: null }, { ExitCode: 1.5 }]) {
    state.report = report;
    const code = await f.refused([], ['true']);
    assert.ok(['ENGINE_RESPONSE', 'EXEC_ABANDONED'].includes(code), code);
  }
  state.report = {};

  // The container stops first, so nothing is left to end.
  const { child, seen, done } = f.start([], ['/bin/sh', '-c', 'echo up; exec sleep 30']);
  while (!seen.out.includes('up') && child.exitCode === null) await once(child.stdout, 'data');
  state.running = false;
  child.kill('SIGTERM');
  assert.equal((await done).code, 143);

  Object.assign(f.reply, { target: null });
  assert.equal(await f.refused([], ['true']), 'CONTROL_UNAVAILABLE');
  f.reply.before = () => Promise.reject(new RunError('EXEC_UNAVAILABLE', 'The service is not running.'));
  assert.equal(await f.refused([], ['true']), 'EXEC_UNAVAILABLE');
  f.reply.before = () => Promise.reject(new Error('unexpected'));
  assert.equal(await f.refused([], ['true']), 'CONTROL_UNAVAILABLE');
});
