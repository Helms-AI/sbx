import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import type { Created, Expected, Image, Marks, Observation, Publication, ResourceKind } from '../docker-contracts.ts';
import { RunError } from '../errors.ts';
import { field } from '../field.ts';
import type { Pin } from '../program.ts';
import type { PullTarget } from '../pull-stream.ts';
import { at, inspectOne, openCommand, unexpected } from './command.ts';
import type { AppleApi, AppleIntent, Limits, NetworkIntent, Settings, VolumeIntent, WorkloadIntent } from './contracts.ts';
import { archiveId, loadArchive } from './images.ts';
import { checkIntent, engineImage, formatImage, isNetwork, machineName, networkOf, parseId, parseImage, planIntent, resolved } from './intents.ts';
import { connect, listMachines, marksOf, removeMachines, sameMarks, startMachines, type Machine } from './machine.ts';

export { appleEngineOptions } from './intents.ts';

/** The oldest version of Apple's command that the conformance suite has passed on. */
export const appleFloor = Object.freeze<[number, number]>([1, 8]);

export const appleCapabilities = Object.freeze(['containers', 'networks', 'volumes', 'scoped-volumes', 'images', 'publish', 'exec', 'state',
  'logs', 'find', 'shared-vm', 'vm-per-container']);
export const appleSettings = Object.freeze({
  type: 'object', additionalProperties: false, properties: { container: { type: 'string', pattern: '^/[^\\u0000]*$' } },
});

const mismatch = (message = 'Ownership of the run network changed before mutation.') => new RunError('OWNERSHIP_MISMATCH', message);
const refused = (error: unknown) => (error instanceof Error ? Object.assign(error, { refused: true }) : error);
const gone = (error: unknown) => error instanceof RunError && error.code === 'ENGINE_UNAVAILABLE';

/**
 * Apple's `container` as a runtime. The run network is an Apple network and its virtual machines, all with the same
 * marks: one for the run, or one for each workload. Volumes and workloads live in the Docker engine inside a
 * machine, so their IDs name it.
 * `pin` is the program that the grant or the journal recorded.
 */
export function appleBackend(options: Settings = {}, pin?: Pin, limits: Limits = {}): AppleApi {
  const command = openCommand(options, pin, limits);
  const { platform = `${process.platform}/${process.arch}` } = limits;
  const machines = new Map<string, Machine>();
  // The ports inside each machine that a container holds, by machine and container. It outlives a connection.
  const held = new Map<string, Map<string, string[]>>();
  let identity: string | undefined;
  let engineHeld = false;

  function drop(name: string): void {
    machines.get(name)?.engine.close();
    machines.delete(name);
  }

  async function network(id: string): Promise<Observation | null> {
    if (!isNetwork(id)) throw mismatch('An exact recorded network name is required.');
    return observation(await inspectOne(command, ['network', 'inspect', id]));
  }
  function observation(found: unknown): Observation | null {
    if (found === null) return null;
    const [id, stamp] = [field(found, 'id'), at(found, 'configuration', 'creationDate')];
    if (typeof id !== 'string' || typeof stamp !== 'string' || !stamp) throw unexpected();
    return { id, stamp, labels: marksOf(found) };
  }

  // A machine, or null when it or its run network is gone. A machine that has stopped took its objects with it.
  async function reach(name: string): Promise<Machine | null> {
    const kept = machines.get(name);
    if (kept) return kept;
    const owner = await network(networkOf(name));
    const opened = owner && await connect(command, name, owner.labels, limits);
    if (opened) machines.set(name, opened);
    return opened;
  }

  // A read may be asked again: the machine may have ended since the last one.
  async function ask<T>(name: string, read: (machine: Machine) => Promise<T>): Promise<T | null> {
    for (let again = true; ; again = false) {
      const machine = await reach(name);
      if (!machine) return null;
      try {
        return await read(machine);
      } catch (error) {
        if (gone(error)) drop(name);
        if (!gone(error) || !again) throw error;
      }
    }
  }
  // A change is sent once.
  async function tell<T>(name: string, change: (machine: Machine) => Promise<T>): Promise<T> {
    const machine = await reach(name);
    if (!machine) throw refused(mismatch('The virtual machine is gone.'));
    try {
      return await change(machine);
    } catch (error) {
      if (gone(error)) drop(name);
      throw error;
    }
  }

  const innerOf = (id: string, expected: Expected): { machine: string; inner: string; own: Expected } => {
    const { machine, inner } = parseId('container', id);
    if (expected.id !== id) throw mismatch();
    return { machine, inner, own: { ...expected, id: inner } };
  };
  const outer = (machine: string, { id, ...rest }: Observation): Observation => ({ ...rest, id: `${machine}/${id}` });
  // The engine knows only the ports inside its machine. The core compares the ones of this Mac, for as long as the run lives.
  const forwarded = (published: Machine['published'], ports: unknown): unknown => (!Array.isArray(ports) ? ports : ports.map((item: unknown) => {
    const port = published.get(`${String(field(item, 'PublicPort'))}/${String(field(item, 'Type'))}`);
    return item && typeof item === 'object' && port !== undefined ? { ...item, IP: '127.0.0.1', PublicPort: port } : item;
  }));

  async function variant(reference: string): Promise<Image | null> {
    // A tag beside a digest says nothing more, and Apple's command does not take both.
    const found = await inspectOne(command, ['image', 'inspect', reference.replace(/:[\w][\w.-]{0,127}(?=@sha256:)/, '')]);
    if (found === null) return null;
    const name = at(found, 'configuration', 'name');
    const variants = field(found, 'variants');
    if (typeof name !== 'string' || !Array.isArray(variants)) throw unexpected();
    const own: unknown = variants.find((item: unknown) => at(item, 'platform', 'os') === 'linux' && at(item, 'platform', 'architecture') === 'arm64');
    const digest = field(own, 'digest');
    if (typeof digest !== 'string') return null;
    const id = formatImage(name, digest);
    parseImage(id);
    // Apple's command does not say which volumes an image declares. The engine makes them inside the machine, and they end with it.
    return { id, volumes: [] };
  }

  // The machine must never fetch its own engine: a run pulls nothing.
  async function requireEngineImage(): Promise<void> {
    if (engineHeld) return;
    if (!await variant(engineImage)) {
      throw new RunError('IMAGE_NOT_LOCAL', `The engine for virtual machines must already be available locally. Run \`sbx image pull ${engineImage}\` for this checkout first.`);
    }
    engineHeld = true;
  }

  async function load(machine: Machine, image: string): Promise<string> {
    const { name: reference, digest } = parseImage(image);
    const loaded = machine.images.get(digest);
    if (loaded) return loaded;
    const archive = machine.socket + '.tar';
    try {
      await command.change(['image', 'save', '--platform', 'linux/arm64', '--output', archive, reference],
        'The image could not be read from Apple\'s store.', { timeoutMs: 300_000 });
      const id = await archiveId(archive, digest);
      await loadArchive(machine.socket, archive, AbortSignal.timeout(300_000));
      machine.images.set(digest, id);
      return id;
    } finally {
      await rm(archive, { force: true });
    }
  }

  async function createNetwork(intent: NetworkIntent): Promise<Created> {
    const { labels } = intent;
    const name = machineName(intent.name);
    await requireEngineImage().catch((error: unknown) => { throw refused(error); });
    const failed = await command.attempt(['network', 'create', ...Object.entries(labels).flatMap(([key, value]) => ['--label', `${key}=${value}`]), name]);
    if (failed) throw Object.assign(new RunError('ENGINE_OPERATION', 'Apple\'s container could not create the run network.'), { refused: failed === 'exists' });
    const started = await startMachines(command, name, intent, limits);
    for (const [machine, opened] of started) machines.set(machine, opened);
    for (const opened of started.values()) {
      // The private network that the workloads share inside the machine.
      const [inner] = await opened.engine.plan([{ kind: 'network', name: intent.name, marks: labels }]);
      if (!inner) throw unexpected();
      await opened.engine.create(inner);
    }
    const made = await network(name);
    if (!made?.stamp) throw unexpected();
    return { id: made.id, stamp: made.stamp };
  }

  const createVolume = ({ machine: name, request }: VolumeIntent): Promise<Created> => tell(name, async ({ engine }) => {
    const { id, stamp } = await engine.create(request);
    return { id: `${name}/${id}`, ...(stamp !== undefined && { stamp }) };
  });

  const createWorkload = ({ machine: name, image, request, peers }: WorkloadIntent): Promise<Created> => tell(name, async (machine) => {
    if (request.kind !== 'workload') throw unexpected();
    const owner = await network(networkOf(name));
    const [inner] = owner ? await machine.engine.find('network', owner.labels) : [];
    if (!inner) throw refused(mismatch('The network inside the virtual machine is gone.'));
    // Until the engine is asked for the container, nothing was created that the journal must remember.
    const loaded = await load(machine, image).catch((error: unknown) => { throw refused(error); });
    const holders = held.get(name) ?? new Map<string, string[]>();
    const taken = new Set([...holders.values()].flat());
    const ports = new Map<string, number>();
    for (const key of Object.keys(request.body.HostConfig.PortBindings)) {
      const free = [...machine.published.keys()].find((item) => !taken.has(item) && item.endsWith(key.slice(key.indexOf('/'))));
      if (!free) throw refused(new RunError('ENGINE_PUBLICATION', 'The virtual machine has no reserved port left for this workload.'));
      taken.add(free);
      ports.set(key, Number.parseInt(free, 10));
    }
    const hosts = (await Promise.all(peers.map(async ({ machine: peer, aliases }) => {
      const address = (await reach(peer).catch((error: unknown) => { throw refused(error); }))?.address;
      if (!address) throw refused(mismatch('The virtual machine of another container is gone.'));
      return aliases.map((alias) => `${alias}:${address}`);
    }))).flat();
    const { id } = await machine.engine.create(resolved(request, { network: inner.id, image: loaded, ports, hosts }));
    held.set(name, holders.set(id, [...ports].map(([key, port]) => port + key.slice(key.indexOf('/')))));
    return { id: `${name}/${id}` };
  });

  async function remove(kind: ResourceKind, id: string, expected: Expected): Promise<void> {
    if (kind !== 'network') {
      const { machine: name, inner } = parseId(kind, id);
      if (expected.id !== id) throw mismatch();
      await ask(name, ({ engine }) => engine.remove(kind, inner, { ...expected, id: inner }));
      held.get(name)?.delete(inner);
      return;
    }
    const actual = await network(id);
    if (!actual) return;
    if (expected.id !== id || actual.stamp !== expected.stamp || !sameMarks(actual.labels, expected.labels)) throw mismatch();
    for (const name of [...machines.keys()].filter((item) => networkOf(item) === id)) drop(name);
    for (const name of [...held.keys()].filter((item) => networkOf(item) === id)) held.delete(name);
    // Never through the engine inside, so a machine that is broken or half started goes too.
    // A machine that was starting when sbx ended can appear after the others were listed. It keeps the network in use.
    for (let tries = 3; ; tries--) {
      await removeMachines(command, id, actual.labels, limits);
      if (!await command.attempt(['network', 'delete', id]) || !await network(id)) return;
      if (tries === 1) throw new RunError('ENGINE_OPERATION', 'The run network could not be removed.');
      await delay(300);
    }
  }

  return {
    type: 'apple',
    close() { for (const name of [...machines.keys()]) drop(name); },
    async identify(read = 'pinned') {
      if (read === 'pinned' && identity !== undefined) return identity;
      const unsupported = () => new RunError('ENGINE_UNSUPPORTED', `Use Apple's container ${appleFloor.join('.')} or newer, on a Mac with Apple silicon.`);
      if (platform !== 'darwin/arm64') throw unsupported();
      const status = await command.read(['system', 'status', '--format', 'json']);
      if (field(status, 'status') !== 'running') {
        throw new RunError('ENGINE_UNAVAILABLE', 'Apple\'s container service is not running. Start it with `container system start`.');
      }
      const version = at(status, 'server', 'version');
      const root = at(status, 'paths', 'appRoot');
      const [major, minor] = typeof version === 'string' ? (/^(\d+)\.(\d+)\./.exec(version) ?? []).slice(1).map(Number) : [];
      if (major === undefined || minor === undefined || typeof root !== 'string' || !root) throw unexpected();
      if (major < appleFloor[0] || (major === appleFloor[0] && minor < appleFloor[1])) throw unsupported();
      // The service is the store it keeps. A newer version of it is the same engine.
      const observed = 'apple:' + createHash('sha256').update(root).digest('hex');
      if (read === 'fresh') return observed;
      return identity ??= observed;
    },
    async image(reference) {
      await requireEngineImage();
      const found = await variant(reference);
      if (!found) throw new RunError('IMAGE_NOT_LOCAL', 'The exact approved image reference must already be in Apple\'s image store, for linux/arm64.');
      return found;
    },
    // Apple's command reports no progress that a program can read, so there is one report when it begins.
    async pull({ name, digest }: PullTarget, { signal }, report) {
      // Without the engine the image is of no use, so that is said before a long download.
      if (`${name}@${digest}` !== engineImage) await requireEngineImage();
      report({ layers: 0, layersDownloaded: 0, downloadedBytes: 0, totalBytes: null });
      const failed = await command.attempt(['image', 'pull', '--progress', 'none', '--platform', 'linux/arm64', `${name}@${digest}`], { signal, timeoutMs: 3_600_000 });
      if (failed === 'absent') throw new RunError('IMAGE_PULL_FAILED', 'The registry does not hold this image at this digest.');
      if (failed) throw new RunError('IMAGE_PULL_FAILED', 'Apple\'s container could not pull the image. Check that it can reach the registry.');
      if (!await variant(`${name}@${digest}`)) throw new RunError('IMAGE_UNVERIFIED', 'The image has no variant for linux/arm64.');
    },
    plan: async (requests) => requests.map(planIntent),
    async create(intent: AppleIntent) {
      const checked = checkIntent(intent);
      if (checked.kind === 'network') return createNetwork(checked);
      return checked.kind === 'volume' ? createVolume(checked) : createWorkload(checked);
    },
    async inspect(kind, id) {
      if (kind === 'network') return network(id);
      const { machine, inner } = parseId(kind, id);
      return ask(machine, async ({ engine, published }) => {
        const found = await engine.inspect(kind, inner);
        return found && outer(machine, { ...found, ...('ports' in found && { ports: forwarded(published, found.ports) }) });
      });
    },
    async find(kind, labels: Marks) {
      if (!Object.keys(labels).length) throw unexpected();
      const listed = await command.read(['network', 'ls', '--format', 'json']);
      if (!Array.isArray(listed)) throw unexpected();
      const networks = listed.map(observation).filter((item): item is Observation => item !== null && isNetwork(item.id));
      if (kind === 'network') return networks.filter((item) => sameMarks(item.labels, labels));
      // Every object of a run is in a machine of that run. Another run's machines need not answer.
      const run = labels['io.sandbox.run'];
      const own = networks.filter((item) => run === undefined || item.labels['io.sandbox.run'] === run).map(({ id }) => id);
      const found = await Promise.all((own.length ? await listMachines(command, own) : [])
        .map(async ({ name: id }) => (await ask(id, ({ engine }) => engine.find(kind, labels)) ?? []).map((item) => outer(id, item))));
      return found.flat();
    },
    async start(id, expected) {
      const { machine: name, own, inner } = innerOf(id, expected);
      return tell(name, async ({ engine, published }) => (await engine.start(inner, own)).map((binding): Publication => {
        const port = published.get(`${binding.port}/${binding.protocol}`);
        if (port === undefined) throw new RunError('ENGINE_PUBLICATION', 'The engine published a port that the virtual machine does not forward.');
        return { ...binding, host: '127.0.0.1', port };
      }));
    },
    async state(id, expected) {
      const { machine, inner, own } = innerOf(id, expected);
      return ask(machine, ({ engine }) => engine.state(inner, own));
    },
    async usage(id, expected) {
      const { machine, inner, own } = innerOf(id, expected);
      return ask(machine, ({ engine }) => engine.usage(inner, own));
    },
    async logs(id, expected) {
      const { machine, inner, own } = innerOf(id, expected);
      return await ask(machine, ({ engine }) => engine.logs(inner, own)) ?? '';
    },
    async exec(id, expected, argv, attempt) {
      const { machine, inner, own } = innerOf(id, expected);
      return tell(machine, ({ engine }) => engine.exec(inner, own, argv, attempt));
    },
    async attach(id, expected, request, write) {
      const { machine, inner, own } = innerOf(id, expected);
      return tell(machine, ({ engine }) => engine.attach(inner, own, request, write));
    },
    async follow(id, expected, request, write) {
      const { machine, inner, own } = innerOf(id, expected);
      // Never asked twice: the first answer may already have delivered output.
      const opened = await reach(machine);
      await opened?.engine.follow(inner, own, request, write);
    },
    remove,
  };
}
