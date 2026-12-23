import type { PullOptions, PullProgress, PullTarget } from './pull-stream.ts';
import type { Usage } from './usage.ts';
import type { Readable } from 'node:stream';
import type { Expected, HealthRequest, ResourceRequest, WorkloadRequest } from './providers.ts';

export type { Expected, HealthRequest, ResourceRequest, WorkloadRequest };
export type TreeBind = NonNullable<WorkloadRequest['mount']>;
export type VolumeMount = NonNullable<WorkloadRequest['mounts']>[number];
export type Marks = Record<string, string>;
export type EngineName = 'docker' | 'podman' | 'apple';
export type ResourceKind = 'container' | 'volume' | 'network';

export interface Health {
  Test: string[];
  Interval?: number;
  Timeout?: number;
  StartPeriod?: number;
  StartInterval?: number;
  Retries?: number;
}
interface Bind { Type: 'bind'; Source: string; Target: string; ReadOnly: true }
interface Mount { Type: 'volume'; Source: string; Target: string; ReadOnly: boolean; VolumeOptions: { NoCopy: boolean } }
type Attachment = Mount | Bind | string;
type Attachments = { Mounts: (Mount | Bind)[] } | { Binds: string[] };
export interface IntentDialect {
  engine: EngineName;
  label: string;
  engineOptions: object;
  networkOptions: Marks;
  /** The address the engine itself binds for a publication. Only an engine inside a virtual machine binds another than loopback. */
  bind?: '127.0.0.1' | '0.0.0.0';
  health(check: Health): Health;
  mountField: 'Binds' | 'Mounts';
  mountable(mount: VolumeMount): boolean;
  mounts(list: VolumeMount[]): Attachments;
  safeMount(mount: Attachment): boolean;
  treeBind?: ((mount: TreeBind) => Bind) | undefined;
  mountTarget?: ((mount: Attachment) => string | undefined) | undefined;
  /** Whether a request may name other machines, as `<name>:<address>`. Never planned, only filled in just before the request is sent. */
  hosts?: boolean;
}
export interface Tuning {
  memory?: string;
  shmSize?: string;
  cpus?: number;
  pidsLimit?: number;
  ulimits?: Record<string, { soft: number; hard: number }>;
  tmpfs?: Record<string, { size?: string }>;
  platform?: string;
  stopSignal?: string;
  user?: string;
}
export interface Settings {
  platform: string | undefined;
  config: { User?: string; StopSignal?: string };
  host: {
    Memory?: number; NanoCpus?: number; PidsLimit?: number; ShmSize?: number;
    Ulimits?: { Name: string; Soft: number; Hard: number }[];
    Tmpfs?: Marks;
  };
}
interface EndpointBinding { HostIp: string; HostPort: string }
interface WorkloadBody extends SettingsConfig {
  Image: string;
  Labels: Marks;
  Cmd?: string[];
  Entrypoint?: string[];
  Env: string[];
  Healthcheck: Health;
  ExposedPorts: Record<string, object>;
  HostConfig: Attachments & Settings['host'] & {
    NetworkMode: string; PortBindings: Record<string, EndpointBinding[]>; ExtraHosts?: string[];
  };
  WorkingDir?: string;
  NetworkingConfig: { EndpointsConfig: Record<string, { NetworkID: string; Aliases: string[] }> };
}
type SettingsConfig = Settings['config'];
interface BaseIntent { engine: EngineName; name: string }
export interface WorkloadIntent extends BaseIntent {
  kind: 'workload'; platform?: string; mount?: TreeBind; body: WorkloadBody; sealed: string[];
}
interface NetworkIntent extends BaseIntent {
  kind: 'network'; body: { Name: string; Driver: 'bridge'; EnableIPv6: false; Labels: Marks; Options: Marks };
}
interface VolumeIntent extends BaseIntent {
  kind: 'volume'; body: { Name: string; Driver: 'local'; Labels: Marks };
}
export type DockerIntent = WorkloadIntent | NetworkIntent | VolumeIntent;
export interface IntentPlanner {
  planIntent(request: ResourceRequest): DockerIntent;
  checkIntent(intent: DockerIntent): DockerIntent;
}
export interface Publication { target: number; protocol: string; host: string; port: number }
export type ReadEngine = (path: string) => Promise<unknown>;
export interface ApiDialect extends IntentPlanner {
  type: EngineName;
  label: string;
  api: string;
  identify(get: ReadEngine): Promise<string>;
  published?(listed: Publication[], container: unknown): void;
}
export interface Created { id: string; stamp?: string }
export interface Image { id: string; volumes: string[] }
export interface Observation extends Created {
  labels: Marks;
  running?: boolean;
  active?: boolean;
  ports?: unknown;
}
export interface Execution { stdout: string; stderr: string }
export interface Exit extends Execution { code: number }
export interface Attempt { timeoutMs?: number; signal?: AbortSignal }
export interface State { running: boolean; exitCode: number; health?: string | undefined }
export type IdentityRead = 'pinned' | 'fresh';
/** `live` waits for new output. `since` is in seconds. */
export interface FollowRequest { signal: AbortSignal; live: boolean; since?: number }
export interface TerminalSize { rows: number; columns: number }
export interface AttachRequest {
  argv: string[]; env: string[]; tty: boolean; stdin?: Readable | undefined; cwd?: string | undefined; size?: TerminalSize | undefined;
  /** Leaves the command. The engine does not end it. */
  signal: AbortSignal;
}
export interface Attached {
  resize(size: TerminalSize): Promise<void>;
  exit: Promise<number>;
  /** Whether the engine still runs the command. It answers after `exit` has settled, too. */
  running(): Promise<boolean>;
}
export interface DockerApi {
  type: EngineName;
  close(): void;
  identify(read?: IdentityRead): Promise<string>;
  image(reference: string): Promise<Image>;
  images(): Promise<string[]>;
  /** Pulls exactly one digest from its registry, without credentials, and confirms that the engine then holds it. */
  pull(target: PullTarget, options: PullOptions, report: (progress: PullProgress) => void): Promise<void>;
  plan(requests: ResourceRequest[]): Promise<DockerIntent[]>;
  create(intent: DockerIntent): Promise<Created>;
  inspect(kind: ResourceKind, id: string): Promise<Observation | null>;
  find(kind: ResourceKind, labels: Marks): Promise<Observation[]>;
  exec(id: string, expected: Expected, argv: string[], options?: Attempt): Promise<Exit>;
  /** Starts a command in a container with its input and output attached. A terminal joins both output streams as `stdout`. */
  attach(id: string, expected: Expected, request: AttachRequest,
    write: (stream: 'stdout' | 'stderr', chunk: Buffer) => void | Promise<void>): Promise<Attached>;
  logs(id: string, expected: Expected): Promise<string>;
  /** Delivers the exact output of a container as it arrives. Resolves once the container has stopped, and rejects if the stream breaks. */
  follow(id: string, expected: Expected, options: FollowRequest, write: (stream: 'stdout' | 'stderr', chunk: Buffer) => void): Promise<void>;
  state(id: string, expected: Expected): Promise<State | null>;
  /** What a running container uses now, or null when it does not run. */
  usage(id: string, expected: Expected): Promise<Usage | null>;
  start(id: string, expected: Expected): Promise<Publication[]>;
  remove(kind: ResourceKind, id: string, expected: Expected): Promise<void>;
}
