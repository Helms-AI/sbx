import { DiscoveryError } from '../errors.ts';
import { createRegistry, type Catalog, type Provider } from '../providers/registry.ts';

export interface CommandOption {
  readonly type: 'boolean' | 'string';
  readonly multiple?: boolean;
  readonly short?: string;
}
export interface Command<Input, Output> extends Provider {
  readonly usage: readonly string[];
  readonly options: Readonly<Record<string, CommandOption>>;
  readonly actions?: readonly string[];
  readonly positionals?: { readonly min: number; readonly max?: number };
  readonly failure?: { readonly code: string; readonly message: string };
  validate?(values: Input extends { values: infer Values } ? Values : never, positionals: readonly string[]): boolean;
  execute(input: Input): Output | Promise<Output>;
  exitCode?(result: Output): number;
  /** The result only sets the exit code. Standard output belongs to what the command ran. */
  silent?: boolean;
}

export interface CommandCatalog<C extends Command<never, unknown>> extends Catalog<C> {
  list(): readonly Readonly<C>[];
}

export interface CommandRegistry<C extends Command<never, unknown>> extends CommandCatalog<C> {
  register(command: C): Readonly<C>;
  snapshot(): CommandCatalog<C>;
}

function validUsage(lines: unknown): lines is readonly string[] {
  return Array.isArray(lines) && lines.every((line: unknown) => typeof line === 'string');
}

export function createCommandRegistry<I, O>(): CommandRegistry<Command<I, O>> {
  type Action = Command<I, O>;
  const registry = createRegistry<Action>('command', ['execute']);
  const order: Readonly<Action>[] = [];
  return Object.freeze({
    ...registry,
    register(command: Action): Readonly<Action> {
      if (!validUsage(command?.usage) || typeof command.options !== 'object' || command.options === null) {
        throw new DiscoveryError('PROVIDER_INVALID', 'A command needs usage lines and an options table.');
      }
      const options = Object.fromEntries(Object.entries(command.options).map(([name, option]) =>
        [name, Object.freeze({ ...option })]));
      const saved = registry.register({
        ...command,
        usage: Object.freeze([...command.usage]),
        options: Object.freeze(options),
        ...(command.actions && { actions: Object.freeze([...command.actions]) }),
        ...(command.positionals && { positionals: Object.freeze({ ...command.positionals }) }),
        ...(command.failure && { failure: Object.isFrozen(command.failure) ? command.failure : Object.freeze({ ...command.failure }) }),
      });
      order.push(saved);
      return saved;
    },
    list: (): readonly Readonly<Action>[] => [...order],
    snapshot(): CommandCatalog<Action> {
      const entries = Object.freeze([...order]);
      return Object.freeze({ ...registry.snapshot(), list: (): readonly Readonly<Action>[] => entries });
    },
  });
}
