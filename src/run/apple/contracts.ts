import type { Created, DockerApi, DockerIntent, Marks } from '../docker-contracts.ts';
import type { ResourceRequest } from '../runtime-contracts.ts';

/** `container` is the absolute path of Apple's command. */
export interface Settings { container?: string }
/** What tests replace: this machine's platform, the folder for engine sockets, and the waits. */
export interface Limits { platform?: string; home?: string; callMs?: number; bootMs?: number }

/** The virtual machine of one run. Ports are how many loopback ports it reserves when it starts. */
export interface MachineSize { cpus: number; memoryMiB: number; tcp: number; udp: number }
interface Base { engine: 'apple'; name: string }
export interface NetworkIntent extends Base {
  kind: 'network'; labels: Marks; isolation: 'shared-vm'; engineImage: string; machine: MachineSize;
}
/** `request` is what the Docker engine inside the machine is asked. `network` names the machine. */
export interface VolumeIntent extends Base { kind: 'volume'; network: string; request: DockerIntent }
export interface WorkloadIntent extends Base {
  kind: 'workload'; network: string; image: string; request: DockerIntent; sealed: string[];
}
export type AppleIntent = NetworkIntent | VolumeIntent | WorkloadIntent;

/** The Docker adapter's methods, for objects that live inside the virtual machine of their run. */
export interface AppleApi extends Omit<DockerApi, 'type' | 'plan' | 'create' | 'images'> {
  type: 'apple';
  plan(requests: ResourceRequest[]): Promise<AppleIntent[]>;
  create(intent: AppleIntent): Promise<Created>;
}
