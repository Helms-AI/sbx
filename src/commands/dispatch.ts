import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';
import packageManifest from '../../package.json' with { type: 'json' };
import { enhanceCommandOutput } from '../agent/enhance.ts';
import { commandName } from '../branding.ts';
import { DiscoveryError, type SourceLocation } from '../errors.ts';
import { inventoryVersion } from '../inventory.ts';
import { RunError } from '../run/errors.ts';
import { scopedTree } from '../run/store.ts';
import { failures, flag, list, text } from './options.ts';
import { resolveCommandOutputSchema } from './schemas.ts';

import type { Command, CommandCatalog } from './registry.ts';
import type { Machine } from '../wiring/contracts.ts';
import type { CommandResult } from './result.ts';

interface Failure {
  readonly code: string;
  readonly message: string;
  readonly location?: SourceLocation | undefined;
}
function reportFailure(error: DiscoveryError | RunError): Failure {
  const fields = ['issues', 'runId', 'step', 'log', 'exitCode', 'seeds', 'attempts'];
  const details = Object.entries<unknown>({ ...error })
    .filter(([key, value]) => fields.includes(key) && (key !== 'attempts' || value));
  return { code: error.code, message: error.message, location: error.location, ...Object.fromEntries(details) };
}

type Write = (text: string) => void;
interface DispatchOptions {
  readonly launcher?: string;
  readonly machine?: Machine;
  readonly out?: Write;
  readonly err?: Write;
}
type Parsed = string | boolean | (string | boolean)[] | undefined;
export interface Values {
  profile?: string;
  confirm?: string;
  seed?: string;
  app?: string;
  compose?: string;
  config?: string;
  input?: string[];
  write?: boolean;
  all?: boolean;
  apply?: boolean;
  explain?: boolean;
  'plugin-store'?: string;
  'grant-store'?: string;
  'run-store'?: string;
  'docker-socket'?: string;
  'env-templates'?: boolean;
  'suggest-file'?: string[];
  'linked-root'?: string[];
  'exec-dir'?: string[];
  [name: string]: Parsed;
  help?: boolean;
  version?: boolean;
  json?: boolean;
  detect?: boolean;
  suggest?: boolean;
  watch?: boolean;
  since?: string;
  heartbeat?: string;
  usage?: string;
  ttl?: string;
  detach?: boolean;
  follow?: boolean;
  workload?: string;
  interactive?: boolean;
  tty?: boolean;
  shell?: boolean;
  cwd?: string;
  approval?: string;
  key?: string;
  image?: string;
  files?: string;
  'machine-store'?: string;
  acp?: boolean;
  prompt?: string;
  harness?: string;
  tree?: string;
  'harness-or-first-available'?: string[];
}
export interface CommandInput<Printed = CommandResult> {
  readonly launcher: string | undefined;
  readonly machine: Machine | undefined;
  readonly out: Write;
  readonly print: (result: Printed) => void;
  readonly values: Values;
  readonly positionals: string[];
}
export type Action = Command<CommandInput, CommandResult>;
export type Commands<Printed, Result> = CommandCatalog<Command<CommandInput<Printed>, Result>>;

function flags(value: Record<string, Parsed>): value is Values {
  return ['help', 'version', 'json', 'detect', 'suggest', 'watch', 'acp', 'write', 'all', 'apply', 'explain', 'env-templates', 'detach', 'follow', 'interactive', 'tty', 'shell'].every(key =>
    value[key] === undefined || typeof value[key] === 'boolean') &&
    ['tree', 'prompt', 'harness', 'profile', 'seed', 'app', 'confirm', 'compose', 'config',
      'plugin-store', 'grant-store', 'run-store', 'docker-socket', 'since', 'heartbeat', 'usage', 'ttl', 'workload', 'cwd', 'approval', 'key', 'image', 'files', 'machine-store'].every(key => value[key] === undefined || typeof value[key] === 'string') &&
    ['harness-or-first-available', 'input', 'suggest-file', 'linked-root', 'exec-dir'].every(key => {
      const list = value[key];
      return list === undefined || (Array.isArray(list) && list.every(item => typeof item === 'string'));
    });
}

export const usageText = <Printed, Result>(registry: Commands<Printed, Result>): string => `Usage:
${registry.list().flatMap(({ usage }) => usage).map((line) => `  ${commandName} ${line}`).join('\n')}

Grant store defaults to ~/.${commandName}-grants. Run store defaults to ~/.${commandName}-runs.
Machine store defaults to ~/.${commandName}-machines.
Plug-in store defaults to ~/.config/${commandName}/plugins. Commands that compile a plan or resolve providers also take --plugin-store.
Use ${commandName} ls to find the run ID when several runs match a tree.
Pass --acp [--harness <name> | --harness-or-first-available <list>] --prompt <text> to enhance a command result with AI.
Command results use versioned JSON. Errors and progress go to stderr.`;

// Shared flags parsed across the dispatcher.
const shared: ParseArgsOptionsConfig = {
  json: flag,
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
  acp: flag,
  harness: text,
  'harness-or-first-available': list,
  prompt: text,
};
const sharedNames = new Set(['json', 'acp', 'harness', 'harness-or-first-available', 'prompt']);
const acpDisallowedTypes = new Set(['up', 'trust', 'logins', 'watch', 'exec', 'image', 'approver', 'machine']);

function validAcpFlags<Printed, Result>(command: Command<CommandInput<Printed>, Result> | null, values: Values, positionals: readonly string[]): boolean {
  const hasAcp = values.acp === true;
  const hasPrompt = values.prompt !== undefined;
  const hasHarness = values.harness !== undefined;
  const hasFallbackList = values['harness-or-first-available'] !== undefined;

  if (hasHarness && hasFallbackList) return false;
  if (values['harness-or-first-available']?.some((item) => item.split(',').some((part) => !part.trim()))) {
    return false;
  }

  if (hasAcp) {
    if (!values.prompt?.trim()) return false;
    if (!command) return true; // `--help --acp --prompt ...`
    if (acpDisallowedTypes.has(command.type)) return false;
    if (command.type === 'volume' && positionals[0] === 'rm') return false;
    if (command.type === 'status' && values.watch) return false;
    if (command.type === 'logs' && values.follow) return false;
    if (command.type === 'spi' && positionals[0] === 'context-provider') return false;
    return true;
  }

  if (hasPrompt) return false;
  if (hasHarness || hasFallbackList) {
    return Boolean(command && Object.hasOwn(command.options, 'suggest') && values.suggest === true);
  }
  return true;
}

function cleanCommandValues<Printed, Result>(command: Command<CommandInput<Printed>, Result>, values: Values): Values {
  const copy = { ...values };
  delete copy.acp;
  delete copy.prompt;
  if (!command || !Object.hasOwn(command.options, 'suggest') || !values.suggest || values.acp) {
    delete copy.harness;
    delete copy['harness-or-first-available'];
  }
  return copy;
}

function accepts<Printed, Result>(command: Command<CommandInput<Printed>, Result>, values: Values, positionals: readonly string[]): boolean {
  if (!validAcpFlags(command, values, positionals)) return false;
  const { min = 0, max = min } = command.positionals ?? {};
  const commandValues = cleanCommandValues(command, values);
  return positionals.length >= min && positionals.length <= max &&
    (!command.actions || (positionals[0] !== undefined && command.actions.includes(positionals[0]))) &&
    Object.keys(values).every((name) => sharedNames.has(name) || Object.hasOwn(command.options, name)) &&
    !Object.values(values).flat().includes('') && (command.validate?.(commandValues, positionals) ?? true);
}

// Runs one command line against the registry and returns the process exit code. A command's
// positionals are the words after its name. A command that streams writes its own lines with `out`.
export async function dispatch<Printed, Result extends object | undefined>(registry: Commands<Printed, Result>, argv: string[],
  { launcher, machine, out = console.log, err = console.error }: DispatchOptions = {}): Promise<number> {
  const usage = usageText(registry);
  let command: Command<CommandInput<Printed>, Result> | undefined;
  try {
    const options: ParseArgsOptionsConfig = {};
    for (const entry of registry.list()) Object.assign(options, entry.options);
    Object.assign(options, shared);
    const { values, positionals: [name, ...positionals] } = parseArgs({ args: argv, options, allowPositionals: true });
    if (!flags(values)) throw new DiscoveryError('INVALID_ARGUMENT', usage);
    if (values.help || (!argv.length && !values.version)) {
      if (values.version || !validAcpFlags(null, values, [])) throw new DiscoveryError('INVALID_ARGUMENT', usage);
      const helpValue = values.json ? { version: inventoryVersion, usage } : usage;
      if (values.acp && values.prompt) {
        const schemaDescriptor = resolveCommandOutputSchema('help', [], values);
        const enhanced = await enhanceCommandOutput({
          commandName: 'help',
          positionals: [],
          options: values,
          result: helpValue,
          schemaDescriptor,
          prompt: values.prompt,
          machine,
          harness: values.harness,
          harnessOrFirstAvailable: values['harness-or-first-available'],
        });
        const value: unknown = enhanced.value;
        if (!values.json && typeof value !== 'string') throw new DiscoveryError('AGENT_RESPONSE', 'Expected usage text.');
        out(typeof value === 'string' && !values.json ? value : JSON.stringify(value));
        return 0;
      }
      out(typeof helpValue === 'string' ? helpValue : JSON.stringify(helpValue));
      return 0;
    }
    if (values.version) {
      const extraFlags = Object.keys(values).some((key) => key !== 'version' && key !== 'json');
      if (name !== undefined || positionals.length > 0 || extraFlags) {
        throw new DiscoveryError('INVALID_ARGUMENT', usage);
      }
      const packageVersion = packageManifest.version;
      out(values.json
        ? JSON.stringify({ version: inventoryVersion, packageVersion })
        : `${commandName} ${packageVersion}`);
      return 0;
    }
    if (name && registry.has(name)) command = registry.get(name);
    if (!command || !accepts(command, values, positionals)) throw new DiscoveryError('INVALID_ARGUMENT', usage);
    const print = (result: unknown) => out(JSON.stringify(result, null, 2));
    const commandValues = cleanCommandValues(command, values);
    const result = await command.execute({ values: commandValues, positionals, launcher, machine, print, out });
    const exitCode = command.exitCode?.(result) ?? 0;
    if (result !== undefined && !command.silent) {
      if (values.acp && values.prompt) {
        const root = commandValues.tree ? await scopedTree(commandValues.tree).catch(() => undefined) : undefined;
        const schemaDescriptor = resolveCommandOutputSchema(command.type, positionals, commandValues);
        const enhanced = await enhanceCommandOutput({
          commandName: command.type,
          positionals,
          options: commandValues,
          result,
          schemaDescriptor,
          prompt: values.prompt,
          root,
          machine,
          harness: values.harness,
          harnessOrFirstAvailable: values['harness-or-first-available'],
        });
        print(enhanced.value);
      } else {
        print(result);
      }
    }
    return exitCode;
  } catch (error) {
    const argumentError = error instanceof Error && 'code' in error && typeof error.code === 'string' &&
      error.code.startsWith('ERR_PARSE_ARGS_');
    const invalidInput = error instanceof DiscoveryError || argumentError;
    const problem = argumentError ? { code: 'INVALID_ARGUMENT', message: usage }
      : error instanceof DiscoveryError || error instanceof RunError
        ? reportFailure(error)
        : { ...(command?.failure ?? failures.plan) };
    err(JSON.stringify({ version: inventoryVersion, error: problem }));
    return invalidInput ? 2 : 1;
  }
}
