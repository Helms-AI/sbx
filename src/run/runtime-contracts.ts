import type { AppleApi } from './apple/contracts.ts';
import type { DockerApi } from './docker-contracts.ts';
import type { Kubernetes } from './kubernetes/contracts.ts';
import type { ProcessAdapter } from './processes.ts';

export interface Expected { id: string; stamp?: string; labels: Record<string, string> }
interface RequestBase { name: string; marks: Record<string, string> }
/** One workload that the run network will hold. Every one is known before the first starts. */
export interface Member { endpoints: EndpointRequest[]; engineOptions?: object }
/** `members` is sent only to an engine that declares `shared-vm`: it sizes its virtual machine for them. */
export interface NetworkRequest extends RequestBase { kind: 'network'; members?: Member[] }
export interface VolumeRequest extends RequestBase { kind: 'volume'; network?: { id: string } }
export interface EndpointRequest { target: number; protocol: 'tcp' | 'udp'; host: '127.0.0.1'; port: 'auto' | number }
export interface HealthRequest {
  argv: string[]; interval?: number; timeout?: number; startPeriod?: number; startInterval?: number; retries?: number;
}
export interface WorkloadRequest extends RequestBase {
  kind: 'workload';
  image: string;
  argv?: string[];
  entrypoint?: string[];
  env?: Record<string, string>;
  network: { id: string; aliases: string[] };
  mounts?: { volume: string; target: string; readOnly?: boolean; noCopy?: boolean }[];
  mount?: { source: string; target: string };
  endpoints?: EndpointRequest[];
  health?: HealthRequest;
  engineOptions?: object;
}
export type ResourceRequest = NetworkRequest | VolumeRequest | WorkloadRequest;
export interface Intent {
  engine: string;
  kind: ResourceRequest['kind'];
  name: string;
  /** Paths to generated values that must be replaced with digests before journaling. */
  sealed?: string[];
}
interface Opened { type: string; capabilities(): string[] }
export type ContainerRuntime = Opened & (DockerApi | Kubernetes | AppleApi);
export type ProcessRuntime = Opened & ProcessAdapter;
