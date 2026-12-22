import type { CommandInput, Commands } from '../src/commands/dispatch.ts';
import { field, json, present, textField, objectField } from './json.mts';
interface Greeting { greeting: string; times: number }
interface Early { early: boolean }
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  builtinCommands, commands, createCommandRegistry, dispatch, failures, flag, text, usageText,
} from '../src/commands/index.ts';
import { DiscoveryError } from '../src/errors.ts';
import { RunError } from '../src/run/errors.ts';

const project = fileURLToPath(new URL('../', import.meta.url));
const bin = join(project, 'bin', 'sbx.ts');
const names = ['inventory', 'doctor', 'validate', 'plan', 'init', 'trust', 'approver', 'up', 'ls', 'status', 'watch', 'extend', 'check', 'logins', 'logs', 'down', 'gc', 'exec', 'image', 'volume',
  'recipes', 'providers', 'config', 'detect', 'plugin', 'machine', 'spi', 'capabilities'];

const help = `Usage:
  sbx inventory [--tree <directory>] [--compose <file>]
  sbx doctor [--tree <directory>] [--compose <file>] [--config <file>] [--profile <name>]
      [--input <name=value>]... [--docker-socket <path>]
  sbx validate [--tree <directory>] [--compose <file>] [--config <file>] [--profile <name>]
      [--input <name=value>]...
  sbx plan [--explain] [--tree <directory>] [--compose <file>] [--config <file>] [--profile <name>]
      [--input <name=value>]...
  sbx init [--write] [--tree <directory>] [--compose <file>] [--config <file>] [--profile <name>]
  sbx init --detect [--write] [--tree <directory>] [--app <directory>] [--env-templates] [--profile <name>]
      [--docker-socket <path>] [--suggest [--suggest-file <pattern>]...]
  sbx trust review [--grant-store <directory>] [--tree <directory>] [--compose <file>]
      [--config <file>] [--profile <name>] [--input <name=value>]... [--linked-root <directory>]... [--exec-dir <directory>]...
  sbx trust enroll [--grant-store <directory>] [--tree <directory>] [--compose <file>]
      [--config <file>] [--profile <name>] [--input <name=value>]... [--linked-root <directory>]... [--exec-dir <directory>]...
      [--approval <file|->]
  sbx trust check [--grant-store <directory>] [--tree <directory>] [--compose <file>]
      [--config <file>] [--profile <name>] [--input <name=value>]...
  sbx trust revoke [--grant-store <directory>] [--tree <directory>]
  sbx approver add <name> --key <public-key-file> [--grant-store <directory>]
  sbx approver ls [--grant-store <directory>]
  sbx approver remove <fingerprint> [--grant-store <directory>]
  sbx up [--grant-store <directory>] [--run-store <directory>] [--tree <directory>] [--compose <file>]
      [--config <file>] [--profile <name>] [--input <name=value>]... [--docker-socket <path>] [--seed <number>]
      [--ttl <seconds>] [--detach]
  sbx ls [--run-store <directory>] [--tree <directory> | --all]
  sbx status [<run-id>] [--run-store <directory>] [--tree <directory>] [--watch]
  sbx watch [--run-store <directory>] [--tree <directory> | --all] [--since <cursor>] [--heartbeat <seconds>] [--usage <seconds>]
  sbx extend <run-id> --ttl <seconds> [--run-store <directory>] [--tree <directory>]
  sbx check [<run-id>] [--run-store <directory>] [--tree <directory>]
  sbx logins [<run-id>] [--run-store <directory>] [--tree <directory>]
  sbx logs <run-id> [--run-store <directory>] [--tree <directory>]
  sbx logs <run-id> --follow [--workload <id>] [--since <cursor>] [--run-store <directory>] [--tree <directory>]
  sbx down [<run-id>] [--run-store <directory>] [--tree <directory>] [--docker-socket <path>]
  sbx gc [--run-store <directory>] [--tree <directory>] [--docker-socket <path>] [--apply]
  sbx exec <run-id> --workload <id> [--interactive] [--tty] [--shell] [--cwd <path>] [--run-store <directory>] [--tree <directory>] [-- <command>...]
  sbx image pull <repository>@sha256:<digest> [--grant-store <directory>] [--tree <directory>] [--compose <file>]
      [--config <file>] [--profile <name>] [--input <name=value>]... [--docker-socket <path>]
  sbx volume ls [--run-store <directory>] [--tree <directory>] [--profile <name>]
  sbx volume inspect <source> [--run-store <directory>] [--tree <directory>] [--profile <name>] [--docker-socket <path>]
  sbx volume rm <source> --confirm <id> [--run-store <directory>] [--tree <directory>] [--profile <name>] [--docker-socket <path>]
  sbx recipes [--tree <directory>]
  sbx providers ls [--tree <directory>] [--profile <name>] [--docker-socket <path>]
  sbx providers test [<instance>] [--tree <directory>] [--profile <name>] [--docker-socket <path>]
  sbx config explain [<setting>] [--tree <directory>] [--profile <name>] [--docker-socket <path>]
  sbx config render [--tree <directory>] [--config <file>]
  sbx detect [--tree <directory>] [--app <directory>] [--env-templates] [--suggest [--suggest-file <pattern>]...]
  sbx plugin add <directory> [--plugin-store <directory>]
  sbx plugin ls [--plugin-store <directory>]
  sbx plugin remove <name> [--plugin-store <directory>]
  sbx plugin test <name> [--plugin-store <directory>]
  sbx machine create <name> --image <repository>@sha256:<digest> [--files <directory>] [--machine-store <directory>]
  sbx machine ls [--machine-store <directory>]
  sbx machine remove <name> [--machine-store <directory>] [--run-store <directory>]
  sbx spi status [--tree <directory>]
  sbx spi context-provider [--run-store <directory>]
  sbx capabilities [--json]

Grant store defaults to ~/.sbx-grants. Run store defaults to ~/.sbx-runs.
Machine store defaults to ~/.sbx-machines.
Plug-in store defaults to ~/.config/sbx/plugins. Commands that compile a plan or resolve providers also take --plugin-store.
Use sbx ls to find the run ID when several runs match a tree.
Pass --acp [--harness <name> | --harness-or-first-available <list>] --prompt <text> to enhance a command result with AI.
Command results use versioned JSON. Errors and progress go to stderr.`;

// Runs a command line in-process and collects what the dispatcher would print.
async function run<P, R extends object | undefined>(registry: Commands<P, R>, ...argv: string[]) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const exitCode = await dispatch(registry, argv, {
    launcher: bin, out: (line) => stdout.push(line), err: (line) => stderr.push(line),
  });
  return { exitCode, stdout, error: stderr.length ? field(json(present(stderr[0])), 'error') : undefined };
}

void test('the registry lists the built-in commands, each with its own flags, usage and execution', () => {
  assert.deepEqual(commands.list().map(({ type }) => type), names);
  assert.deepEqual(commands.types(), [...names].sort());
  assert.equal(builtinCommands.length, 28);
  const fallbacks = Object.values(failures);
  for (const command of commands.list()) {
    assert.equal(commands.get(command.type), command);
    assert.ok(Object.isFrozen(command), command.type);
    assert.ok(command.usage.length && command.usage.every((line) => line.startsWith(command.type + ' ')), command.type);
    for (const [name, kind] of Object.entries(command.options)) assert.match(kind.type, /^(?:string|boolean)$/, name);
    assert.equal(typeof command.execute, 'function', command.type);
    for (const member of ['validate', 'exitCode'] as const) assert.match(typeof command[member], /^(?:function|undefined)$/, member);
    assert.ok(fallbacks.some(item => item === command.failure), command.type);
  }
  const fallback = (type: string) => commands.get(type).failure?.code;
  for (const type of ['inventory', 'detect']) assert.equal(fallback(type), 'DISCOVERY_FAILED');
  assert.equal(fallback('trust'), 'TRUST_FAILED');
  assert.equal(fallback('plugin'), 'PLUGIN_FAILED');
  assert.deepEqual(commands.get('plugin').actions, ['add', 'ls', 'remove', 'test']);
  for (const type of ['up', 'ls', 'status', 'watch', 'logs', 'logins', 'check', 'down', 'gc']) assert.equal(fallback(type), 'RUN_FAILED');
  for (const type of ['doctor', 'validate', 'plan', 'init', 'recipes', 'providers', 'config', 'spi', 'capabilities']) {
    assert.equal(fallback(type), 'PLAN_FAILED');
  }
  assert.deepEqual(commands.get('spi').actions, ['status', 'context-provider']);
  assert.deepEqual(Object.keys(commands.get('recipes').options), ['tree', 'plugin-store']);
  assert.deepEqual(commands.get('trust').actions, ['review', 'enroll', 'check', 'revoke']);
});

void test('a command needs a name, usage lines, an options table and an execute function', () => {
  const registry = createCommandRegistry();
  const command = { type: 'echo', usage: ['echo'], options: {}, execute() {} };
  for (const lacking of ['type', 'usage', 'options', 'execute']) {
    assert.throws(() => registry.register({ ...command, [lacking]: undefined }), { code: 'PROVIDER_INVALID' }, lacking);
  }
  registry.register(command);
  assert.throws(() => registry.register(command), { code: 'PROVIDER_CONFLICT' });
});

void test('help is assembled from the commands and printed without a command or with --help', async () => {
  assert.equal(usageText(commands), help);
  for (const argv of [[], ['--help'], ['-h'], ['plan', '--help'], ['bogus', '--apply', '-h']]) {
    assert.deepEqual(await run(commands, ...argv), { exitCode: 0, stdout: [help], error: undefined });
  }
  const { stdout: [line] } = await run(commands, '--json', '--help');
  assert.deepEqual(json(present(line)), { version: 1, usage: help });
  const versionText = await run(commands, '--version');
  assert.equal(versionText.exitCode, 0);
  assert.match(present(versionText.stdout[0]), /^sbx \d+\.\d+\.\d+/);
  assert.deepEqual(await run(commands, '-v'), versionText);
  const versionJson = await run(commands, '--version', '--json');
  assert.equal(versionJson.exitCode, 0);
  assert.equal(field(json(present(versionJson.stdout[0])), 'version'), 1);
  assert.match(textField(json(present(versionJson.stdout[0])), 'packageVersion'), /^\d+\.\d+\.\d+/);
  const invalidVersion = await run(commands, 'plan', '--version');
  assert.equal(invalidVersion.exitCode, 2);
  const invalid = await run(commands, '--json');
  assert.equal(invalid.exitCode, 2);
  assert.deepEqual(invalid.error, { code: 'INVALID_ARGUMENT', message: help });
});

void test('each command rejects flags, positionals and values outside its own rules before it runs', async () => {
  const rejected = [
    ['bogus'], ['plan', '--bogus'], ['plan', 'extra'], ['plan', '--tree', ''], ['plan', '--write'], ['plan', '--run-store', 'runs'],
    ['init', '--explain'], ['inventory', '--config', 'sandbox.yaml'], ['inventory', '--profile', 'dev'],
    ['validate', '--docker-socket', 'docker.sock'], ['validate', '--grant-store', 'grants'], ['validate', '--seed', '5'],
    ['recipes', '--compose', 'compose.yaml'], ['recipes', '--config', 'sandbox.yaml'],
    ['trust'], ['trust', 'grant'], ['trust', 'review', 'extra'], ['trust', 'review', '--approval', '-'], ['trust', 'check', '--approval', '-'], ['approver'], ['approver', 'add', 'x'], ['approver', 'add', '--key', 'k'], ['approver', 'ls', 'x'], ['approver', 'remove'], ['approver', 'remove', 'x', '--key', 'k'], ['approver', 'ls', '--acp', '--prompt', 'filter'], ['machine'], ['machine', 'create', 'x'], ['machine', 'create', '--image', 'i'], ['machine', 'ls', 'x'], ['machine', 'ls', '--files', 'f'], ['machine', 'remove'],
    ['machine', 'remove', 'x', '--image', 'i'], ['machine', 'ls', '--run-store', 'r'], ['machine', 'ls', '--acp', '--prompt', 'filter'], ['trust', 'check', '--linked-root', 'roots'],
    ['trust', 'revoke', '--exec-dir', 'bin'], ['trust', 'revoke', '--profile', 'dev'], ['trust', 'review', '--run-store', 'runs'],
    ['up', 'a'.repeat(8)], ['up', '--seed', 'five'], ['up', '--seed', '1.5'], ['up', '--seed', '9007199254740992'], ['up', '--apply'],
    ['ls', '--all', '--tree', 'tree'], ['ls', '--compose', 'compose.yaml'], ['ls', '--docker-socket', 'docker.sock'],
    ['ls', '--grant-store', 'grants'], ['check', '--all'], ['watch', '--all', '--tree', 'tree'], ['watch', '--heartbeat', '0'], ['watch', '--usage', '0'], ['ls', '--usage', '1'], ['up', '--ttl', '0'], ['up', '--ttl', '1.5'], ['up', '--ttl', '1000000000'],
    ['extend', '--ttl', '5'], ['extend', 'a'.repeat(8)], ['extend', 'a'.repeat(8), '--ttl', '-5'], ['ls', '--detach'], ['exec', 'a'.repeat(8), '--', 'ls'], ['exec', 'a'.repeat(8), '--workload', 'x'],
    ['exec', 'a'.repeat(8), '--workload', 'x', '--shell', '--', 'ls'], ['exec', '--workload', 'x', '--shell'],
    ['exec', 'a'.repeat(8), '--workload', 'x', '--acp', '--prompt', 'filter', '--', 'ls'], ['logs', 'a'.repeat(8), '--since', 'x'], ['logs', 'a'.repeat(8), '--workload', 'x'],
    ['logs', 'a'.repeat(8), '--follow', '--acp', '--prompt', 'filter'], ['watch', 'a'.repeat(8)], ['capabilities', 'x'], ['image'], ['image', 'pull'], ['image', 'rm', 'x'], ['image', 'pull', 'x', 'y'], ['image', 'pull', 'x', '--run-store', 'runs'], ['image', 'pull', 'x', '--acp', '--prompt', 'filter'], ['check', 'a', 'b'], ['logs'], ['logs', '--profile', 'dev', 'a'.repeat(8)],
    ['logins', '--docker-socket', 'docker.sock'], ['down', '--apply'], ['down', '--config', 'sandbox.yaml'], ['gc', 'a'.repeat(8)],
    ['gc', '--all'], ['doctor', '--run-store', 'runs'], ['doctor', '--linked-root', 'roots'],
    ['status', 'a', 'b'], ['status', '--all'], ['status', '--apply'], ['status', '--docker-socket', 'docker.sock'],
    ['status', '--watch=yes'], ['status', '--grant-store', 'grants'], ['check', '--watch'], ['down', '--watch'],
    ['spi'], ['spi', 'bogus'], ['spi', 'status', '--run-store', 'runs'], ['spi', 'context-provider', '--tree', '.'],
    ['plan', '--acp'], ['plan', '--prompt', 'only'], ['plan', '--harness', 'claude'],
    ['plan', '--acp', '--prompt', 'filter', '--harness', 'claude', '--harness-or-first-available', 'claude,codex'],
    ['plan', '--acp', '--prompt', 'filter', '--harness-or-first-available', 'claude,,codex'],
    ['up', '--acp', '--prompt', 'filter'], ['trust', 'review', '--acp', '--prompt', 'filter'],
    ['logins', '--acp', '--prompt', 'filter'], ['status', '--watch', '--acp', '--prompt', 'filter'],
    ['spi', 'context-provider', '--acp', '--prompt', 'filter'],
    ['detect', '--harness', 'claude'], ['init', '--harness', 'claude'],
  ];
  for (const argv of rejected) {
    assert.deepEqual(await run(commands, ...argv), {
      exitCode: 2, stdout: [], error: { code: 'INVALID_ARGUMENT', message: help },
    }, argv.join(' '));
  }
});

void test('the executable accepts each command with the flags its rules allow', async (t) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'sbx-test-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const home = join(directory, 'home'), tree = join(directory, 'tree');
  const runs = join(directory, 'runs'), grants = join(directory, 'grants');
  await cp(join(project, 'test', 'fixtures', 'kiln'), tree, { recursive: true });
  for (const path of [home, runs, grants]) await mkdir(path, { mode: 0o700 });
  const invoke = (...args: string[]) => {
    const result = spawnSync(process.execPath, [bin, ...args], {
      cwd: tree, encoding: 'utf8', env: { PATH: process.env['PATH'], HOME: home }, timeout: 20_000,
    });
    assert.ifError(result.error);
    return result;
  };
  const accepted = (args: string[], status: number, code?: string) => {
    const result = invoke(...args);
    assert.equal(result.status, status, args.join(' ') + '\n' + result.stderr);
    const data = json(code ? result.stderr : result.stdout);
    assert.equal(field(data, 'version'), 1);
    assert.equal(Object.hasOwn(objectField(data), 'error') ? field(data, 'error', 'code') : undefined, code, args.join(' '));
    return data;
  };
  assert.equal(field(accepted(['inventory', '--compose', 'compose.yaml', '--json'], 0), 'tree', 'root'), tree);
  assert.equal(field(accepted(['--tree', tree, 'plan', '--explain', '--compose', join(tree, 'compose.yaml')], 0), 'inventory', 'tree', 'root'), tree);
  accepted(['validate', '--json'], 0);
  accepted(['init', '--tree', tree], 0);
  accepted(['recipes', '--tree', tree, '--json'], 0);
  accepted(['spi', 'status', '--tree', tree, '--json'], 0);
  assert.deepEqual(field(accepted(['ls', '--all', '--run-store', runs], 0), 'runs'), []);
  assert.deepEqual(field(accepted(['ls'], 0), 'runs'), []);
  assert.deepEqual(field(accepted(['gc', '--apply', '--docker-socket', join(directory, 'none.sock')], 0), 'candidates'), []);
  accepted(['check'], 2, 'RUN_NOT_FOUND');
  accepted(['status'], 2, 'RUN_NOT_FOUND');
  accepted(['status', 'a'.repeat(8), '--watch', '--tree', tree], 2, 'RUN_NOT_FOUND');
  accepted(['status', '--watch', '--run-store', runs], 2, 'RUN_NOT_FOUND');
  accepted(['logins', 'a'.repeat(8), '--tree', tree], 2, 'RUN_NOT_FOUND');
  accepted(['logs', 'a'.repeat(8)], 2, 'RUN_NOT_FOUND');
  accepted(['down', '--docker-socket', join(directory, 'none.sock')], 2, 'RUN_NOT_FOUND');
  accepted(['trust', 'check', '--grant-store', grants, '--compose', 'compose.yaml'], 2, 'TRUST_NOT_ENROLLED');
  accepted(['trust', 'revoke', '--grant-store', grants], 2, 'TRUST_OPERATOR_REQUIRED');
  accepted(['up', '--grant-store', grants, '--run-store', runs, '--seed=-7', '--compose', 'compose.yaml'], 2, 'TRUST_NOT_ENROLLED');
  accepted(['plan', '--profile', 'absent'], 2, 'INVALID_PROFILE');
  const unknown = invoke('plan', '--frobnicate');
  assert.deepEqual([unknown.status, unknown.stdout], [2, '']);
  assert.deepEqual(json(unknown.stderr), { version: 1, error: { code: 'INVALID_ARGUMENT', message: help } });
  assert.equal(invoke().stdout, help + '\n');
});

void test('a command registered in a fresh registry is dispatched without changing the dispatcher', async () => {
  const registry = createCommandRegistry<CommandInput<Early>, Greeting | undefined>();
  const seen: (string | undefined)[] = [];
  registry.register({
    type: 'greet',
    usage: ['greet <name> [--loud] [--times <number>]'],
    options: { loud: flag, times: text },
    positionals: { min: 1 },
    validate: ({ times }) => times === undefined || typeof times === 'string' && /^\d+$/.test(times),
    execute({ values, positionals: [name], launcher, print }) {
      seen.push(launcher);
      if (name === 'nobody') throw new DiscoveryError('NOBODY', 'There is nobody to greet.');
      if (name === 'crash') throw new Error('private detail');
      if (name === 'stall') throw new RunError('STALLED', 'The greeting stalled.', { step: 'wave' });
      if (name === 'early') { print({ early: true }); return undefined; }
      return { greeting: (values['loud'] ? 'HELLO ' : 'hello ') + name, times: Number(values['times'] ?? 1) };
    },
    exitCode: (result) => ((result?.times ?? 0) > 2 ? 1 : 0),
    failure: { code: 'GREET_FAILED', message: 'Could not greet.' },
  });
  registry.register({ type: 'shrug', usage: ['shrug'], options: {}, execute() { throw new Error('private detail'); } });
  assert.match(usageText(registry), /^Usage:\n  sbx greet <name> \[--loud\] \[--times <number>\]\n  sbx shrug\n\nGrant store/);
  const usage = usageText(registry);
  const invalid = { exitCode: 2, stdout: [], error: { code: 'INVALID_ARGUMENT', message: usage } };

  assert.deepEqual(await run(registry, 'greet', 'ada', '--loud', '--json'), {
    exitCode: 0, stdout: [JSON.stringify({ greeting: 'HELLO ada', times: 1 }, null, 2)], error: undefined,
  });
  assert.deepEqual(seen, [bin]);
  assert.equal((await run(registry, '--times', '3', 'greet', 'ada')).exitCode, 1);
  assert.deepEqual(await run(registry, 'greet', 'early'), { exitCode: 0, stdout: ['{\n  "early": true\n}'], error: undefined });
  for (const argv of [['greet'], ['greet', 'ada', 'bob'], ['greet', 'ada', '--times', 'x'], ['greet', 'ada', '--times', ''],
    ['greet', 'ada', '--tree', '.'], ['shrug', '--loud'], ['plan']]) {
    assert.deepEqual(await run(registry, ...argv), invalid, argv.join(' '));
  }
  assert.deepEqual(await run(registry, 'greet', 'nobody'), {
    exitCode: 2, stdout: [], error: { code: 'NOBODY', message: 'There is nobody to greet.' },
  });
  assert.deepEqual(await run(registry, 'greet', 'stall'), {
    exitCode: 1, stdout: [], error: { code: 'STALLED', message: 'The greeting stalled.', step: 'wave' },
  });
  assert.deepEqual(await run(registry, 'greet', 'crash'), {
    exitCode: 1, stdout: [], error: { code: 'GREET_FAILED', message: 'Could not greet.' },
  });
  assert.deepEqual((await run(registry, 'shrug')).error, { code: 'PLAN_FAILED', message: 'Could not complete plan compilation.' });
});
