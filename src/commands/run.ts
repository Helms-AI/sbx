import type { Result } from '../run/cli.ts';
import type { Action, CommandInput } from './dispatch.ts';
import { defaultRunStore } from '../stores.ts';
import { failures, flag, list, text } from './options.ts';
import { reporting } from './result.ts';

const scope = '[--run-store <directory>] [--tree <directory>]';
const store = { 'run-store': text, tree: text };
const engine = { 'docker-socket': text };
const runId = { min: 0, max: 1 };
// The control endpoint takes the same range.
const seconds = (value: string | undefined) => value !== undefined && /^[1-9]\d{0,8}$/.test(value);

function failed(result: Result): number {
  if (!result) return 0;
  if ('issues' in result && result.issues.length) return 1;
  if ('results' in result && result.results.some(item => item.issues.length)) return 1;
  return 'checks' in result && result.checks.some(item => item.status === 'failed') ? 1 : 0;
}

async function execute(type: string, { values, positionals: [id], launcher, print, out }: CommandInput): Promise<Result> {
  const { runCommand } = await import('../run/cli.ts');
  const { seed, ...options } = values;
  return runCommand(type, seed === undefined ? options : { ...options, seed: Number(seed) }, id, launcher, print, out);
}

type RunAction = Omit<Action, 'execute'>;
const run = (command: RunAction): Action => ({
  execute: (context) => execute(command.type, context),
  exitCode: failed,
  failure: failures.run,
  ...command,
});

const actions: RunAction[] = [
  {
    type: 'up',
    usage: ['up [--grant-store <directory>] [--run-store <directory>] [--tree <directory>] [--compose <file>]\n' +
      '      [--config <file>] [--profile <name>] [--input <name=value>]... [--docker-socket <path>] [--seed <number>]\n' +
      '      [--ttl <seconds>] [--detach]'],
    options: {
      'grant-store': text, 'plugin-store': text, ...store, compose: text, config: text, profile: text, input: list, ...engine, seed: text,
      ttl: text, detach: flag,
    },
    validate: ({ seed, ttl }) => (ttl === undefined || seconds(ttl)) &&
      (seed === undefined || (/^-?\d+$/.test(seed) && Number.isSafeInteger(Number(seed)))),
  },
  {
    type: 'ls',
    usage: ['ls [--run-store <directory>] [--tree <directory> | --all]'],
    options: { ...store, all: flag },
    validate: (values) => !(values.all && values.tree),
  },
  { type: 'status', usage: [`status [<run-id>] ${scope} [--watch]`], options: { ...store, watch: flag }, positionals: runId },
  {
    type: 'watch',
    usage: ['watch [--run-store <directory>] [--tree <directory> | --all] [--since <cursor>] [--heartbeat <seconds>] [--usage <seconds>]'],
    options: { ...store, all: flag, since: text, heartbeat: text, usage: text },
    validate: ({ all, tree, heartbeat, usage }) => !(all && tree) &&
      [heartbeat, usage].every((value) => value === undefined || (/^\d{1,4}$/.test(value) && Number(value) >= 1 && Number(value) <= 3600)),
  },
  {
    type: 'extend',
    usage: [`extend <run-id> --ttl <seconds> ${scope}`],
    options: { ...store, ttl: text },
    positionals: { min: 1 },
    validate: ({ ttl }) => seconds(ttl),
  },
  { type: 'check', usage: [`check [<run-id>] ${scope}`], options: store, positionals: runId },
  { type: 'logins', usage: [`logins [<run-id>] ${scope}`], options: store, positionals: runId },
  {
    type: 'logs',
    usage: [`logs <run-id> ${scope}`, `logs <run-id> --follow [--workload <id>] [--since <cursor>] ${scope}`],
    options: { ...store, follow: flag, workload: text, since: text },
    positionals: { min: 1 },
    validate: ({ follow, workload, since }) => Boolean(follow) || (workload === undefined && since === undefined),
  },
  {
    type: 'down',
    usage: [`down [<run-id>] ${scope} [--docker-socket <path>]`],
    options: { ...store, ...engine, 'plugin-store': text },
    positionals: runId,
  },
  {
    type: 'gc',
    usage: [`gc ${scope} [--docker-socket <path>] [--apply]`],
    options: { ...store, ...engine, apply: flag, 'plugin-store': text },
  },
];
export const runCommands: Action[] = actions.map(run);

runCommands.push(reporting({
  type: 'exec',
  usage: [`exec <run-id> --workload <id> [--interactive] [--tty] [--shell] [--cwd <path>] ${scope} [-- <command>...]`],
  options: { ...store, workload: text, interactive: flag, tty: flag, shell: flag, cwd: text },
  positionals: { min: 1, max: Infinity },
  validate: ({ workload, shell }, [, ...command]) => workload !== undefined && Boolean(shell) === !command.length,
  async execute({ values, positionals: [id = '', ...command] }) {
    const { workload = '', interactive, tty, shell, cwd, tree } = values;
    const terminal = Boolean(process.stdin.isTTY && process.stdout.isTTY);
    return (await import('../run/exec.ts')).execInRun({
      store: values['run-store'] ?? defaultRunStore(), id, workload, cwd,
      ...(tree !== undefined && { tree }), ...(!shell && { command }),
      interactive: Boolean(interactive ?? shell), tty: Boolean(tty ?? (shell && terminal)),
    });
  },
  exitCode: ({ exitCode }) => exitCode,
  silent: true,
  failure: failures.run,
}));

runCommands.push({
  type: 'image',
  usage: ['image pull <repository>@sha256:<digest> [--grant-store <directory>] [--tree <directory>] [--compose <file>]\n' +
    '      [--config <file>] [--profile <name>] [--input <name=value>]... [--docker-socket <path>]'],
  options: {
    'grant-store': text, 'plugin-store': text, tree: text, compose: text, config: text, profile: text, input: list, ...engine,
  },
  actions: ['pull'],
  positionals: { min: 2 },
  async execute({ values, positionals: [, reference = ''], launcher, out }) {
    const [{ pullImage }, { untilInterrupted }] = await Promise.all([import('../run/image-pull.ts'), import('../run/interrupt.ts')]);
    await untilInterrupted((signal) => pullImage({ values, reference, launcher, signal, write: out }));
    return undefined;
  },
  silent: true,
  failure: failures.run,
}, {
  type: 'volume',
  usage: [
    'volume ls [--run-store <directory>] [--tree <directory>] [--profile <name>]',
    'volume inspect <source> [--run-store <directory>] [--tree <directory>] [--profile <name>] [--docker-socket <path>]',
    'volume rm <source> --confirm <id> [--run-store <directory>] [--tree <directory>] [--profile <name>] [--docker-socket <path>]',
  ],
  options: { ...store, ...engine, profile: text, confirm: text },
  actions: ['ls', 'inspect', 'rm'],
  positionals: { min: 1, max: 2 },
  validate: (values, [action, source]) => (action === 'ls' ? !source && values['docker-socket'] === undefined : Boolean(source)) &&
    (action === 'rm' ? Boolean(values.confirm) : values.confirm === undefined),
  async execute(command) {
    const [action, source] = command.positionals;
    if (action !== 'ls' && action !== 'inspect' && action !== 'rm') throw new TypeError('Expected a volume action.');
    return (await import('../run/volumes.ts')).manageVolumes({
      values: command.values, positionals: source === undefined ? [action] : [action, source],
    });
  },
  failure: failures.run,
});
