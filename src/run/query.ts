import type { RunId, Identity } from '../domain/identity.ts';
import { openRunStore } from '../store/index.ts';
import { runVersion, scopedTree } from './store.ts';
import { RunError } from './errors.ts';

import type { RunStatus } from './journal.ts';
export type { RunStatus };
interface Snapshot {
  readonly id: RunId;
  readonly generation: Identity<'generation'>;
  readonly revision?: string | null | undefined;
  readonly tree: string;
  readonly status: RunStatus;
  readonly createdAt: number;
  readonly expiresAt: number | null;
}

interface RunRecord extends Snapshot {
  readonly resources?: readonly { readonly kind: string }[];
  readonly providers?: { readonly runtime?: { readonly isolation?: { readonly mode: string } } };
  readonly summary?: object;
}

export interface PublicRun extends Snapshot {
  readonly reason?: string;
  readonly listeners?: unknown;
  readonly endpoints?: unknown;
  /** How the containers share virtual machines, on an engine that has them. */
  readonly isolation?: string;
}

export interface RunListing {
  readonly version: number;
  readonly runs: readonly PublicRun[];
  readonly pending: readonly RunId[];
}

export interface QueryOptions {
  readonly store: string;
  readonly tree?: string;
  readonly clock?: () => number;
  readonly all?: boolean;
}

export type RunQuery = (options: QueryOptions) => Promise<RunListing>;
function fresh(summary: object | undefined, now: number): boolean {
  if (!summary || !('evidence' in summary)) return false;
  const evidence = summary.evidence;
  return typeof evidence === 'object' && evidence !== null && 'validUntil' in evidence &&
    typeof evidence.validUntil === 'number' && Number.isFinite(evidence.validUntil) && evidence.validUntil > now;
}

export function publicRun(record: RunRecord, now: number): PublicRun {
  const { id, generation, revision, status, tree, createdAt, expiresAt, summary } = record;
  // The journal names the bound engine even when the run has native programs only.
  const isolation = record.resources?.length ? record.providers?.runtime?.isolation?.mode : undefined;
  const identity = { id, generation, revision, tree, createdAt, expiresAt, ...(isolation && { isolation }) };
  const result = { ...summary, ...identity, status };
  if ((status === 'ready' || status === 'degraded') &&
      (!fresh(summary, now) || (expiresAt !== null && now >= expiresAt))) {
    return { ...result, status: 'unknown', reason: 'EVIDENCE_STALE' };
  }
  return result;
}

export const listRuns: RunQuery = async ({ store: path, tree: input, clock = Date.now, all = false }) => {
  const tree = await scopedTree(input);
  const store = await openRunStore(path, { roots: all ? [] : [tree] });
  const runs: PublicRun[] = [];
  for (const id of await store.ids()) {
    const record = await store.read(id);
    if (record.id !== id) throw new RunError('RUN_RECORD_INVALID', 'Invalid run record.');
    if (all || record.tree === tree) runs.push(publicRun(record, clock()));
  }
  runs.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  return { version: runVersion, runs, pending: runs.filter(({ status }) => status === 'stopping').map(({ id }) => id) };
};
