import type { RunId } from '../domain/identity.ts';
import type { RunRecord } from './journal.ts';
import type { RunStore } from './journal.ts';
import { callControl } from './control.ts';
import { readUsage, unmeasured, type WorkloadUsage } from './usage.ts';

interface SampledUsage extends Omit<WorkloadUsage, 'sampledAt'> { readonly sampledAt: string | null }
/** What one run uses. `answered` is false when its supervisor could not be asked. */
export interface UsageSample { type: 'usage'; run: RunId; answered: boolean; workloads: Record<string, SampledUsage> }
export interface UsageWatch {
  /** Asks each of these runs that is due. It never waits for an answer. */
  ask(store: Pick<RunStore, 'workPath'>, runs: readonly RunRecord[], now: number): void;
  /** The newest answer of each run that has not been taken yet. */
  take(): UsageSample[];
  close(): void;
}

// The supervisor gives each workload less than this.
const answerWithin = 5_000;
const live = ({ status }: RunRecord) => status === 'starting' || status === 'ready' || status === 'degraded';
const entries = (value: unknown): [string, unknown][] => (value && typeof value === 'object' ? Object.entries(value) : []);

const dated = (usage: WorkloadUsage): SampledUsage =>
  ({ ...usage, sampledAt: usage.sampledAt === null ? null : new Date(usage.sampledAt).toISOString() });

/**
 * Samples runs for one client. A run that answers slowly delays only itself. An answer that was not taken in
 * time is replaced by the next one, so a client that reads slowly gets fewer samples and never old ones.
 */
export function usageWatch(everyMs: number, call: typeof callControl = callControl): UsageWatch {
  const due = new Map<RunId, number>();
  const asked = new Set<RunId>();
  const samples = new Map<RunId, UsageSample>();
  const stop = new AbortController();

  async function sample(store: Pick<RunStore, 'workPath'>, record: RunRecord): Promise<UsageSample> {
    try {
      const { statusCode, result } = await call(store, record, 'usage', answerWithin, stop.signal);
      const { workloads } = result;
      if (statusCode === 200 && workloads && typeof workloads === 'object') {
        return { type: 'usage', run: record.id, answered: true,
          workloads: Object.fromEntries(entries(workloads).map(([id, value]) => [id, dated(readUsage(value))])) };
      }
    } catch {
      // The supervisor is gone, too slow or of a version that cannot measure.
    }
    return { type: 'usage', run: record.id, answered: false, workloads: Object.fromEntries(
      entries(record.summary?.['workloads']).map(([id, value]) => [id, { ...unmeasured, generation: readUsage(value).generation, sampledAt: null }])) };
  }

  return {
    ask(store, runs, now) {
      const current = runs.filter(live);
      for (const known of [due, samples]) for (const id of known.keys()) if (!current.some((run) => run.id === id)) known.delete(id);
      for (const record of current) {
        const { id } = record;
        if (asked.has(id) || (due.get(id) ?? 0) > now) continue;
        due.set(id, now + everyMs);
        asked.add(id);
        void sample(store, record).then((found) => { if (due.has(id)) samples.set(id, found); }).finally(() => asked.delete(id));
      }
    },
    take() {
      const taken = [...samples.values()];
      samples.clear();
      return taken;
    },
    close: () => stop.abort(),
  };
}
