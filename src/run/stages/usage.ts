import type { Operations } from './contracts.ts';
import type { ProcessHandle } from '../processes.ts';
import type { Expected } from '../runtime-contracts.ts';
import { groupMeter, unmeasured, type Usage, type WorkloadUsage } from '../usage.ts';

export interface UsageReport { workloads: Record<string, WorkloadUsage> }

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
 * at the same time share one answer. A workload that fails or takes too long is reported as not measured, and never
 * holds up the others or the run. It is not asked again until its earlier request has settled.
 */
export function usageReader(ctx: Measured, meter = groupMeter(), withinMs = 3_000): () => Promise<UsageReport> {
  const { live, engine, run, clock } = ctx;
  const pending = new Set<string>();
  let active: Promise<UsageReport> | undefined;

  async function bounded<T>(key: string, measure: () => Promise<T | null>): Promise<T | null> {
    if (pending.has(key)) return null;
    pending.add(key);
    const measured = measure().catch(() => null).finally(() => pending.delete(key));
    const late = Promise.withResolvers<null>();
    const timer = setTimeout(() => late.resolve(null), withinMs);
    return Promise.race([measured, late.promise]).finally(() => clearTimeout(timer));
  }
  async function container(id: string): Promise<Usage | null> {
    if (!engine?.usage) return null;
    const expected = await run.inspectResource('container', id, (owned, { running }) => (running ? owned : null));
    return expected && engine.usage(id, expected);
  }
  async function read(): Promise<UsageReport> {
    const current = [...live];
    const groups = new Set(current.flatMap(([, item]) => groupOf(item) ?? []));
    const native = bounded('processes', () => meter(groups));
    const workloads = await Promise.all(current.map(async ([id, item]): Promise<[string, WorkloadUsage]> => {
      const { generation, id: containerId } = item;
      const usage = containerId === undefined ? (await native)?.get(groupOf(item) ?? 0)
        : await bounded(containerId, () => container(containerId));
      return [id, { generation, sampledAt: usage ? clock() : null, ...(usage ?? unmeasured) }];
    }));
    return { workloads: Object.fromEntries(workloads) };
  }
  return () => active ??= read().finally(() => { active = undefined; });
}
