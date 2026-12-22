import { isAbsolute } from 'node:path';
import { DiscoveryError } from '../../errors.ts';
import { RunError } from '../errors.ts';
import { field } from '../field.ts';
import { openProgram, type CallOptions, type Pin } from '../program.ts';
import type { Limits, Settings } from './contracts.ts';

// Every call to Apple's service goes through one pinned `container` program. Nothing else in sbx starts it.

export const unexpected = (): RunError => new RunError('ENGINE_RESPONSE', 'Apple\'s container returned an unexpected response.');
const operation = (message: string, refused = false) => Object.assign(new RunError('ENGINE_OPERATION', message), { refused });

/** What a failed command said. Its words can hold paths and addresses, so they are only sorted, never repeated. */
type Failure = 'absent' | 'exists' | 'busy' | 'stopped' | 'other';
const failures: readonly (readonly [Failure, RegExp])[] = [
  ['busy', /address already in use/i], ['exists', /already exists/i], ['absent', /not ?found/i], ['stopped', /XPC connection error|apiserver is not running/i],
];
const reasonOf = (stderr: string): Failure => failures.find(([, pattern]) => pattern.test(stderr))?.[0] ?? 'other';

export interface Command {
  pin(): Promise<Pin>;
  /** The parsed answer, or null when the named object does not exist. */
  read(args: string[]): Promise<unknown>;
  /** Changes something. Resolves to why it failed, or to undefined. */
  attempt(args: string[], options?: CallOptions): Promise<Failure | undefined>;
  /** As `attempt`, and throws a refusal with `message`. */
  change(args: string[], message: string, options?: CallOptions): Promise<void>;
}

export function openCommand({ container }: Settings, pin: Pin | undefined, { callMs = 30_000 }: Limits): Command {
  const program = openProgram({
    name: 'container', code: 'ENGINE_CONTAINER', callMs, pin, unexpected,
    path() {
      if (typeof container === 'string' && isAbsolute(container)) return container;
      throw new DiscoveryError('ENGINE_CONTAINER', 'The apple provider needs "container", an absolute path to Apple\'s command, ' +
        'from machine or private settings.');
    },
  });
  const stopped = () => new RunError('ENGINE_UNAVAILABLE', 'Apple\'s container service does not answer. Start it with `container system start`.');

  async function attempt(args: string[], options?: CallOptions): Promise<Failure | undefined> {
    const { code, stderr } = await program.call(args, options);
    if (code === 0) return undefined;
    const reason = reasonOf(stderr);
    if (reason === 'stopped') throw stopped();
    return reason;
  }
  return {
    pin: () => program.pin(),
    attempt,
    async read(args) {
      const { code, stdout, stderr } = await program.call(args);
      if (code !== 0) {
        const reason = reasonOf(stderr);
        if (reason === 'absent') return null;
        throw reason === 'stopped' ? stopped() : operation('Apple\'s container refused a read.');
      }
      try {
        const reply: unknown = JSON.parse(stdout);
        return reply;
      } catch { throw unexpected(); }
    },
    async change(args, message, options) {
      if (await attempt(args, options)) throw operation(message);
    },
  };
}

/** The one object an `inspect` answers with, or null. */
export async function inspectOne(command: Command, args: string[]): Promise<unknown> {
  const reply = await command.read(args);
  if (reply === null) return null;
  if (!Array.isArray(reply) || reply.length > 1) throw unexpected();
  const found: unknown = reply[0];
  return found ?? null;
}

export const at = (value: unknown, ...path: string[]): unknown => path.reduce(field, value);
