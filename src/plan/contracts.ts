import type { Workload as ComposeRow } from '../compose/reader.ts';
import type { SourceLocation } from '../errors.ts';
import type { Inventory } from '../sources/index.ts';
import type { Tree } from '../tree.ts';
import type { Build, Check, EngineOptions, Generate, Isolation, Job, Route, Seed, Tls, ValueType, Input, Endpoint, Mounts, Output, Probe, Scalar, Service } from './overlay.ts';
import type { ProfileSpec, Provenance } from './expand.ts';

export type Locate = (...keys: (string | number)[]) => SourceLocation;
export type Origin = 'compose' | 'overlay' | 'job';
export type Edge = ComposeRow['dependencies'][number] & { effectiveTarget?: string };
export type Variable = Omit<ComposeRow['environment'][number], 'origin'> & {
  origin: ComposeRow['environment'][number]['origin'] | { kind: 'detected' } | { kind: 'env_file'; declaration: SourceLocation };
};
type SourceMount = (Mounts[number] & { kind: 'volume'; location: SourceLocation }) |
  (ComposeRow['storage'][number] & { lifecycle?: 'persistent' | 'run' });
export interface SourceRow extends Omit<ComposeRow, 'role' | 'environment' | 'build' | 'health' | 'storage' | 'environmentFiles'> {
  role: 'long-running' | 'job';
  environment: Variable[];
  environmentFiles: (Omit<ComposeRow['environmentFiles'][number], 'coverage'> & {
    coverage: 'unresolved' | 'keys' | 'replaced'; decision?: SourceLocation; keys?: string[];
  })[];
  build?: Build;
  health?: Probe | NonNullable<ComposeRow['health']>;
  storage: SourceMount[];
  cwd?: string;
}
export interface PlanInventory {
  version: 1;
  tree: Tree;
  source: Inventory['source'] | { kind: 'detected'; path?: string };
  workloads: SourceRow[];
  storage: Inventory['storage'];
}
interface ProfileFields {
  sourceProfiles: string[];
  include: string[];
  omit: string[];
  routes?: Record<string, string>;
  inputs?: Record<string, Scalar>;
}
export type Profile = ProfileFields & (
  { positive?: false; name?: string } |
  (ProfileSpec & { positive: true; activeIds: Set<string> | null; provenance: Map<string, Provenance> | null })
);
export interface Profiles { selected: Profile; profiles: Map<string | null, Profile> }
type Target = Extract<ComposeRow['ports'][number], { target: unknown }>['target'];
interface Publication {
  target: Target; protocol: string; bind: string; published: 'auto'; location: SourceLocation;
  name?: string | undefined; appProtocol?: string | undefined;
}
type Binding = Omit<Mounts[number], 'lifecycle'> & { kind: 'volume'; location: SourceLocation } &
  ({ lifetime: 'run' } | { lifetime: 'persistent'; noCopy: true });
export interface Classification {
  id: string;
  role: SourceRow['role'];
  run: Service['run'] | 'seed';
  location: SourceLocation;
  rule: { priority: 'exact' | 'default'; name?: string; location: SourceLocation } | undefined;
  dependencies: Edge[];
  ports: Publication[];
  storage: Binding[];
  environment: Decision[];
  replaced: {field: string; location: SourceLocation}[];
  reason: string | undefined;
  replacement: string | undefined;
  locations: (field: string, ...keys: (string | number)[]) => SourceLocation;
  origin: Origin;
  outputs?: Record<string, Output>;
  argvForm?: 'compose' | 'argv';
  argv?: SourceRow['command'];
  entrypoint?: SourceRow['entrypoint'];
  probe?: SourceRow['health'];
  endpoint?: Endpoint;
  cwd?: string;
  watch?: string[];
  image?: string;
  imageSource?: {source: string; version?: string; sha256?: string; capability?: string;
    context?: {sha256: string; files: number; bytes: number}};
  build?: Build | {context: string; dockerfile: string | undefined};
  mount?: { kind: 'tree'; path: string; target: string; readOnly: true; location: SourceLocation };
}

export interface Issue {
  code: 'UNCOVERED_WORKLOAD' | 'UNCOVERED_ENV_FILE' | 'UNCOVERED_ENVIRONMENT';
  workload: string; active: boolean; location: SourceLocation; message: string;
  key?: string; origin?: Variable['origin'];
}
export interface RuleSource {
  priority: 'exact' | 'group' | 'default';
  location: SourceLocation;
  group?: string | undefined;
  name?: string;
}
export interface Decision {
  key: string; action: 'keep' | 'bind' | 'generate' | 'drop'; location: SourceLocation;
  origin: Variable['origin'] | {kind: 'overlay' | 'recipe'}; rule: RuleSource;
  value?: Value | Generated;
}
type Health = Exclude<SourceRow['health'], Probe | undefined> & { kind?: never; argv?: never; url?: never; timeoutMs?: never };
export interface Work extends Omit<Classification, 'endpoint' | 'probe'> {
  endpoint?: Omit<Endpoint, 'port'> & {port: Endpoint['port'] | Value};
  probe?: Health | (Omit<Probe, 'url' | 'argv'> & { url?: string | Value; argv?: string[] | Value[]; disabled?: never; test?: never }) | undefined;
  argvData?: Value[] | undefined;
  outputValues?: Record<string, { value: Extract<Value, {kind: 'reference'}>; sensitive: boolean; location: SourceLocation }>;
  stage?: Job['stage'];
  engineOptions?: EngineOptions;
  networkAliases?: string[];
  selection?: Provenance;
  references: Edge[]; active: boolean; recipe?: string;
}
export type ResolvedInput = Omit<Input, 'default'> & {
  values: Scalar[]; default: Scalar | undefined; value?: Scalar; location: SourceLocation;
};
type Phase = 'generated' | 'secret' | 'identity' | 'input' | 'environment' | 'fixture' | 'listener' |
  'output' | 'containerEndpoint' | 'hostEndpoint';
export type Primitive = 'boolean' | 'string' | 'number';
export interface Reference {
  path: string; namespace: string; target: string | undefined; field: string;
  phase: Phase; type: Primitive; domain: ValueType;
}
export type Generated = Generate & { kind: 'generated'; type: 'string'; domain?: never };
export interface Literal { kind: 'literal'; value: Scalar; type: Primitive; domain?: ValueType | undefined }
export type Value = Literal | ({kind: 'reference'} & Reference) |
  {kind: 'template'; type: 'string'; domain: ValueType | undefined; parts: (Reference | string)[]};

export type PlannedJob = Pick<Job, 'stage' | 'inputs' | 'outputs' | 'exclude'> & {
  id: string; status: 'inactive' | 'skipped' | 'conditional' | 'planned'; enabledBy: Job['enabledBy'];
  timeoutMs: Job['timeoutMs']; onFailure: NonNullable<Job['onFailure']>; consumers: Job['consumers'];
  seed: (Seed & Required<Pick<Seed, 'schemas' | 'seed' | 'rows' | 'tables' | 'seeder'>>) | undefined;
};
export interface Listener {
  id: string; location: SourceLocation; bind: string; port: string | number | Value; hostLabel?: string;
  tls: Tls | {provider: {argv: Value[]; output: {cert: 'file'; key: 'file'; ca: 'file'}}};
}
export type PlannedRoute = Omit<Route, 'target'> & {id: string; location: SourceLocation; target: string | undefined};
export type PlannedCheck = Omit<Check, 'services' | 'url' | 'argv' | 'environment'> & {
  id: string; location: SourceLocation; references: Edge[]; url: Value | undefined;
  argv: Value[] | undefined; environment: Record<string, Value>;
};
export interface Warning {code: 'ENGINE_OPTIONS_IGNORED'; workload: string; engine: string; location: SourceLocation; message: string}

export type Workload = Omit<Work, 'locations'>;
export type ContainerScope = Pick<Workload, 'id' | 'ports' | 'storage' | 'mount' | 'imageSource'> & {
  image: Work['image']; build: Work['build']; networkAliases: Work['networkAliases'];
};
interface NativeScope {
  id: string; cwd: Work['cwd']; executable: string; endpoint: Work['endpoint']; watch: Work['watch'];
}
export interface Capabilities {
  network: {kind: 'private'; lifetime: 'run'; isolation?: Isolation} | null;
  containers: ContainerScope[];
  native: NativeScope[];
  listeners: Listener[];
  routes: PlannedRoute[];
  jobs: PlannedJob[];
  probes: {id: string; probe: NonNullable<Work['probe']>}[];
  checks: {id: string; executable: Scalar | undefined; url: Value | undefined; authenticated: boolean | undefined; mutating: boolean | undefined}[];
}
export interface Draft {
  inventory: PlanInventory;
  defaults: 'explicit' | 'compose-local';
  issues: Issue[];
}
export interface Compiled extends Draft {
  version: 1;
  valid: true;
  overlay: string | null;
  frontend?: import('../frontends/contracts.ts').Source;
  profile: ProfileFields & { name: string | null; defaultProfile?: string; services?: string[] | null; jobs?: string[] };
  workloads: Workload[];
  inputs: Record<string, ResolvedInput>;
  instance: { isolation?: Isolation; ttlSeconds: number | undefined; maxTtlSeconds?: number; expireWhenTreeVanishes: boolean | undefined; listeners: Listener[] };
  routes: PlannedRoute[];
  checks: PlannedCheck[];
  jobs: PlannedJob[];
  identities?: string[];
  warnings?: Warning[];
  plugins?: (import('../plugins/store.ts').Pin & {kind?: string})[];
}
export interface Plan extends Compiled { capabilities: Capabilities }
