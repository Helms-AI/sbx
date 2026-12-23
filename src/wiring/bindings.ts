import type { SourceLocation } from '../errors.ts';
import type { Catalog } from '../providers/registry.ts';
import type { RuntimeFactory } from '../plugins/runtime-port.ts';
import type { EvidenceFactory } from '../plugins/runtime.ts';
import type { Settings as Options } from '../plugins/methods.ts';
import type { Pin } from '../plugins/store.ts';
import type { Isolation } from '../plan/overlay.ts';
import type { Layer, Machine, Settings } from './contracts.ts';

export type Port = 'runtime' | 'processes';
export type Slot = Port | 'evidence';
export type Origin = Layer | 'flag' | 'profile' | 'builtin';
export interface Source extends Partial<SourceLocation> {
  layer: Origin;
  within?: Layer;
  profile?: string;
  flag?: string;
}
export interface NamedProvider { type: string; plugin?: Pin; untested?: boolean }
interface Flag { type: string; options: Options; flag: string }
export type Flags = Partial<Record<Slot, Flag>>;
export interface Instance { name: string; type: string; options: Options; source: Source }
type Binding = string | { readonly type: string };
export interface Candidate { binding: Binding; source: Source }
export interface WiringOptions extends Machine {
  readonly tree?: string | undefined;
  readonly profile?: string | undefined;
  readonly flags?: Flags;
  readonly pluginStore?: string | undefined;
  readonly registry?: Catalog<RuntimeFactory> & { snapshot?(): Catalog<RuntimeFactory> };
  readonly repo?: boolean;
}
export interface Wiring {
  root: string;
  profile: string | null;
  flags: Flags;
  registry: Catalog<RuntimeFactory>;
  evidence: Catalog<EvidenceFactory>;
  settings: Settings;
  instances: ReadonlyMap<string, Instance>;
}
export interface BoundPort extends Candidate {
  port: Port;
  instance: Instance;
  located: boolean;
  capabilities: string[];
  supported?: boolean;
  overridden: Origin[];
}
export interface Evidence extends Candidate {
  port: 'evidence';
  type: string;
  provider: EvidenceFactory;
  overridden: Origin[];
}
/** For an engine that runs containers in virtual machines: how they share them when a plan says nothing, and the engine image each one starts from. */
export interface VirtualMachines { defaultMode: Isolation; engineImage: string }
export type Pins = Record<string, { path: string; sha256: string }>;
export interface RuntimeRecord { instance: string; type: string; version: string | null; options: Options; executables?: Pins; isolation?: VirtualMachines }
export type Records = Record<Port, RuntimeRecord>;
interface CapabilityBinding {
  instance: Pick<Instance, 'name' | 'type'>;
  capabilities: string[];
}
export type CapabilityBindings = Record<Port, CapabilityBinding>;
export type Bindings = Record<Port, BoundPort>;
export type Opened = ReturnType<RuntimeFactory['open']> | undefined;
export type Engine = Exclude<Opened, import('../run/runtime-contracts.ts').ProcessRuntime>;
export type Processes = import('../run/runtime-contracts.ts').ProcessRuntime | undefined;
export type Listener = ReturnType<EvidenceFactory['open']>;
export interface Bound extends Bindings {
  evidence: Evidence;
  wiring: Wiring;
  plugins: (Pin & { port: Slot })[];
  records: Records;
  open(port: 'runtime'): Engine;
  open(port: 'processes'): Processes;
  open(port: 'evidence'): Listener;
  open(port: Slot): Opened | ReturnType<EvidenceFactory['open']>;
}
interface Workload { id: string; location?: SourceLocation }
interface Container extends Workload {
  ports?: readonly {protocol?: string}[];
  storage?: readonly {lifetime?: string}[];
  mount?: object;
}
export interface CapabilityPlan {
  workloads?: readonly Workload[];
  capabilities?: {
    network?: { isolation?: Isolation } | null;
    containers?: readonly Container[];
    native?: readonly Workload[];
    probes?: readonly (Workload & {probe?: {disabled?: boolean | string; kind?: string}})[];
    jobs?: readonly (Workload & {seed?: object | undefined})[];
  };
}
