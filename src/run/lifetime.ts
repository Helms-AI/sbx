import type { Plan } from '../plan/contracts.ts';
import type { RunRecord } from './journal.ts';
import { RunError } from './errors.ts';

export type Lifetime = Pick<Plan['instance'], 'ttlSeconds' | 'maxTtlSeconds'>;

export const lifetimeLimit = (): RunError<'RUN_LIFETIME_LIMIT'> =>
  new RunError('RUN_LIFETIME_LIMIT', 'The requested lifetime is longer than the approved maximum.');

// The approval bounds a lifetime with its declared maximum or, without one, with the lifetime itself. An
// approval with neither already allows a run that never expires.
const approvedMaximum = ({ ttlSeconds, maxTtlSeconds }: Lifetime): number => maxTtlSeconds ?? ttlSeconds ?? Infinity;

/** The lifetime of a new run in seconds: the requested one, the approved one or, failing both, the approved maximum. */
export function lifetimeOf(instance: Lifetime, requested?: number): number | undefined {
  const seconds = requested ?? instance.ttlSeconds ?? instance.maxTtlSeconds;
  if (seconds !== undefined && seconds > approvedMaximum(instance)) throw lifetimeLimit();
  return seconds;
}

/**
 * The expiry that keeps a run for at least `seconds` from `now`. It never moves an expiry closer. The maximum
 * counts from the start of the run, so repeated extensions cannot pass it.
 */
export function extendedExpiry({ createdAt, expiresAt }: Pick<RunRecord, 'createdAt' | 'expiresAt'>, instance: Lifetime,
  seconds: number, now: number): number | null {
  if (expiresAt === null) return null;
  if (now >= expiresAt) throw new RunError('RUN_EXPIRED', 'The run has already expired.');
  const wanted = now + seconds * 1_000;
  if (wanted > createdAt + approvedMaximum(instance) * 1_000) throw lifetimeLimit();
  return Math.max(expiresAt, wanted);
}
