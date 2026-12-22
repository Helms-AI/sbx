import type { Data } from '../compose/yaml.ts';

// Shared shapes for both revisions. Ajv enforces version-specific fields and conditional requirements.
export type Text = string;
export type Id = string;
export type EnvKey = string;
export type Ids = Array<Id>;
export type Paths = Array<Text>;
export type Scalar = number | boolean | string;
export type Env = Record<string, Scalar>;
export type Argv = Array<string>;
export type ValueType = 'string' | 'number' | 'boolean' | 'file' | 'port' | 'url';
export type Port = number | string;
export type Condition = 'started' | 'healthy' | 'completedSuccessfully';
export type Needs = Array<Id | { target: Id; condition?: Condition; required?: boolean }>;
export type Build = Text | { context: Text; dockerfile?: Text };
export type Endpoint = {
  bind?: '127.0.0.1' | '::1';
  port: Port;
  protocol?: 'tcp' | 'udp';
  scheme?: 'http' | 'https';
};
export type Mounts = Array<{ source: Id; target: string; readOnly?: boolean; lifecycle?: 'run' | 'persistent'; noCopy?: boolean }>;
export type TemplateId = string;
export type TemplateMounts = Array<{ source: TemplateId; target: string; readOnly?: boolean; lifecycle?: 'run' | 'persistent'; noCopy?: boolean }>;
export type Probe = {
  kind: 'http' | 'tcp' | 'argv';
  url?: Text;
  argv?: Argv;
  timeoutMs?: number;
};
export type Workload = {
  role?: 'long-running' | 'job';
  profiles?: Ids;
  image?: Text;
  build?: Build;
  argv?: Argv;
  cwd?: Text;
  endpoint?: Endpoint;
  needs?: Needs;
  storage?: Mounts;
  probe?: Probe;
  env?: Record<string, Scalar | null>;
};
export type EnvFiles = Record<string, { keys: Array<EnvKey> } | { replace: true }>;
export type Output = {
  type: ValueType;
  from: Text;
  sensitive?: boolean;
};
export type EngineOptions = Record<string, Record<string, Data>>;
export type TreeMount = {
  path: Text;
  target: string;
};
export type InlineRoute = {
  id?: TemplateId;
  listener: Id;
  match: { kind: 'exact' | 'prefix'; path: string };
  stripPrefix?: boolean;
  websocket?: boolean;
};
export type ServiceRoute = InlineRoute | Array<InlineRoute>;
export type InlineCheck = Check & { id?: TemplateId };
export type ServiceCheck = InlineCheck | Record<string, Check>;
export type TemplateService = {
  use?: Id;
  mount?: TreeMount;
  run?: 'native' | 'container' | 'fake' | 'exclude';
  engineOptions?: EngineOptions;
  reason?: Text;
  replacement?: Id;
  argv?: Argv;
  cwd?: Text;
  image?: Text;
  imageSource?: string;
  build?: Build;
  endpoint?: Endpoint;
  needs?: Needs;
  replaceNeeds?: Needs;
  storage?: TemplateMounts;
  probe?: Probe;
  watch?: Paths;
  envFiles?: EnvFiles;
  addEnv?: Env;
  outputs?: Record<string, Output>;
  route?: ServiceRoute;
  check?: ServiceCheck;
};
export type Service = TemplateService & { workload?: Workload };
export type Generate = {
  id: Id;
  bytes: number;
  encoding: 'hex' | 'base64' | 'base64url';
};
export type Rule = {
  services: Id | Ids | { group: Id; workloads: Ids };
  keep?: Array<EnvKey> | Record<string, { default: Scalar }>;
  bind?: Env;
  generate?: Record<string, Generate>;
  drop?: Array<EnvKey>;
  match?: { type: 'number' | 'boolean' | 'string'; origin: 'declared' | 'inherited'; action: 'keep' | 'drop' };
};
export type Profile = {
  services?: Ids | Record<string, Service>;
  jobs?: Ids;
  inputs?: Record<string, Scalar>;
  sourceProfiles?: Ids;
  include?: Ids;
  omit?: Ids;
  routes?: Record<string, Id>;
};
export type Input = {
  type: ValueType;
  default?: Scalar;
  values?: Array<Scalar>;
  sensitive?: boolean;
};
export type SeedLogin = string;
export type SeedRows = number;
export type Seed = {
  database: Id;
  seeder?: string;
  user?: SeedLogin;
  name?: SeedLogin;
  file?: string;
  schemas?: Array<string>;
  seed?: number;
  rows?: SeedRows;
  tables?: Record<string, { skip?: Text; app?: true; rows?: SeedRows }>;
};
export type Job = {
  seed?: Seed;
  argv?: Argv;
  cwd?: Text;
  environment?: Env;
  stage: 'build' | 'beforeReady' | 'afterReady';
  needs?: Needs;
  timeoutMs?: number;
  onFailure?: 'fail' | 'warn';
  enabledBy?: Id;
  inputs?: Paths;
  exclude?: Paths;
  outputs?: Paths;
  consumers?: Ids;
};
export type Tls = 'off' | { cert?: Text; key?: Text; ca?: Text; provider?: { argv: Argv; output: { cert: 'file'; key: 'file'; ca: 'file' } } };
/** How the containers of a run share virtual machines, on an engine that has them. */
export type Isolation = 'shared-vm' | 'vm-per-container';
export type Instance = {
  isolation?: Isolation;
  ttlSeconds?: number;
  maxTtlSeconds?: number;
  expireWhenTreeVanishes?: boolean;
  listeners?: Record<string, { bind?: '127.0.0.1' | '::1'; port?: Port; hostLabel?: string; tls?: Tls }>;
};
export type Route = {
  listener: Id;
  match: { kind: 'exact' | 'prefix'; path: string };
  target?: Id;
  stripPrefix?: boolean;
  websocket?: boolean;
  reject?: number;
};
export type Check = {
  services?: Ids;
  argv?: Argv;
  url?: Text;
  method?: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  status?: number;
  bodyIncludes?: Text;
  environment?: Env;
  timeoutMs?: number;
  authenticated?: boolean;
  mutating?: boolean;
  runner?: string;
};
export type OverlayData = {
  apiVersion?: 'sandbox/v1alpha1' | 'sandbox/v1alpha2';
  source?: { kind: 'compose' | 'overlay' | 'plugin' | 'detected'; path?: Text; reader?: string };
  defaults?: 'compose-local' | 'explicit';
  defaultProfile?: Id;
  templates?: Record<string, TemplateService>;
  services?: Record<string, Service>;
  environment?: Array<Rule>;
  profiles?: Record<string, Profile>;
  inputs?: Record<string, Input>;
  identities?: Record<string, Record<string, never>>;
  jobs?: Record<string, Job>;
  instance?: Instance;
  routes?: Record<string, Route>;
  checks?: Record<string, Check>;
};
