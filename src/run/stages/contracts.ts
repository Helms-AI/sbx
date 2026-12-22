import type { PlanRequest } from '../../plan/compiler.ts';
import type { Plan, Workload } from '../../plan/contracts.ts';
import type { ApprovedPlan, Authority } from '../../trust/contracts.ts';
import type { Machine } from '../../wiring/contracts.ts';
import type { Settings } from '../../plugins/methods.ts';
import type { RunSecrets } from '../../secrets/index.ts';
import type { Run } from '../controller.ts';
import type { DockerApi, Publication } from '../docker-contracts.ts';
import type { Expected } from '../runtime-contracts.ts';
import type { Launch } from '../child-protocol.ts';
import type { Engine, Launcher } from '../containers.ts';
import type { RunError } from '../errors.ts';
import type { Events, RunEvent } from '../events.ts';
import type { Exports, PrivateOutput } from '../exports.ts';
import type { Gateway } from '../gateway.ts';
import type { RunStatus } from '../journal.ts';
import type { RunLog } from '../logs.ts';
import type { OutputWriter } from '../output.ts';
import type { Reader, Verifier } from '../ownership.ts';
import type { Prepared } from '../preflight.ts';
import type { ProcessAdapter, ProcessHandle } from '../processes.ts';
import type { Values } from '../values.ts';

export interface Options extends PlanRequest { seed?: number; machine?: Machine }
export interface Grant extends Authority { imageSettings?: Readonly<Record<string, {type: string; options: Settings}>> }
export interface Operations extends Engine, Pick<DockerApi, 'logs' | 'state' | 'exec'>, Partial<Pick<DockerApi, 'follow' | 'usage'>> {
  forward?(id: string, expected: Expected, ports: {target: number; port: number}): Promise<Launch>;
}
export interface Runtime {
  engine?: Operations;
  processes?: ProcessAdapter;
  verifyListener?: Reader;
  signal?: AbortSignal;
  clock?: () => number;
  onReady?: (ready: Ready) => void | Promise<void>;
  pollMs?: number;
  secrets?: RunSecrets;
  resolvedSecrets?: ReadonlyMap<string, string>;
  events?: Events<RunEvent>;
}
export interface Endpoint extends Omit<Publication, 'target'> { target?: number | undefined; workload: string; origin?: string }
export interface Visible { running?: boolean; exitCode?: number; health?: string | undefined; changedPublication?: boolean }
export interface Problem extends RunError { unavailable?: boolean }
export interface Current {
  generation: string;
  id?: string;
  child?: ProcessHandle;
  readyAt?: number;
  forwards?: NonNullable<Awaited<ReturnType<Launcher['start']>>['forwards']>;
  endpoint?: Endpoint | undefined;
  publicationCheck?: Promise<Visible | null> | undefined;
  ownershipFailure?: Problem | undefined;
  previousPort?: number | undefined;
  triedPorts?: Set<number>;
  exports?: PrivateOutput;
  settings?: Record<string, string>;
}
import type { Report as SeedReport } from '../../seed/contracts.ts';
export interface JobState { status: string; at?: number; reason?: string; exitCode?: number | null | undefined }
export interface Generation { generation: string; pid?: number | undefined; id?: string | undefined }
interface Summary {
  endpoints: Endpoint[];
  listeners: Pick<Gateway, 'id' | 'host' | 'port' | 'origin'>[];
  log: string; buildGeneration: number; jobs: Record<string, JobState>;
  seeds?: Record<string, SeedReport>;
  workloads: Record<string, Generation>;
  evidence: { at: number; validUntil: number; generation: string; reason: string | null; step: string | undefined };
}
interface Ready extends Summary { version: 1; id: string; generation: string; status: 'ready' | 'degraded'; revision: string | null }
export interface Context extends Omit<Prepared, 'mounts'> {
  plan: Plan; plugins: ApprovedPlan['plugins']; run: Run; log: RunLog; output: OutputWriter | undefined; options: Options; authority: Grant;
  processes: ProcessAdapter; verifyListener: Verifier; engine: Operations | undefined;
  clock: () => number; onReady: Runtime['onReady']; pollMs: number;
  endpoints: Map<string, Endpoint[]>; live: Map<string, Current>; fixtures: Map<string, Exports>;
  listeners: Map<string, Gateway>; seeds: Map<string, SeedReport>; jobStates: Map<string, JobState>;
  values: Values; passwords: string[]; redact(value: string): string; containers: Launcher;
  cancel: AbortController; signal: AbortSignal; home: string; tmp: string; configuration: string; pins: string;
  /** The environment variables of a workload that carry a secret. */
  secretNames(workload: Workload): string[];
  privateLogs: Set<string>; failedBuilds: Set<string>; pendingRestarts: Set<string>; logCursors: Map<string, string>;
  buildGeneration: number; buildFailure: Problem | undefined; reloadFailure: Problem | undefined; lastSummary: Summary | undefined;
  lastBuild: Map<string, string>; lastWatch: Map<string, string>; pendingBuild: {key: string; at: number} | undefined;
  loggedAt: number; controlFailure: unknown; state: RunStatus;
}
export type { Workload };
