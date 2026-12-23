import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { constants as files } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { constants } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DiscoveryError } from '../errors.ts';
import { enforceCommandPolicy } from '../spi/contracts.ts';
import { openRunStore } from '../store/index.ts';
import { callControl, controlUnavailable } from './control.ts';
import { checkEngine, expectedFor } from './controller.ts';
import type { AttachRequest, Attached, DockerApi, Expected } from './docker-contracts.ts';
import { RunError } from './errors.ts';
import type { RunRecord, RunStore } from './journal.ts';
import { outputKey } from './output.ts';
import { reopenProvider, runtimeProviders } from './providers.ts';
import type { ExecTarget } from './stages/exec.ts';
import { runVersion, scopedTree, selectRun } from './store.ts';

export interface ExecOptions {
  store: string; tree?: string; id: string; workload: string;
  /** The command and its arguments. Without one, the first available shell is opened. */
  command?: readonly string[]; interactive: boolean; tty: boolean; cwd?: string | undefined;
}
export interface ExecResult { readonly version: 1; readonly exitCode: number }
type Engine = Pick<DockerApi, 'identify' | 'inspect' | 'exec' | 'attach' | 'close'>;
interface Session { store: RunStore; record: RunRecord; options: ExecOptions }

// Approval compiles the plan again, which can start an evaluator.
const approvalTimeout = 65_000;
const killAfter = 2_000;
const watchEvery = 1_000;
const missedReads = 10;
const messages = {
  EXEC_WORKLOAD: 'The run has no active service with that ID.',
  EXEC_APPROVAL: 'The run plan or grant changed. Start an approved run to open a command in it.',
  EXEC_UNAVAILABLE: 'The service is not running.',
} as const;

const exitStatus = (code: number | null, signal: NodeJS.Signals | null) => code ?? 128 + (signal ? constants.signals[signal] : 0);
const isStrings = (value: unknown): value is Record<string, string> => !!value && typeof value === 'object' &&
  !Array.isArray(value) && Object.values(value).every((item) => typeof item === 'string');

function readTarget(value: unknown): ExecTarget {
  const target: Record<string, unknown> = value && typeof value === 'object' ? { ...value } : {};
  const { workload, confinement, container, cwd, environment, withheld } = target;
  if (typeof workload === 'string') {
    if (confinement === 'container' && typeof container === 'string') return { workload, confinement, container };
    if (confinement === 'none' && typeof cwd === 'string' && isStrings(environment) &&
        Array.isArray(withheld) && withheld.every((name): name is string => typeof name === 'string')) {
      return { workload, confinement, cwd, environment, withheld };
    }
  }
  throw controlUnavailable();
}

/** Runs one command in a service of a live run, on this process's own terminal or pipes. */
export async function execInRun(options: ExecOptions): Promise<ExecResult> {
  const { stdin, stdout } = process;
  if (options.tty && (!stdout.isTTY || (options.interactive && !stdin.isTTY))) {
    throw new DiscoveryError('EXEC_TERMINAL', 'Use --tty only from a terminal.');
  }
  const tree = await scopedTree(options.tree);
  const store = await openRunStore(options.store, { roots: [tree] });
  const selected = await selectRun(store, tree, options.id);
  const { statusCode, result } = await callControl(store, selected, `exec/${outputKey(options.workload)}`, approvalTimeout);
  const { code } = result;
  if (code === 'EXEC_WORKLOAD' || code === 'EXEC_APPROVAL') throw new DiscoveryError(code, messages[code]);
  if (code === 'EXEC_UNAVAILABLE') throw new RunError(code, messages[code]);
  if (statusCode !== 200) throw controlUnavailable();
  const target = readTarget(result['target']);
  // Read again: the run may have ended or been replaced while the approval was checked.
  const record = await store.read(selected.id);
  if (over(record, selected)) throw new RunError('EXEC_UNAVAILABLE', 'The run is stopping.');
  const session = { store, record, options };
  return { version: runVersion, exitCode: target.confinement === 'container' ? await inContainer(session, target.container) : await onHost(session, target) };
}

const over = (now: RunRecord, then: RunRecord) => now.generation !== then.generation || ['stopping', 'stopped', 'failed'].includes(now.status);

function openEngine(record: RunRecord): Engine {
  const binding = record.providers?.runtime;
  const engine = binding && runtimeProviders.has(binding.type) ? reopenProvider(binding) : undefined;
  if (engine && 'attach' in engine && typeof engine.attach === 'function') return engine as Engine;
  if (engine && 'close' in engine) engine.close?.();
  throw new RunError('EXEC_UNSUPPORTED', 'The engine of this run cannot open commands. Docker, Podman, Apple\'s container and native services can.');
}

async function withEngine<T>(record: RunRecord, effect: (engine: Engine) => Promise<T>): Promise<T> {
  const engine = openEngine(record);
  try {
    const changed = await checkEngine(record, engine);
    if (changed) throw new RunError(changed.code, changed.message);
    return await effect(engine);
  } finally {
    engine.close();
  }
}

// An engine keeps a command running after its client has gone, and has no request that ends one. The
// command and everything it started carry a mark in their environment, so another command can find them.
const endScript = `
marked() {
  for p in /proc/[0-9]*; do
    case "
$( (tr '\\000' '\\n' < "$p/environ") 2>/dev/null)
" in *"
SBX_EXEC_ID=$1
"*) echo "\${p#/proc/}" ;; esac
  done
}
command -v tr >/dev/null || exit 1
[ -r /proc/self/environ ] || exit 1
kill -HUP $(marked "$1") 2>/dev/null
i=0
while [ $i -lt 10 ]; do
  [ -z "$(marked "$1")" ] && exit 0
  sleep 0.2 2>/dev/null || sleep 1
  i=$((i + 1))
done
kill -KILL $(marked "$1") 2>/dev/null
sleep 1
[ -z "$(marked "$1")" ]`;

/** Ends every process of a container that carries `mark`. Resolves to whether none is left. */
export async function endMarked(engine: Pick<Engine, 'exec'>, id: string, expected: Expected, mark: string): Promise<boolean> {
  return (await engine.exec(id, expected, ['/bin/sh', '-c', endScript, 'sh', mark], { timeoutMs: 15_000 })).code === 0;
}

async function endInContainer(record: RunRecord, id: string, expected: Expected, mark: string, attached: Attached | undefined): Promise<void> {
  const ended = await withEngine(record, async (engine) => {
    if (!(await engine.inspect('container', id))?.running) return true;
    if (!await endMarked(engine, id, expected, mark)) return false;
    // A command can drop its mark, so the engine has the last word. It can take a moment to notice the end.
    for (let attempt = 0; await attached?.running(); attempt++) {
      if (attempt === 10) return false;
      await delay(100);
    }
    return true;
  }).catch(() => false);
  if (!ended) throw new RunError('EXEC_ABANDONED', 'The command may still be running in the container. It ends with the run.');
}

// Prefers bash, then ash, then whatever /bin/sh is.
async function containerShell(engine: Engine, id: string, expected: Expected): Promise<string> {
  const { code, stdout } = await engine.exec(id, expected, ['/bin/sh', '-c', 'command -v bash || command -v ash || echo /bin/sh']);
  const [shell = ''] = stdout.split('\n');
  if (code !== 0 || !isAbsolute(shell)) throw noShell();
  return shell;
}
// The engine answered, and the command did not start.
const refusals: readonly string[] = ['OWNERSHIP_MISMATCH', 'ENGINE_OPERATION'];
const noShell = () => new RunError('EXEC_SHELL', 'The service has no shell. Name a command after -- instead.');

const terminalSize = (): AttachRequest['size'] => (process.stdout.isTTY
  ? { rows: process.stdout.rows, columns: process.stdout.columns } : undefined);

// One size at a time, and always the latest. Two requests at once could arrive in either order, and an engine can
// refuse a size until the command runs.
function sizeSender(session: Attached): () => Promise<void> {
  let busy = false;
  return async () => {
    if (busy) return;
    busy = true;
    let sent = '';
    for (let tries = 10; tries > 0;) {
      const size = terminalSize();
      const next = size ? `${size.rows}x${size.columns}` : sent;
      if (!size || next === sent) break;
      try {
        await session.resize(size);
        sent = next;
      } catch {
        tries--;
        await delay(100, undefined, { ref: false });
      }
    }
    busy = false;
  };
}

async function inContainer({ record, options }: Session, id: string): Promise<number> {
  const { stdin, stdout, stderr } = process;
  const { tty, interactive, cwd } = options;
  if (cwd !== undefined && !isAbsolute(cwd)) throw new DiscoveryError('EXEC_CWD', 'Use an absolute path for --cwd in a container.');
  const resource = record.resources.find((item) => item.kind === 'container' && item.state === 'recorded' && item.id === id);
  if (!resource) throw new RunError('OWNERSHIP_MISMATCH', 'The run journal does not name this container.');
  const expected = expectedFor(record, resource);
  const mark = randomUUID();
  const gone = new AbortController();
  let status = 128 + constants.signals.SIGHUP;
  const leave = (signal: 'SIGHUP' | 'SIGINT' | 'SIGTERM') => () => {
    if (!gone.signal.aborted) status = 128 + constants.signals[signal];
    gone.abort();
  };
  const handlers = (['SIGHUP', 'SIGINT', 'SIGTERM'] as const).map((signal) => [signal, leave(signal)] as const);
  const closed = leave('SIGHUP');
  const raw = tty && interactive;
  const restore = () => {
    try {
      if (raw) stdin.setRawMode(false);
    } catch {
      // The terminal itself is gone.
    }
  };
  for (const [signal, handler] of handlers) process.on(signal, handler);
  for (const stream of [stdout, stderr]) stream.on('error', closed);
  if (interactive) stdin.on('error', closed);
  process.once('exit', restore);
  let resize: (() => void) | undefined;
  let started = false;
  let attached: Attached | undefined;
  try {
    return await withEngine(record, async (engine) => {
      const argv = options.command ? [...options.command] : [await containerShell(engine, id, expected)];
      if (raw) stdin.setRawMode(true);
      const { TERM = 'xterm-256color', COLORTERM } = process.env;
      // From here an engine that stops answering may have started the command.
      started = true;
      const session = await engine.attach(id, expected, {
        argv, tty, signal: gone.signal, stdin: interactive ? stdin : undefined, cwd, size: tty ? terminalSize() : undefined,
        env: [`SBX_EXEC_ID=${mark}`, ...tty ? [`TERM=${TERM}`] : [], ...tty && COLORTERM ? [`COLORTERM=${COLORTERM}`] : []],
      }, (name, chunk) => {
        const stream = process[name];
        return stream.write(chunk) ? undefined : once(stream, 'drain', { signal: gone.signal }).then(() => {});
      }).catch((error: unknown) => {
        if (error instanceof RunError && refusals.some((code) => code === error.code)) started = false;
        throw error;
      });
      attached = session;
      if (tty) {
        const send = sizeSender(session);
        resize = () => { void send(); };
        stdout.on('resize', resize);
        // The window may have changed while the command started, and some engines ignore the first size.
        resize();
      }
      return session.exit;
    });
  } catch (error) {
    restore();
    if (started) await endInContainer(record, id, expected, mark, attached);
    if (gone.signal.aborted) return status;
    throw error;
  } finally {
    restore();
    process.off('exit', restore);
    for (const [signal, handler] of handlers) process.off(signal, handler);
    if (resize) stdout.off('resize', resize);
    if (interactive) {
      stdin.pause();
      stdin.unref();
    }
  }
}

const runnable = async (path: string) => {
  try {
    await access(path, files.X_OK);
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
};

async function hostCommand(name: string, path: string | undefined, cwd: string): Promise<string> {
  const candidates = name.includes('/') ? [resolve(cwd, name)]
    : (path ?? '').split(delimiter).filter(isAbsolute).map((directory) => join(directory, name));
  for (const candidate of candidates) if (await runnable(candidate)) return candidate;
  throw new RunError('EXEC_START', 'The command was not found or cannot be run.');
}

async function hostShell(): Promise<string> {
  for (const path of [process.env['SHELL'], '/bin/zsh', '/bin/bash', '/bin/sh']) {
    if (path && isAbsolute(path) && await runnable(path)) return path;
  }
  throw noShell();
}

async function onHost({ store, record, options }: Session, target: ExecTarget & { confinement: 'none' }): Promise<number> {
  const { tty, interactive } = options;
  const cwd = resolve(target.cwd, options.cwd ?? '.');
  if (!(await stat(cwd).catch(() => undefined))?.isDirectory()) throw new DiscoveryError('EXEC_CWD', 'The --cwd directory does not exist.');
  // What a terminal needs comes from the caller. The service's own values win.
  const own = Object.fromEntries(['PATH', 'TERM', 'COLORTERM', 'LANG', 'LC_ALL', 'LC_CTYPE']
    .flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]])));
  const env: NodeJS.ProcessEnv = { ...own, ...target.environment };
  const [name, ...args] = options.command ?? [await hostShell()];
  const executable = await hostCommand(name ?? '', env['PATH'], cwd);
  await enforceCommandPolicy({ executable, args, cwd, root: record.tree, step: target.workload });
  if (target.withheld.length) {
    process.stderr.write(`Not set here, because they hold secrets: ${target.withheld.join(', ')}\n`);
  }

  // With a terminal, the command shares this process's session, so the terminal sends it Ctrl-C and window
  // changes itself. Without one it leads a group of its own, so everything it starts can be ended with it.
  const child = spawn(executable, args, {
    cwd, env, detached: !tty, stdio: [interactive ? 'inherit' : 'ignore', 'inherit', 'inherit'],
  });
  const exited = Promise.withResolvers<number>();
  child.once('error', () => exited.reject(new RunError('EXEC_START', 'The command was not found or cannot be run.')));
  child.once('exit', (code, signal) => exited.resolve(exitStatus(code, signal)));
  const send = (signal: NodeJS.Signals) => {
    // A group keeps its number for as long as it has a member. A single process does not.
    if (child.pid === undefined || (tty && (child.exitCode !== null || child.signalCode !== null))) return;
    try {
      process.kill(tty ? child.pid : -child.pid, signal);
    } catch {
      // It has just ended.
    }
  };
  let killer: NodeJS.Timeout | undefined;
  const end = (signal: NodeJS.Signals) => {
    send(signal);
    killer ??= setTimeout(() => send('SIGKILL'), killAfter);
  };
  const typed = (signal: NodeJS.Signals) => { if (!tty) send(signal); };
  // A shell on a terminal ignores SIGTERM. A hang-up ends it, and it passes that on to its jobs.
  const handlers = [['SIGINT', typed], ['SIGQUIT', typed], ['SIGTERM', tty ? () => end('SIGHUP') : end], ['SIGHUP', end]] as const;
  for (const [signal, handler] of handlers) process.on(signal, handler);
  const done = new AbortController();
  // The run's journal does not name this process, so `down` cannot end it. This client does.
  void (async () => {
    for (let missed = 0; !done.signal.aborted;) {
      await delay(watchEvery, undefined, { signal: done.signal });
      const now = await store.read(record.id).catch(() => undefined);
      missed = now ? 0 : missed + 1;
      // One failed read says nothing about the run.
      if (now ? over(now, record) : missed >= missedReads) end('SIGHUP');
    }
  })().catch(() => {});
  try {
    return await exited.promise;
  } finally {
    done.abort();
    clearTimeout(killer);
    // The command has ended, and what it started was told to. Anything left in its group is forced.
    if (killer && !tty) send('SIGKILL');
    for (const [signal, handler] of handlers) process.off(signal, handler);
  }
}
