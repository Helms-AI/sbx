import type { Created, DockerApi, DockerIntent, Marks } from '../docker-contracts.ts';
import type { Isolation } from '../../plan/overlay.ts';
import type { ResourceRequest } from '../runtime-contracts.ts';

/** `container` is the absolute path of Apple's command. */
export interface Settings { container?: string }
/** What tests replace: this machine's platform, the folder for engine sockets, and the waits. */
export interface Limits { platform?: string; home?: string; callMs?: number; bootMs?: number }

/** One virtual machine. Ports are how many loopback ports it reserves when it starts. */
export interface MachineSize { cpus: number; memoryMiB: number; tcp: number; udp: number }
interface Base { engine: 'apple'; name: string }
export interface NetworkIntent extends Base {
  kind: 'network'; labels: Marks; isolation: Isolation; engineImage: string;
  /** One for the whole run, or one for each workload in the order of the plan. */
  machines: MachineSize[];
}
/** `request` is what the Docker engine inside `machine` is asked. */
export interface VolumeIntent extends Base { kind: 'volume'; machine: string; request: DockerIntent }
export interface WorkloadIntent extends Base {
  kind: 'workload'; machine: string; image: string; request: DockerIntent; sealed: string[];
  /** The machines of the other workloads, and what this one calls them. Their addresses are looked up when it is created. */
  peers: { machine: string; aliases: string[] }[];
}
export type AppleIntent = NetworkIntent | VolumeIntent | WorkloadIntent;

/** The Docker adapter's methods, for objects that live inside the virtual machine of their run. */
export interface AppleApi extends Omit<DockerApi, 'type' | 'plan' | 'create' | 'images'> {
  type: 'apple';
  plan(requests: ResourceRequest[]): Promise<AppleIntent[]>;
  create(intent: AppleIntent): Promise<Created>;
}
