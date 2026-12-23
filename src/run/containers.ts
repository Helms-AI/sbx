import type { SourceLocation } from '../errors.ts';
import type { Plan, Workload } from '../plan/contracts.ts';
import type { Run } from './controller.ts';
import type { Publication } from './docker-contracts.ts';
import type { EndpointRequest, HealthRequest, Member, Place, WorkloadRequest } from './runtime-contracts.ts';
import type { Isolation } from '../plan/overlay.ts';
import type { forwarders } from './forwards.ts';
import type { Values } from './values.ts';

type Mount = NonNullable<WorkloadRequest['mount']>;
type Forwarders = ReturnType<typeof forwarders>;
type Opened = Awaited<ReturnType<Forwarders['open']>>;
interface Image { id: string; volumes: readonly string[] }
export interface Engine { type: string; capabilities?(): readonly string[]; image(reference: string): Promise<Image> }
interface Source { type: string; resolve(reference: string, engine: Engine): Promise<Image> }
interface Started { id: string; publications: Publication[]; forwards?: Opened }
export interface Launcher {
  prepare(workloads: Workload[]): Promise<void>;
  start(workload: Workload, health?: HealthRequest): Promise<Started>;
  restore(id: string, opened: Opened): Promise<void>;
}
interface Containers { publications: (Publication & {workload: string})[] }
type Port = Workload['ports'][number];
function publication({target, protocol, bind, published, location}: Port): EndpointRequest {
  if (typeof target !== 'number' || !Number.isInteger(target) || target < 1 || target > 65535 ||
      (protocol !== 'tcp' && protocol !== 'udp') || bind !== '127.0.0.1' || published !== 'auto') {
    unsupported('Use distinct fixed target ports with automatic 127.0.0.1 publications.', location);
  }
  return {target, protocol, host: bind, port: published};
}
import { lstat, realpath } from 'node:fs/promises';
import { posix } from 'node:path';
import { imageSource } from '../images/index.ts';
import { RunError } from './errors.ts';
import { supports } from './providers.ts';
import { runtimeValues, unsupported } from './values.ts';

function command(raw: Workload['argv'], location: SourceLocation): string[] | undefined {
  if (raw == null) return undefined;
  if (!Array.isArray(raw) || raw.some((arg) => typeof arg !== 'string' || arg.includes('\0'))) {
    unsupported('Use an explicit command and entrypoint argv list.', location);
  }
  return raw;
}

function checkStorage(workload: Workload, engine?: Engine): void {
  const retained = workload.storage?.find(({ lifetime }) => lifetime === 'persistent');
  if (retained && (!engine || !supports(engine, 'persistent-volumes'))) {
    throw new RunError('PROVIDER_CAPABILITY', 'This runtime cannot provide persistent-volumes.', { location: retained.location });
  }
}

export function validateContainer(workload: Workload, engine?: Engine): void {
  checkStorage(workload, engine);
  if (workload.build && !imageSource().capabilities.includes('build')) {
    unsupported('Container images must already be loaded in the accepted local engine.', workload.location);
  }
  const keyOf = ({ target, protocol }: Port) => `${target}/${protocol}`;
  const distinct = new Set(workload.ports.map(keyOf));
  if (workload.ports.some(({ target, protocol, bind, published }) => typeof target !== 'number' || !Number.isInteger(target) ||
      !['tcp', 'udp'].includes(protocol) || bind !== '127.0.0.1' || published !== 'auto' ||
      target < 1 || target > 65535) || distinct.size !== workload.ports.length) {
    unsupported('Use distinct fixed target ports with automatic 127.0.0.1 publications.', workload.location);
  }
  command(workload.argvData ? undefined : workload.argv, workload.location);
  command(workload.entrypoint, workload.location);
}

// Checked again at the last moment: the granted directory must still be a real directory at its own path.
async function treeMount(workload: Workload, mounts: ReadonlyMap<string, Mount> | undefined, engine: Engine): Promise<Mount | undefined> {
  if (!workload.mount) return undefined;
  const mount = mounts?.get(workload.id);
  const { location } = workload;
  if (!mount) throw new RunError('TRUST_MOUNT', 'The mount capability is outside the approved grant.', { location });
  // An engine, built in or a plug-in, is sent a host path only if it declared that it takes one.
  if (!engine.capabilities?.().includes('mount')) unsupported('This engine cannot mount a directory of the tree.', location);
  const real = await realpath(mount.source).catch(() => null);
  if (real !== mount.source || !(await lstat(real)).isDirectory()) {
    throw new RunError('TRUST_MOUNT', 'The mounted directory changed after it was approved.', { location });
  }
  return { source: mount.source, target: mount.target };
}

// `granted` holds the tree mounts the grant approved, by workload. Without it no host path is ever sent.
// `forwards` opens the endpoints of an engine that declares `forward` in place of `publish`. See ./forwards.ts.
// `sourceFor(workload)` may name another source for one workload, such as an image plug-in.
// `isolation` is how the plan spreads containers over virtual machines, if it says so.
export function containerLauncher(run: Run, engine: Engine, values: Values, source: Source = imageSource(),
  granted?: ReadonlyMap<string, Mount>, forwards?: Forwarders,
  sourceFor: (workload: Workload) => Promise<Source | undefined> | Source | undefined = () => undefined,
  isolation?: Isolation): Launcher {
  const images = new Map<string, Image>();
  const keyOf = ({ image, imageSource: from }: Workload) => JSON.stringify([from?.source ?? source.type, image]);
  const named = new Map<string, string>();
  const forwarded = supports(engine, 'forward') && !supports(engine, 'publish');
  let network: string | undefined;
  // An engine with scoped volumes keeps each volume inside the run network, so the request names it.
  const scoped = supports(engine, 'scoped-volumes');
  // An engine sizes its virtual machines before the first container starts, so it is told every workload up front.
  const members: Member[] = [];
  const names = new Map<string, string[]>();
  // Where a workload runs. With a machine for each container, that is its place among the members.
  const place = (workload: Workload, network: string): Place =>
    ({ id: network, ...(isolation === 'vm-per-container' && { machine: [...names.keys()].indexOf(workload.id) }) });
  const volume = (logical: string, workload: Workload, network: string) =>
    run.create('volume', logical, scoped ? { network: place(workload, network) } : undefined);
  return {
    // Restarts any forwarder of a workload that has exited.
    restore(id, opened) {
      if (!forwards) throw new RunError('ENGINE_PUBLICATION', 'No forwarder is available.');
      return forwards.restore(id, opened);
    },
    async prepare(workloads) {
      if (!workloads.length) return;
      try {
        await run.pinEngine();
      } catch (error) {
        if (error instanceof RunError) error.step ??= 'engine';
        throw error;
      }
      if (supports(engine, isolation ?? 'shared-vm')) {
        for (const { id, networkAliases = [] } of workloads) names.set(id, [id, ...networkAliases]);
        members.push(...workloads.map(({ ports, engineOptions }) => {
          const options = engineOptions?.[engine.type];
          return { endpoints: ports.map(publication), ...(options && { engineOptions: options }) };
        }));
      }
      for (const workload of workloads) {
        const { id, image } = workload;
        if (images.has(keyOf(workload))) continue;
        try {
          if (!image) unsupported('A container needs an image.', workload.location);
          images.set(keyOf(workload), await (await sourceFor(workload) ?? source).resolve(image, engine));
        } catch (error) {
          if (error instanceof RunError) error.step ??= id;
          throw error;
        }
      }
    },
    // Asks the engine for neutral resources: the run's private network, run volumes, then the workload
    // with its endpoints. The engine turns each into its own objects.
    async start(workload, health) {
      checkStorage(workload, engine);
      const argv = values.argv(workload.argvData, workload) ?? command(workload.argv, workload.location);
      const entrypoint = command(workload.entrypoint, workload.location);
      const image = images.get(keyOf(workload));
      if (!image) throw new RunError('IMAGE_NOT_LOCAL', 'The workload image has not been resolved.');
      network ??= await run.create('network', 'private', members.length ? { ...(isolation && { isolation }), members } : undefined);
      const mounts: NonNullable<WorkloadRequest['mounts']> = [];
      for (const { lifetime, source, target, readOnly, noCopy } of workload.storage) {
        if (lifetime === 'persistent') {
          const retained = await run.attachVolume(workload.id, source, target, readOnly ?? false);
          mounts.push({ volume: retained, target, ...(readOnly !== undefined && {readOnly}), noCopy: true });
          continue;
        }
        const id = named.get(source) ?? await volume(source, workload, network);
        named.set(source, id);
        mounts.push({ volume: id, target, ...(readOnly !== undefined && {readOnly}), ...(noCopy !== undefined && {noCopy}) });
      }
      for (const target of image.volumes) {
        if (!target.startsWith('/') || target === '/' || posix.normalize(target) !== target ||
            target.endsWith('/') || /[\x00-\x1f]/.test(target)) {
          unsupported('The image declares an unsupported volume target.', workload.location);
        }
        if (!mounts.some((mount) => mount.target === target)) {
          mounts.push({ volume: await volume(workload.id + ':' + target, workload, network), target });
        }
      }
      const mount = await treeMount(workload, granted, engine);
      const endpoints = workload.ports.map(publication);
      const engineOptions = workload.engineOptions?.[engine.type];
      const peers = isolation === 'vm-per-container' && [...names].flatMap(([other, aliases], machine) => (other === workload.id ? [] : [{ machine, aliases }]));
      const id = await run.create('container', workload.id, {
        image: image.id, ...(argv && {argv}), ...(entrypoint && {entrypoint}), env: values.environment(workload),
        network: { ...place(workload, network), aliases: [workload.id, ...(workload.networkAliases ?? [])], ...(peers && { peers }) }, mounts,
        ...(mount && {mount}), endpoints, ...(health && {health}), ...(engineOptions && {engineOptions}),
      });
      const started = await run.startContainer(id);
      if (forwarded && workload.ports.length && !forwards) {
        throw new RunError('ENGINE_PUBLICATION', 'This engine needs sbx to forward its endpoints. This entry point cannot.');
      }
      // The engine published nothing. sbx opens each endpoint itself, on a loopback port it picks.
      const opened = forwarded && workload.ports.length ? await forwards?.open(id, endpoints) : undefined;
      const actual = opened?.map(({ target, protocol, host, port }) => ({ target, protocol, host, port })) ?? started;
      if (actual.length !== workload.ports.length || workload.ports.some(({ target, protocol }) =>
        actual.filter((binding) => binding.host === '127.0.0.1' && binding.target === target &&
          binding.protocol === protocol && Number.isInteger(binding.port) &&
          binding.port > 0 && binding.port <= 65535).length !== 1)) {
        throw new RunError('ENGINE_PUBLICATION', 'The engine did not report exactly the requested loopback publications.');
      }
      return { id, publications: actual, ...(opened && { forwards: opened }) };
    },
  };
}

// Compatibility entry point for clients of the original container supervisor.
export async function launchContainers(plan: Plan, run: Run, engine: Engine): Promise<Containers> {
  const workloads = new Map(plan.workloads.filter(({ active, run }) => active && run && ['native', 'container'].includes(run))
    .map((workload) => [workload.id, workload]));
  const skipped = new Set(plan.jobs.filter(({ status }) => status === 'skipped').map(({ id }) => id));
  const ordered: Workload[] = [];
  const queued = new Set(skipped);
  function add(workload: Workload): void {
    if (queued.has(workload.id)) return;
    queued.add(workload.id);
    if (workload.run !== 'container' || workload.role !== 'long-running') {
      unsupported('This entry point starts only long-running containers.', workload.location);
    }
    validateContainer(workload, engine);
    for (const edge of [...workload.dependencies, ...workload.references]) {
      const target = workloads.get(edge.effectiveTarget ?? edge.target);
      if (target && !skipped.has(target.id)) {
        if (edge.condition !== 'started') unsupported('This entry point supports started dependencies.', edge.location);
        add(target);
      }
    }
    ordered.push(workload);
  }
  workloads.forEach(add);
  if (plan.instance.listeners.length) unsupported('Listeners require a gateway supervisor.', plan.instance.listeners[0]?.location);
  const isolation = plan.capabilities.network?.isolation;
  if (isolation && !supports(engine, isolation)) {
    throw new RunError('PROVIDER_CAPABILITY', `The ${engine.type} engine cannot provide "${isolation}", which this plan asks for.`);
  }
  const executor = containerLauncher(run, engine, runtimeValues(plan, workloads, new Map()), undefined, undefined, undefined, undefined, isolation);
  await executor.prepare(ordered);
  const publications = [];
  for (const workload of ordered) {
    const started = await executor.start(workload);
    publications.push(...started.publications.map((port) => ({ workload: workload.id, ...port })));
  }
  return { publications };
}
