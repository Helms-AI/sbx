import type { Expected, Intent, ResourceRequest } from '../run/providers.ts';
import type { Fields, LiveObject, Output, Publish, Resource, Settings } from './methods.ts';

interface ExecOptions { readonly signal?: AbortSignal; readonly timeoutMs?: number }
interface Created { id: string; stamp?: string }
interface State { running: boolean; exitCode: number; health?: string }
export interface Runtime {
  type: string;
  capabilities(): string[];
  identify(): Promise<string>;
  image(reference: string): Promise<{ id: string; volumes: string[] }>;
  plan(requests: ResourceRequest[]): Promise<Intent[]>;
  create(intent: Intent): Promise<Created>;
  inspect(kind: Resource, id: string): Promise<LiveObject | null>;
  find(kind: Resource, marks: Fields): Promise<LiveObject[]>;
  start(id: string, expected: Expected): Promise<Publish[]>;
  state(id: string, expected: Expected): Promise<State | null>;
  exec(id: string, expected: Expected, argv: string[], options?: ExecOptions): Promise<Output>;
  logs(id: string, expected: Expected): Promise<string>;
  remove(kind: Resource, id: string, expected: Expected): Promise<void>;
  close(): void;
}
export interface RuntimeFactory {
  plugin?: import('./store.ts').Pin;
  untested?: boolean;
  executables?: readonly string[];
  type: string;
  version?: string;
  workloads: 'container' | 'native';
  capabilities: readonly string[];
  locations?: readonly string[];
  settings?: object;
  engineOptions?: object;
  isolation?: import('../wiring/bindings.ts').VirtualMachines;
  open(options?: Settings, pins?: {executables?: import('../wiring/bindings.ts').Pins}): Runtime | import('../run/providers.ts').ContainerRuntime | import('../run/providers.ts').ProcessRuntime;
}
