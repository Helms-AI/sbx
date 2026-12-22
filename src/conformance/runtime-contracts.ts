import type { Readable } from 'node:stream';
import type { Launch } from '../run/child-protocol.ts';
import type { ProcessAdapter, ProcessHandle } from '../run/processes.ts';
import type { WorkloadRequest } from '../run/providers.ts';
import type { Usage } from '../run/usage.ts';

export type { ProcessHandle };
export type Kind = 'network' | 'volume' | 'container';
export type Labels = Record<string, string>;
export interface Created { id: string; stamp?: string }
export interface Owned extends Created { labels: Labels }
export interface Tracked extends Owned { kind: Kind }
export interface Issue { code: string; kind?: string; name?: string; id?: string }
export interface Resource extends Created {
  intent: Intent; kind: Kind; logical: string; token: string; state: string; name: string;
}
export interface Journal {
  id: string; storeId: string; generation: string; resources: Resource[]; engine: string;
  processes: { pid: number; start: string; state: string }[]; status: string;
}
export interface Publication { target: number; protocol: string; host: string; port: number }
export interface Port { target: number; protocol: string; host: string; port: string | number }
export interface Request {
  kind: string; name: string; marks: Labels;
  network?: { id: string; aliases?: string[] }; endpoints?: Port[]; engineOptions?: object;
}
export interface Intent { engine: string; name: string; kind: string; sealed?: string[] }
interface Runtime {
  type: string;
  capabilities(): string[];
  close?(): void;
}
interface Live extends Owned { running?: boolean; active?: boolean }
interface State { running: boolean; exitCode: number }
interface Output { stdout: string; stderr: string; code: number }
interface Image { id: string; volumes: string[] }
export interface Engine extends Runtime {
  identify(): Promise<string>;
  image(reference: string): Promise<Image>;
  plan(requests: Request[]): Promise<Intent[]>;
  create(intent: unknown): Promise<Created>;
  inspect(kind: Kind, id: string): Promise<Live | null>;
  remove(kind: Kind, id: string, expected: Owned): Promise<void>;
  find(kind: Kind, labels: Labels): Promise<Owned[]>;
  start(id: string, expected: Owned): Promise<Publication[]>;
  state(id: string, expected: Owned): Promise<State | null>;
  logs(id: string, expected: Owned): Promise<string>;
  /** Only an engine that can stream has it. */
  attach?(id: string, expected: Owned, request: {
    argv: string[]; env: string[]; tty: boolean; stdin?: Readable; cwd?: string; size?: { rows: number; columns: number }; signal: AbortSignal;
  }, write: (stream: 'stdout' | 'stderr', chunk: Buffer) => void): Promise<{ resize(size: { rows: number; columns: number }): Promise<void>; exit: Promise<number>; running(): Promise<boolean> }>;
  /** Only an engine that can stream has it. */
  follow?(id: string, expected: Owned, options: { signal: AbortSignal; live: boolean; since?: number },
    write: (stream: 'stdout' | 'stderr', chunk: Buffer) => void): Promise<void>;
  /** Only an engine that can measure has it. Null for a container that does not run. */
  usage?(id: string, expected: Owned): Promise<Usage | null>;
  pull?: import('../run/docker-contracts.ts').DockerApi['pull'];
  exec(id: string, expected: Owned, argv: string[], options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<Output>;
  forward(id: string, expected: Owned, ports: { target: number; port: number }): Promise<Launch>;
}
export interface Native extends Runtime, Omit<ProcessAdapter, 'stop'> {
  stop(handle: Pick<ProcessHandle, 'identity'>): Promise<void>;
}
type ProcessJournal = Parameters<ProcessAdapter['start']>[0];
export interface Run extends ProcessJournal {
  id: string;
  create(kind: Kind, name: string, request?: object): Promise<string>;
  startContainer(id: string): Promise<Publication[]>;
}
export interface Scope { run: Run }
export interface Outcome<T> { record: Journal; result: T }
export interface Ports { engine?: Engine; processes?: Native | undefined }
export interface Stage {
  base: string; tree: string; authority: { launcher: string; grantStore: string };
  store(): Promise<string>;
  begin<T>(store: string, runtime: Ports, effect: (scope: Scope) => Promise<T>): Promise<Outcome<T>>;
  managed<T>(store: string, runtime: Ports, effect: (scope: Scope) => Promise<T>): Promise<{record: Journal; issues: Issue[]}>;
  down(store: string, id: string, runtime: Ports): Promise<{ record: Journal; issues: Issue[] }>;
  journal(store: string, id: string): Promise<Journal>;
  rewrite(store: string, record: Journal): Promise<void>;
  close(): Promise<void>;
}
interface Options<T> { open(): T | Promise<T>; skip?: string | boolean; timeout?: number }
export interface ContainerOptions extends Options<Engine> {
  workloads?: 'container'; image?: string; command?: string[]; listener?: { command: string[]; port: number };
  engineOptions?: object; unsafeOptions?: object[];
  /** The engine must have `follow` and `attach`. */
  streams?: boolean;
  measures?: boolean;
  pullable?: string | undefined;
}
export interface NativeOptions extends Options<Native> { workloads: 'native'; command?: Launch }
export type RuntimeOptions = ContainerOptions | NativeOptions;
export type PluginEngine = Pick<Engine, 'type' | 'capabilities' | 'close' | 'identify' | 'plan' | 'find' |
  'create' | 'inspect' | 'remove'>;
export interface PluginOptions { open(): PluginEngine; offers(method: string): Promise<boolean> }
export type Settings = Partial<Omit<WorkloadRequest, 'endpoints' | 'network'>> & { endpoints?: Port[] };
export interface StartOptions extends Settings { volume?: boolean; start?: boolean }
