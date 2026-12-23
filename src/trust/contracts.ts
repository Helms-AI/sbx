import type { SourceLocation } from '../errors.ts';
import type { Plan } from '../plan/contracts.ts';
import type { Options } from '../plugins/provider.ts';
import type { Bound, Records, RuntimeRecord } from '../wiring/bindings.ts';
import type { Checkout, Executable, Identity } from './identity.ts';
import type { Tree } from '../tree.ts';

export interface Authority {
  grantStore: string;
  launcher?: string | undefined;
  linkedRoots?: readonly string[] | undefined;
  executableDirs?: readonly string[] | undefined;
  pluginStore?: string | undefined;
  providers?: Records;
  plugins?: Bound['plugins'];
}
export interface Launcher extends Executable { packageSha256: string; node: Executable & {version: string} }
export const kinds = ['persistentVolume', 'frontend', 'seed', 'image', 'mount', 'build', 'path', 'input',
  'executable', 'plugin', 'network', 'alias', 'publication', 'endpoint', 'listener', 'route',
  'engineOptions', 'imageSource', 'secret', 'command', 'lifetime', 'identity', 'job', 'probe',
  'check', 'environment', 'output', 'exec'] as const;
export type Kind = typeof kinds[number];
export type ScopeField = string | number | boolean | null | undefined | readonly ScopeField[] | Scope;
export interface Scope { readonly [key: string]: ScopeField }
export interface Capability<K extends Kind = Kind, S extends Scope = Scope> {
  kind: K; id: string | null; scope: S; detail?: string;
}
export interface Request { capability: Capability; location?: SourceLocation | undefined }
export interface Mount { id: string; source: string; target: string }
export type ProviderPins = Record<string, Pick<RuntimeRecord, 'type' | 'version' | 'executables'>>;
export type Providers = Partial<Records>;
export interface Policy {
  version: 1; family: Checkout; store: Identity; launcher: Launcher;
  linkedRoots: Identity[]; executableDirs: string[]; capabilities: Capability[]; providers?: ProviderPins;
}
// A read grant can only be compared against a live launcher. It cannot supply executable paths.
interface StoredPolicy extends Omit<Policy, 'launcher'> {launcher: {path: string}}
export interface Grant { grantId: string; policy: StoredPolicy }
export interface Initial { tree: Tree; family: Checkout; store: Identity }
export interface Prepared { tree: Tree; store: Identity; policy: Policy; providers: Providers; reviewId: string }
interface TrustReport { version: 1; tree: string }
/** A bound provider as a person reviews it. `isolation` says how this plan's containers share virtual machines. */
export interface ReviewedProvider extends Omit<RuntimeRecord, 'options' | 'isolation'> { isolation?: { mode: string; engineImage: string } }
export interface Review extends TrustReport, Pick<Policy, 'family' | 'launcher' | 'linkedRoots' | 'executableDirs' | 'capabilities'> {
  /** Names the checkout family in a signed approval. */
  project: string;
  reviewId: string; grantStore: string; frontend?: Scope;
  providers: Record<string, ReviewedProvider>;
}
interface Receipt extends TrustReport { grantId: string }
export interface Enrollment extends Receipt { enrolled: true; /** The app whose signature approved it. */ approvedBy?: { name: string; fingerprint: string } }
export interface Revocation extends Receipt { revoked: true }
export interface Approval extends Receipt { approved: true; capabilities: Capability[] }
export interface ApprovedPlan {
  plan: Plan; executables: (Executable & {id: string; phase: string})[]; mounts: Mount[];
  report: Approval; plugins: Options; imageGrants: Capability[];
}
