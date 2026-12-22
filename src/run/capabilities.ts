import type { CapabilityPlan } from '../wiring/bindings.ts';

interface Requirement { capability: string; alternatives?: string[] }
interface Need extends Requirement { workload: string }
type Available = (capability: string) => boolean;

/** What a compiled plan asks of its container engine, with the first workload that needs each item. */
export function requiredCapabilities(plan: CapabilityPlan): Need[] {
  const needs = new Map<string, string>();
  const need = (capability: string, workload: string) => { if (!needs.has(capability)) needs.set(capability, workload); };
  const containers = plan.capabilities?.containers ?? [];
  // A forwarder carries TCP only. Any other endpoint needs an engine that publishes.
  const direct = containers.find(({ ports }) => ports?.some(({ protocol }) => (protocol ?? 'tcp') !== 'tcp'));
  for (const { id, ports, storage, mount } of containers) {
    need('containers', id);
    need('networks', id);
    need('images', id);
    if (ports?.length) need('publish', direct?.id ?? id);
    if (storage?.length) need('volumes', id);
    if (storage?.some(({ lifetime }) => lifetime === 'persistent')) need('persistent-volumes', id);
    if (mount) need('mount', id);
  }
  // A plan may say how its containers share virtual machines. An engine without them cannot keep that promise.
  const isolation = plan.capabilities?.network?.isolation;
  if (isolation && containers[0]) need(isolation, containers[0].id);
  for (const { id, probe } of plan.capabilities?.probes ?? []) {
    if (containers.some((container) => container.id === id) && !probe?.disabled) need('state', id);
  }
  for (const job of plan.capabilities?.jobs ?? []) if (job.seed) need('exec', job.id);
  return [...needs].map(([capability, workload]) => ({
    capability, workload, ...(capability === 'publish' && !direct && { alternatives: ['forward'] }),
  }));
}

/** Whether `has` covers one need, by the capability itself or by one that stands in for it. */
export const meets = ({ capability, alternatives = [] }: Requirement, has: Available): boolean => [capability, ...alternatives].some(has);

/** The v1 retention journal depends on Docker's exact volume identity and no-copy mounts. */
export function permitsCapability(type: string | undefined, capabilities: readonly string[], capability: string): boolean {
  return (capability !== 'persistent-volumes' || type === 'docker') && capabilities.includes(capability);
}
