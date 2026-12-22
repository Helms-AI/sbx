import type { Operations } from './contracts.ts';
import type { ProcessHandle } from '../processes.ts';
import type { Expected } from '../runtime-contracts.ts';
import { groupMeter, unmeasured, type Usage, type WorkloadUsage } from '../usage.ts';

export interface UsageReport { sampledAt: number; workloads: Record<string, WorkloadUsage> }

interface Live { generation: string; id?: string; child?: Pick<ProcessHandle, 'closed' | 'result' | 'guard'> }
/** The part of a run that measuring needs. */
export interface Measured {
  live: ReadonlyMap<string, Live>;
  engine: Pick<Operations, 'usage'> | undefined;
  run: { inspectResource(kind: 'container', id: string, read: (expected: Expected, live: { running?: boolean }) => Expected | null): Promise<Expected | null> };
  clock: () => number;
}

// The guard leads the group for as long as it lives, so its number cannot belong to anyone else until then.
const groupOf = ({ child }: Live): number | undefined => (child && !child.closed && !child.result ? child.guard : undefined);

/**
 * Measures the live workloads of a run each time a client asks. Nothing is measured otherwise. Clients that ask
 * at the same time share one answer, and a workload that cannot be measured never fails the others or the run.
 */
export function usageReader(ctx: Measured, meter = groupMeter()): () => Promise<UsageReport> {
  const { live, engine, run, clock } = ctx;
  let active: Promise<UsageReport> | undefined;

  async function container(id: string): Promise<Usage | null> {
    if (!engine?.usage) return null;
    const expected = await run.inspectResource('container', id, (owned, { running }) => (running ? owned : null));
    return expected && engine.usage(id, expected);
  }
  async function read(): Promise<UsageReport> {
    const current = [...live];
    const groups = new Set(current.flatMap(([, item]) => groupOf(item) ?? []));
    const native = meter(groups).catch(() => new Map<number, Usage>());
    const workloads = await Promise.all(current.map(async ([id, item]): Promise<[string, WorkloadUsage]> => {
      const group = groupOf(item);
      const usage = item.id !== undefined ? await container(item.id).catch(() => null)
        : group === undefined ? null : (await native).get(group);
      return [id, { generation: item.generation, ...(usage ?? unmeasured) }];
    }));
    return { sampledAt: clock(), workloads: Object.fromEntries(workloads) };
  }
  return () => active ??= read().finally(() => { active = undefined; });
}
