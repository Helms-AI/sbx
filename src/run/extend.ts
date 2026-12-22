import type { RunRecord } from './journal.ts';
import { openRunStore } from '../store/index.ts';
import { callControl, controlUnavailable } from './control.ts';
import { lifetimeLimit } from './lifetime.ts';
import { runVersion, scopedTree, selectRun } from './store.ts';

interface Selection { store: string; tree?: string; id: string; seconds: number }
export interface Extension extends Pick<RunRecord, 'id' | 'generation' | 'expiresAt'> { version: 1 }

const replyTimeout = 5_000;

/** Asks the supervisor of one live run to keep it for at least `seconds` from now. Only the supervisor changes the journal. */
export async function extendRun({ store: path, tree: input, id: requested, seconds }: Selection): Promise<Extension> {
  const tree = await scopedTree(input);
  const store = await openRunStore(path, { roots: [tree] });
  const run = await selectRun(store, tree, requested);
  const { statusCode, result } = await callControl(store, run, `extend/${seconds}`, replyTimeout);
  if (result['code'] === 'RUN_LIFETIME_LIMIT') throw lifetimeLimit();
  const { expiresAt } = result;
  if (statusCode !== 200 || (expiresAt !== null && typeof expiresAt !== 'number')) throw controlUnavailable();
  return { version: runVersion, id: run.id, generation: run.generation, expiresAt };
}
