import type { Context, Harness, Suite } from './harness.ts';
import type {
  ContainerOptions, Engine, Intent, Issue, Journal, Kind, Labels, Native, NativeOptions, PluginOptions,
  Port, ProcessHandle, Request, Resource, Run, RuntimeOptions, Scope, Settings, Stage, StartOptions, Tracked,
} from './runtime-contracts.ts';
import assert from 'node:assert/strict';
import { PassThrough, Readable } from 'node:stream';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { launcherPath as launcher } from '../branding.ts';
import { endMarked } from '../run/exec.ts';
import { runtimeCapabilities, runtimeMethods } from '../run/providers.ts';
import { kinds as resourceKinds, marks as runtimeMarks, objectName } from '../run/store.ts';
import { downRun, superviseRun } from '../run/supervisor.ts';
import { enrollTrust, reviewTrust } from '../trust/index.ts';
import { declare } from './harness.ts';

const kinds = resourceKinds.filter((kind): kind is Kind => kind === 'network' || kind === 'container' || kind === 'volume');
function isIntent(value: unknown): value is Intent {
  return ['engine', 'kind', 'name'].every((key) => typeof field(value, key) === 'string');
}
function noIssues(error: unknown): boolean {
  const issues = field(error, 'issues');
  return Array.isArray(issues) && !issues.length;
}
const marks: (run: Pick<Journal, 'id' | 'generation' | 'storeId'>, resource: { token: string }) => Labels = runtimeMarks;
function required<T>(item: T | null | undefined): T {
  assert.ok(item !== undefined && item !== null);
  return item;
}
function field(object: unknown, key: PropertyKey): unknown {
  return object && typeof object === 'object' ? Reflect.get(object, key) : undefined;
}
function failureOf(error: unknown) {
  const runId = field(error, 'runId');
  const issues = field(error, 'issues');
  assert.ok(typeof runId === 'string');
  assert.ok(Array.isArray(issues));
  return { runId, code: field(error, 'code'), issues: issues.map((item: unknown) => {
    const code = field(item, 'code');
    assert.ok(typeof code === 'string');
    return { code };
  }) };
}

const mismatch = { code: 'OWNERSHIP_MISMATCH' };
const codes = (issues: Issue[]) => issues.map(({ code }) => code);

/** The methods each declared capability promises. */
export const capabilityMethods = Object.freeze({
  processes: ['start', 'inspect', 'stop', 'forget'],
  containers: ['plan', 'create', 'inspect', 'start', 'remove'],
  networks: ['plan', 'create', 'inspect', 'remove'],
  volumes: ['plan', 'create', 'inspect', 'remove'],
  'persistent-volumes': ['identify', 'plan', 'create', 'inspect', 'remove'],
  'scoped-volumes': ['plan', 'create', 'inspect', 'remove'],
  images: ['image'],
  publish: ['start'],
  forward: ['start', 'forward'],
  exec: ['exec'],
  state: ['state'],
  logs: ['logs'],
  find: ['find'],
  mount: ['plan', 'create'],
  'shared-vm': ['plan', 'create'],
  'vm-per-container': ['plan', 'create'],
});

function methods(capability: string): string[] {
  const entries: Readonly<Partial<Record<string, string[]>>> = capabilityMethods;
  return required(entries[capability]);
}

// Check the journal fields used by the fixture. During create, the last intent has no ID yet.
function isJournal(value: unknown, id: string): value is Journal {
  const resources = field(value, 'resources');
  const processes = field(value, 'processes');
  return field(value, 'id') === id && ['storeId', 'generation', 'status'].every((key) => typeof field(value, key) === 'string') &&
    Array.isArray(resources) && resources.every((item: unknown) =>
      ['name', 'token', 'state', 'logical'].every((key) => typeof field(item, key) === 'string') &&
      kinds.some((kind) => kind === field(item, 'kind')) && isIntent(field(item, 'intent')) &&
      (field(item, 'state') === 'intent' || typeof field(item, 'id') === 'string')) &&
    Array.isArray(processes) && processes.every((item: unknown) =>
      typeof field(item, 'pid') === 'number' && typeof field(item, 'start') === 'string' && typeof field(item, 'state') === 'string');
}

// One approved tree, with a private run store per call. Each store has its own store ID.
async function stage(): Promise<Stage> {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-conformance-')));
  const tree = join(base, 'tree');
  const authority = { launcher, grantStore: join(base, 'grants') };
  await Promise.all([tree, authority.grantStore].map((path) => mkdir(path, { mode: 0o700 })));
  await writeFile(join(tree, 'compose.yaml'), 'services:\n  lamp:\n    image: busybox:1.37\n');
  const reviewId = field(await reviewTrust({ tree }, authority), 'reviewId');
  assert.ok(typeof reviewId === 'string');
  await enrollTrust({ tree }, authority, reviewId);
  let stores = 0;
  return {
    base, tree, authority,
    async store() {
      const path = join(base, 'runs-' + ++stores);
      await mkdir(path, { mode: 0o700 });
      return path;
    },
    async begin(store, runtime, effect) {
      const outcome = await superviseRun({ tree }, authority, { store, ...runtime }, effect);
      assert.ok('result' in outcome && isJournal(outcome.record, outcome.record.id));
      return { record: outcome.record, result: outcome.result };
    },
    async managed(store, runtime, effect) {
      const outcome = await superviseRun({ tree }, authority, { store, ...runtime, managed: true }, effect);
      assert.ok('issues' in outcome && isJournal(outcome.record, outcome.record.id));
      return { record: outcome.record, issues: outcome.issues };
    },
    async down(store, id, runtime) {
      const { record, issues } = await downRun({ store, tree, id, ...runtime });
      assert.ok(isJournal(record, id));
      return { record, issues };
    },
    async journal(store, id) {
      const value: unknown = JSON.parse(await readFile(join(store, id + '.json'), 'utf8'));
      assert.ok(isJournal(value, id), 'the run journal carries its recorded identities');
      return value;
    },
    rewrite: (store, record) => writeFile(join(store, record.id + '.json'), JSON.stringify(record, null, 2) + '\n'),
    close: () => rm(base, { recursive: true, force: true }),
  };
}

// Replaces some methods of an opened runtime and keeps the rest bound to it.
function replacing<T extends object>(runtime: T, overrides: Partial<T>) {
  return new Proxy(runtime, {
    get(target, key) {
      if (Object.hasOwn(overrides, key)) return Reflect.get(overrides, key);
      const value: unknown = Reflect.get(target, key);
      if (typeof value !== 'function') return value;
      const bound: unknown = value.bind(target);
      return bound;
    },
  });
}

/**
 * Declares the runtime port's conformance tests for one provider.
 *
 * @param {string} name Shown in test names.
 * @param {object} options
 * @param {() => object | Promise<object>} options.open Opens a new runtime on the same engine. The
 *   suite opens several, as separate commands would, and closes each one.
 * @param {'container' | 'native'} [options.workloads] Which contract applies. Default 'container'.
 * @param {string} [options.image] An image that is already local. Default 'busybox:1.37'.
 * @param {string[]} [options.command] A long-lived command for that image.
 * @param {{command: string[], port: number}} [options.listener] A command that listens on a TCP
 *   port. With it the suite also connects: loopback must answer, and no other address may.
 * @param {object} [options.engineOptions] Engine options this provider accepts for a workload. With them the
 *   suite also starts a workload that carries them.
 * @param {boolean} [options.streams] Whether the engine must stream output.
 * @param {string} [options.pullable] A small public image by digest that the engine does not hold yet. The suite leaves it there.
 * @param {boolean} [options.measures] Whether the engine must measure every value of a container. Its machine must have memory accounting.
 * @param {object[]} [options.unsafeOptions] Engine options this provider must refuse, one sample for each rule
 *   its schema keeps: a privilege, a host namespace, a host path, a device, a wider publication, a label.
 * @param {string | boolean} [options.skip] Skips the whole suite, with a reason.
 * @param {number} [options.timeout] For each test, in milliseconds.
 */
export function runtimeChecks(name: string, options: RuntimeOptions): Suite {
  return declare((api) => options.workloads === 'native' ? processSuite(api, name, options) : containerSuite(api, name, options));
}

export function shape(runtime: Pick<Engine, 'type' | 'capabilities'>, workloads: 'container' | 'native'): void {
  assert.match(runtime.type, /^[a-z][a-z0-9-]{0,31}$/);
  const declared = runtime.capabilities();
  assert.ok(Array.isArray(declared) && declared.length > 0);
  assert.equal(new Set(declared).size, declared.length, 'a capability is declared once');
  for (const capability of declared) {
    assert.ok(runtimeCapabilities.includes(capability), `"${capability}" is not a known capability`);
    for (const method of methods(capability)) {
      assert.equal(typeof field(runtime, method), 'function', `${capability} needs ${method}()`);
    }
  }
  for (const method of runtimeMethods[workloads]) assert.equal(typeof field(runtime, method), 'function', method);
  assert.equal(declared.includes('processes'), workloads === 'native');
  assert.equal(declared.includes('containers'), workloads === 'container');
}

function containerSuite({ describe, it, before, after }: Harness, name: string, {
  open, image = 'busybox:1.37', listener, skip = false, timeout = 60_000, engineOptions, unsafeOptions = [], streams = false, measures = false, pullable,
  command = ['sh', '-c', 'trap "exit 0" TERM; while :; do sleep 1; done'],
}: ContainerOptions) {
  describe(`runtime conformance: ${name}`, { skip, timeout }, () => {
    let s: Stage;
    let has: (capability: string) => boolean;
    // Every object the suite asks an engine for, so that a failed test still leaves nothing behind.
    const ledger: Tracked[] = [];
    // What each planned name was asked to be. An intent is the engine's own, so its marks are read from here.
    const planned = new Map<string, Pick<Tracked, 'kind' | 'labels'>>();
    const journalKind = (kind: string): Kind => {
      if (kind === 'workload') return 'container';
      assert.ok(kind === 'network' || kind === 'volume');
      return kind;
    };

    before(async () => { s = await stage(); });
    after(async () => {
      const failures = [];
      if (ledger.length) {
        const engine = await open();
        for (const item of ledger.toReversed()) {
          try {
            if (await engine.inspect(item.kind, item.id)) await engine.remove(item.kind, item.id, item);
          } catch (error) {
            failures.push(new Error(`${item.kind} ${item.id}: ${String(field(error, 'message'))}`));
          }
        }
        engine.close?.();
      }
      await s?.close();
      if (failures.length) throw new AggregateError(failures, 'Conformance objects are still on the engine.');
    });

    async function use(t: Context) {
      const opened = await open();
      t.after(() => opened.close?.());
      has ??= (capability) => opened.capabilities().includes(capability);
      return replacing(opened, {
        async plan(requests) {
          for (const { kind, name, marks: labels } of requests) planned.set(name, { kind: journalKind(kind), labels });
          return opened.plan(requests);
        },
        async create(intent) {
          const reply = await opened.create(intent);
          ledger.push({ ...required(planned.get(String(field(intent, 'name')))), id: reply.id, ...(reply.stamp === undefined ? {} : {stamp: reply.stamp}) });
          return reply;
        },
      });
    }

    // A neutral workload request: an image, a command, the run network and what else a test asks for.
    async function workloadRequest(engine: Engine, network: string, { endpoints = [], mounts = [], argv = command, ...rest }: Settings = {}) {
      const reference = has('images') ? (await engine.image(image)).id : image;
      return { image: reference, argv, env: {}, network: { id: network, aliases: ['lamp'] }, mounts, endpoints, ...rest };
    }

    const loopback = (target: number, port: number | string = 'auto'): Port => ({ target, protocol: 'tcp', host: '127.0.0.1', port });
    // An engine with scoped volumes keeps a volume inside one run network, so the request names it.
    const within = (network: string) => (has('scoped-volumes') ? { network: { id: network } } : undefined);

    // The same logical names in every run: a private network, an optional volume and one workload.
    async function launch(run: Run, engine: Engine, { volume = false, start = false, ...settings }: StartOptions = {}) {
      const network = await run.create('network', 'private');
      const scratch = volume && has('volumes') ? await run.create('volume', 'scratch', within(network)) : undefined;
      const mounts = scratch ? [{ volume: scratch, target: '/scratch' }] : [];
      const container = await run.create('container', 'lamp', await workloadRequest(engine, network, { mounts, ...settings }));
      const publications = start ? await run.startContainer(container) : undefined;
      return { network, container, publications };
    }

    const expectedFor = (record: Journal, id: string) => {
      const resource = record.resources.find((item) => item.id === id);
      assert.ok(resource);
      return { id, ...(resource.stamp === undefined ? {} : {stamp: resource.stamp}), labels: marks(record, resource) };
    };

    async function present(engine: Engine, record: Journal) {
      for (const resource of record.resources) {
        const live = await engine.inspect(resource.kind, resource.id);
        assert.ok(live, `${resource.kind} ${resource.logical} is still there`);
        assert.equal(live.id, resource.id);
        for (const [key, value] of Object.entries(marks(record, resource))) assert.equal(live.labels?.[key], value, key);
      }
    }

    async function absent(engine: Engine, resources: Pick<Resource, 'id' | 'kind'>[]) {
      for (const { kind, id } of resources) assert.equal(await engine.inspect(kind, id), null, `${kind} ${id} is gone`);
    }

    // An object that follows the run's name pattern and is not the run's: its marks are absent or wrong.
    async function stranger(engine: Engine, record: Journal, kind: string, labels: Labels | ((labels: Labels) => Labels), request?: object) {
      const token = randomUUID();
      const labelsFor = typeof labels === 'function' ? labels(marks(record, { token })) : labels;
      const reply = await make(engine, { ...request, kind, name: objectName(record, { token }), marks: labelsFor });
      return { kind: journalKind(kind), id: reply.id, ...(reply.stamp === undefined ? {} : {stamp: reply.stamp}), labels: labelsFor };
    }

    // Both steps for one request, outside the journal.
    const make = async (engine: Engine, request: Request) => engine.create(required((await engine.plan([request]))[0]));

    const stale = (own: Labels) => ({ ...own, 'io.sandbox.generation': randomUUID() });
    const elsewhere = (own: Labels) => ({ ...own, 'io.sandbox.store': randomUUID() });

    it('declares known capabilities and has the methods each one needs', async (t) => {
      shape(await use(t), 'container');
    });

    it('names one engine identity, the same for every command', async (t) => {
      const [first, second] = [await use(t), await use(t)];
      const identity = await first.identify();
      assert.equal(typeof identity, 'string');
      assert.ok(identity.startsWith(first.type + ':') && identity.length > first.type.length + 1, identity);
      assert.equal(await first.identify(), identity);
      assert.equal(await second.identify(), identity);
    });

    it('creates, starts, inspects, stops and removes a workload, and removal is idempotent', async (t) => {
      const engine = await use(t);
      const store = await s.store();
      const { record, result: made } = await s.begin(store, { engine },
        ({ run }) => launch(run, engine, { volume: true, start: true }));
      assert.deepEqual(record.resources.map(({ kind }) => kind), has('volumes') ?
        ['network', 'volume', 'container'] : ['network', 'container']);
      assert.equal(record.engine, await engine.identify());
      await present(engine, record);

      const expected = expectedFor(record, made.container);
      assert.equal(required(await engine.inspect('container', made.container)).running, true);
      assert.deepEqual(await engine.start(made.container, expected), made.publications, 'a second start changes nothing');
      if (has('state')) assert.equal(required(await engine.state(made.container, expected)).running, true);
      if (has('logs')) assert.equal(typeof await engine.logs(made.container, expected), 'string');
      if (has('exec')) {
        assert.deepEqual(await engine.exec(made.container, expected, ['echo', 'sbx']), { stdout: 'sbx\n', stderr: '', code: 0 });
      }

      const closing = await use(t);
      const stopped = await s.down(store, record.id, { engine: closing });
      assert.deepEqual(stopped.issues, []);
      assert.equal(stopped.record.status, 'stopped');
      await absent(closing, record.resources);
      if (has('state')) assert.equal(await closing.state(made.container, expected), null);

      assert.deepEqual((await s.down(store, record.id, { engine: closing })).issues, []);
      for (const { kind, id } of record.resources) await closing.remove(kind, id, expectedFor(record, id));
      await absent(closing, record.resources);
    });

    it('finds an object again only by its exact ID and its marks', async (t) => {
      const engine = await use(t);
      const store = await s.store();
      const { record, result: made } = await s.begin(store, { engine },
        ({ run }) => launch(run, engine, { volume: true, start: true }));
      for (const { kind, id, name } of record.resources) {
        for (const guess of [name, id.slice(0, 12), id.toUpperCase()].filter((value) => value !== id)) {
          assert.equal(await engine.inspect(kind, guess).catch(() => null), null, `${kind} by "${guess}"`);
        }
        for (const other of kinds.filter((item) => item !== kind)) {
          assert.equal(await engine.inspect(other, id).catch(() => null), null, `${kind} read as ${other}`);
        }
      }

      for (const { kind, id } of record.resources) {
        for (const other of kinds.filter((item) => item !== kind)) {
          await engine.remove(other, id, expectedFor(record, id)).catch(() => {});
        }
      }
      await present(engine, record);

      const expected = expectedFor(record, made.container);
      const wrong = [
        ...Object.keys(expected.labels).map((key) => ({ ...expected, labels: { ...expected.labels, [key]: randomUUID() } })),
        { ...expected, labels: { ...expected.labels, 'io.sandbox.unknown': 'absent' } },
        { ...expected, id: randomBytes(32).toString('hex') },
      ];
      for (const claim of wrong) {
        await assert.rejects(engine.start(made.container, claim), mismatch);
        if (has('state')) await assert.rejects(engine.state(made.container, claim), mismatch);
        if (has('logs')) await assert.rejects(engine.logs(made.container, claim), mismatch);
        if (has('exec')) await assert.rejects(engine.exec(made.container, claim, ['true']), mismatch);
        await assert.rejects(engine.remove('container', made.container, claim), mismatch);
      }
      for (const { kind, id } of record.resources.filter(({ kind }) => kind !== 'container')) {
        const own = expectedFor(record, id);
        await assert.rejects(engine.remove(kind, id, { ...own, labels: stale(own.labels) }), mismatch);
      }
      await present(engine, record);
      assert.equal(required(await engine.inspect('container', made.container)).running, true);
      assert.deepEqual((await s.down(store, record.id, { engine })).issues, []);
    });

    it('keeps two stores and two runs with the same names apart', async (t) => {
      const engine = await use(t);
      const [here, there] = [await s.store(), await s.store()];
      const build = ({ run }: Scope) => launch(run, engine, { volume: true, start: true });
      const first = await s.begin(here, { engine }, build);
      const sibling = await s.begin(here, { engine }, build);
      const neighbour = await s.begin(there, { engine }, build);
      assert.notEqual(first.record.storeId, neighbour.record.storeId);
      assert.equal(first.record.storeId, sibling.record.storeId);
      const logical = ({ record }: { record: Journal }) => record.resources.map(({ kind, logical }) => [kind, logical]);
      assert.deepEqual(logical(first), logical(sibling));
      assert.deepEqual(logical(first), logical(neighbour));
      const ids = [first, sibling, neighbour].flatMap(({ record }) => record.resources.map(({ id }) => id));
      assert.equal(new Set(ids).size, ids.length);

      // One run's marks never open another run's object, in the same store or in another.
      for (const other of [sibling, neighbour]) {
        for (const [index, { kind, id, stamp }] of other.record.resources.entries()) {
          const claim = { id, ...(stamp === undefined ? {} : { stamp }), labels: marks(first.record, required(first.record.resources[index])) };
          await assert.rejects(engine.remove(kind, id, claim), mismatch);
        }
      }

      const closing = await use(t);
      assert.deepEqual((await s.down(here, first.record.id, { engine: closing })).issues, []);
      await absent(closing, first.record.resources);
      for (const other of [sibling, neighbour]) {
        await present(closing, other.record);
        assert.equal(required(await closing.inspect('container', other.result.container)).running, true);
      }
      assert.deepEqual((await s.down(there, neighbour.record.id, { engine: closing })).issues, []);
      await absent(closing, neighbour.record.resources);
      await present(closing, sibling.record);
      assert.deepEqual((await s.down(here, sibling.record.id, { engine: closing })).issues, []);
      await absent(closing, sibling.record.resources);
    });

    it('never removes a foreign object that follows the same name pattern', async (t) => {
      const engine = await use(t);
      const store = await s.store();
      const { record } = await s.begin(store, { engine }, ({ run }) => launch(run, engine, { volume: true }));
      const bare = await stranger(engine, record, 'network', {});
      const network = await stranger(engine, record, 'network', elsewhere);
      const strangers = [bare, network,
        ...(has('volumes') ? [await stranger(engine, record, 'volume', stale, within(network.id))] : []),
        await stranger(engine, record, 'workload', stale, await workloadRequest(engine, network.id))];
      for (const { kind, id, stamp } of strangers) {
        const own = record.resources.find((resource) => resource.kind === kind);
        await assert.rejects(engine.remove(kind, id, { id, ...(stamp === undefined ? {} : { stamp }), labels: marks(record, required(own)) }), mismatch);
      }

      // A journal that points at the foreign object still removes nothing.
      const lone = await s.begin(store, { engine }, ({ run }) => run.create('network', 'private'));
      const forged = await s.journal(store, lone.record.id);
      required(forged.resources[0]).id = bare.id;
      await s.rewrite(store, forged);
      const refused = await s.down(store, lone.record.id, { engine });
      assert.deepEqual(codes(refused.issues), ['OWNERSHIP_MISMATCH']);
      assert.equal(required(refused.record.resources[0]).state, 'recorded');

      assert.deepEqual((await s.down(store, record.id, { engine })).issues, []);
      await absent(engine, record.resources);
      for (const { kind, id, labels } of strangers) {
        assert.deepEqual((await engine.inspect(kind, id))?.labels ?? {}, labels, `foreign ${kind} is untouched`);
      }
      for (const item of strangers.toReversed()) await engine.remove(item.kind, item.id, item);
      await engine.remove('network', lone.result, expectedFor(lone.record, lone.result));
    });

    it('refuses host networking, a named network and a host path', async (t) => {
      const engine = await use(t);
      const store = await s.store();
      const { record, result: made } = await s.begin(store, { engine }, ({ run }) => launch(run, engine));
      const base = await workloadRequest(engine, made.network);
      const created = ledger.length;
      const elsewhere = (id: string) => ({ ...base.network, id });
      for (const request of [
        { ...base, network: elsewhere('host') }, { ...base, network: elsewhere('shared') },
        { ...base, mounts: [{ volume: '/etc', target: '/host' }] }, { ...base, mounts: [{ volume: s.base, target: '/host' }] },
      ]) {
        const token = randomUUID();
        const named = { ...request, kind: 'workload', name: objectName(record, { token }), marks: marks(record, { token }) };
        await assert.rejects(make(engine, named), JSON.stringify([request.network, request.mounts]));
      }
      assert.equal(ledger.length, created, 'a refused request creates nothing');
      // The journal refuses the same request before any intent is written.
      await assert.rejects(s.begin(await s.store(), { engine }, async ({ run }) => {
        await run.create('network', 'private');
        await run.create('container', 'lamp', { ...base, network: elsewhere('host') });
      }), (error) => field(error, 'code') === 'OWNERSHIP_MISMATCH' && noIssues(error));
      assert.deepEqual((await s.down(store, record.id, { engine })).issues, []);
    });

    if (streams) it('streams the exact output of one container without holding up other calls', async (t) => {
      const engine = await use(t);
      assert.ok(engine.follow, 'the runtime can stream output');
      const store = await s.store();
      const script = 'printf "a\\303\\244\\n"; printf "warn\\n" >&2; sleep 2; printf last';
      const { record, result: made } = await s.begin(store, { engine },
        ({ run }) => launch(run, engine, { start: true, argv: ['sh', '-c', script] }));
      const expected = expectedFor(record, made.container);
      const seen: { stdout: Buffer[]; stderr: Buffer[] } = { stdout: [], stderr: [] };
      const first = Promise.withResolvers<void>();
      const following = engine.follow(made.container, expected, { signal: AbortSignal.timeout(20_000), live: true }, (stream, chunk) => {
        seen[stream].push(chunk);
        if (seen.stdout.length && seen.stderr.length) first.resolve();
      });
      await Promise.race([first.promise, following]);
      assert.equal(required(await engine.inspect('container', made.container)).running, true, 'the stream is live');
      // It ends with the container.
      await following;
      assert.deepEqual([Buffer.concat(seen.stdout).toString('hex'), Buffer.concat(seen.stderr).toString()], ['61c3a40a6c617374', 'warn\n']);
      const again: Buffer[] = [];
      await engine.follow(made.container, expected, { signal: AbortSignal.timeout(10_000), live: false }, (_stream, chunk) => { again.push(chunk); });
      assert.equal(Buffer.concat(again).length, 13, 'a stopped container still has its output');
      await assert.rejects(engine.follow(made.container, { ...expected, labels: stale(expected.labels) },
        { signal: AbortSignal.timeout(10_000), live: false }, () => {}), mismatch);
      assert.deepEqual((await s.down(store, record.id, { engine })).issues, []);
    });

    if (streams) it('measures what one running container uses, and nothing once it has stopped', async (t) => {
      const engine = await use(t);
      assert.ok(engine.usage, 'the runtime can measure containers');
      const store = await s.store();
      const script = 'trap "exit 0" TERM; while :; do sleep 0.1; done';
      const { record, result: made } = await s.begin(store, { engine },
        ({ run }) => launch(run, engine, { start: true, argv: ['sh', '-c', script] }));
      const expected = expectedFor(record, made.container);
      const before = required(await engine.usage(made.container, expected));
      await engine.exec(made.container, expected, ['sh', '-c', 'i=0; while [ $i -lt 200000 ]; do i=$((i + 1)); done']);
      const after = required(await engine.usage(made.container, expected));
      assert.ok(typeof before.cpuSeconds === 'number' && typeof after.cpuSeconds === 'number' && after.cpuSeconds > before.cpuSeconds, 'CPU time rises with work');
      if (measures) {
        const { memoryBytes, networkReceivedBytes, networkSentBytes, processes } = after;
        for (const value of [memoryBytes, networkReceivedBytes, networkSentBytes, processes]) assert.equal(typeof value, 'number', JSON.stringify(after));
        assert.equal(after.memoryLimitBytes, 'none', JSON.stringify(after));
        t.diagnostic?.('usage ' + JSON.stringify(after));
        const limited = await s.begin(store, { engine },
          ({ run }) => launch(run, engine, { start: true, argv: ['sleep', '60'], engineOptions: { memory: '64m' } }));
        const usage = required(await engine.usage(limited.result.container, expectedFor(limited.record, limited.result.container)));
        assert.equal(usage.memoryLimitBytes, 64 * 1024 * 1024, JSON.stringify(usage));
        assert.deepEqual((await s.down(store, limited.record.id, { engine })).issues, []);
      }
      for (const value of Object.values(after)) assert.ok(value === 'unavailable' || value === 'none' || (typeof value === 'number' && value >= 0));
      assert.notEqual(after.memoryBytes, 0, 'a running container uses memory');
      assert.notEqual(after.processes, 0, 'a running container has a process');
      await assert.rejects(engine.usage(made.container, { ...expected, labels: stale(expected.labels) }), mismatch);
      await engine.exec(made.container, expected, ['kill', '1']).catch(() => {});
      for (const limit = Date.now() + 15_000; required(await engine.inspect('container', made.container)).running;) assert.ok(Date.now() < limit, 'the container stops');
      assert.equal(await engine.usage(made.container, expected), null);
      assert.deepEqual((await s.down(store, record.id, { engine })).issues, []);
    });

    if (pullable) it('pulls one exact image, and nothing at a digest the registry does not hold', async (t) => {
      const engine = await use(t);
      assert.ok(engine.pull, 'the runtime can pull images');
      const [name = '', digest = ''] = pullable.split('@');
      const signal = AbortSignal.timeout(60_000);
      await assert.rejects(engine.image(pullable), { code: 'IMAGE_NOT_LOCAL' }, 'the image must not be on the engine yet');
      await assert.rejects(engine.pull({ name, digest: 'sha256:' + '0'.repeat(64) }, { signal }, () => {}), { code: 'IMAGE_PULL_FAILED' });
      const seen: unknown[] = [];
      await engine.pull({ name, digest }, { signal }, (progress) => { seen.push(progress); });
      assert.ok(seen.length > 0, 'the engine reports progress');
      // Every spelling of the approved reference that `up` may look up names the same image.
      const { id } = await engine.image(pullable);
      assert.equal((await engine.image(`${name}:latest@${digest}`)).id, id);
    });

    if (streams) it('attaches a command to a container with its input, a terminal and its exit code', async (t) => {
      const engine = await use(t);
      assert.ok(engine.attach, 'the runtime can attach commands');
      const store = await s.store();
      const { record, result: made } = await s.begin(store, { engine }, ({ run }) => launch(run, engine, { start: true }));
      const expected = expectedFor(record, made.container);
      const seen = { stdout: '', stderr: '' };
      const write = (stream: 'stdout' | 'stderr', chunk: Buffer) => { seen[stream] += chunk.toString(); };
      const signal = AbortSignal.timeout(30_000);
      const piped = await engine.attach(made.container, expected, { signal, tty: false, env: ['LAMP=amber'], cwd: '/tmp',
        argv: ['sh', '-c', 'cat; echo "$LAMP $PWD" >&2; exit 7'], stdin: Readable.from([Buffer.from('one '), Buffer.from('two')]) }, write);
      assert.deepEqual([await piped.exit, seen], [7, { stdout: 'one two', stderr: 'amber /tmp\n' }]);

      seen.stdout = '';
      const typed = new PassThrough();
      const terminal = await engine.attach(made.container, expected, { signal, tty: true, env: [], stdin: typed,
        argv: ['sh', '-c', 'read line; stty size; exit 5'], size: { rows: 24, columns: 80 } }, write);
      await terminal.resize({ rows: 33, columns: 101 });
      typed.write('go\n');
      assert.equal(await terminal.exit, 5);
      assert.match(seen.stdout, /33 101/);

      await assert.rejects(engine.attach(made.container, { ...expected, labels: stale(expected.labels) },
        { signal, tty: false, env: [], argv: ['true'] }, write), mismatch);
      const left = new AbortController();
      const mark = randomUUID();
      const leaving = await engine.attach(made.container, expected, { signal: left.signal, tty: false, env: ['SBX_EXEC_ID=' + mark], argv: ['sleep', '300'] }, write);
      const ended = assert.rejects(leaving.exit);
      left.abort();
      await ended;
      assert.equal(await leaving.running(), true, 'an engine does not end a command that is left');
      assert.equal(await endMarked(engine, made.container, expected, mark), true);
      for (const limit = Date.now() + 5_000; await leaving.running();) assert.ok(Date.now() < limit, 'the command ends');
      assert.equal(required(await engine.inspect('container', made.container)).running, true, 'leaving a command does not stop the container');
      assert.deepEqual((await s.down(store, record.id, { engine })).issues, []);
    });

    it('lets exec reach only the exact, running container it confirmed itself', async (t) => {
      const engine = await use(t);
      if (!has('exec')) return t.skip('the runtime declares no exec capability');
      const store = await s.store();
      const { record, result: made } = await s.begin(store, { engine }, ({ run }) => launch(run, engine, { start: true }));
      const expected = expectedFor(record, made.container);
      const other = await stranger(engine, record, 'workload', stale, await workloadRequest(engine, made.network));
      await engine.start(other.id, other);

      assert.equal((await engine.exec(made.container, expected, ['true'])).code, 0);
      await assert.rejects(engine.exec(other.id, { ...expected, id: other.id }, ['true']), mismatch);
      await assert.rejects(engine.exec(other.id, expected, ['true']), mismatch);
      await assert.rejects(engine.exec(made.container, { ...expected, id: other.id }, ['true']), mismatch);
      await assert.rejects(engine.exec(made.container, { ...expected, labels: other.labels }, ['true']), mismatch);

      // The recorded container is removed and another one takes its place. The old ID opens nothing.
      await engine.remove('container', made.container, expected);
      const replacement = await stranger(engine, record, 'workload', (own) => own, await workloadRequest(engine, made.network));
      await engine.start(replacement.id, replacement);
      await assert.rejects(engine.exec(made.container, expected, ['true']), mismatch);
      await assert.rejects(engine.exec(replacement.id, expected, ['true']), mismatch);
      // A container that never started runs nothing either.
      const idle = await stranger(engine, record, 'workload', (own) => own, await workloadRequest(engine, made.network));
      await assert.rejects(engine.exec(idle.id, idle, ['true']), mismatch);

      for (const item of [other, replacement, idle]) await engine.remove('container', item.id, item);
      assert.deepEqual((await s.down(store, record.id, { engine })).issues, []);
    });

    it('publishes on 127.0.0.1 only', async (t) => {
      const engine = await use(t);
      if (!has('publish')) return t.skip('the runtime declares no publish capability');
      const store = await s.store();
      const target = listener?.port ?? 8093;
      const { record, result: made } = await s.begin(store, { engine }, async ({ run }) => {
        const first = await launch(run, engine, { start: true, endpoints: [loopback(target)], argv: listener?.command ?? command });
        // A request for every interface, or for another address, is either refused or still bound to loopback.
        const second = [];
        for (const host of ['0.0.0.0', '::', '192.0.2.1']) {
          const wide = [{ ...loopback(target, target), host }];
          try {
            const id = await run.create('container', 'moth', await workloadRequest(engine, first.network, { endpoints: wide }));
            second.push(...await run.startContainer(id));
          } catch (error) {
            assert.ok(field(error, 'code'), 'a refusal carries a code');
          }
        }
        return { ...first, second };
      });
      assert.ok(made.publications);
      assert.equal(made.publications.length, 1);
      for (const binding of [...made.publications, ...made.second]) {
        assert.equal(binding.host, '127.0.0.1');
        assert.equal(binding.target, target);
        assert.equal(binding.protocol, 'tcp');
        assert.ok(Number.isInteger(binding.port) && binding.port > 0 && binding.port <= 65535);
      }
      if (listener) {
        const { port } = required(made.publications[0]);
        const connect = (host: string) => new Promise<void>((resolve, reject) => {
          const socket = createConnection({ host, port, signal: AbortSignal.timeout(1200) });
          socket.once('error', reject);
          socket.once('connect', () => { socket.destroy(); resolve(); });
        });
        let reached;
        for (let attempt = 0; attempt < 40 && !reached; attempt++) {
          reached = await connect('127.0.0.1').then(() => true, () => new Promise((resolve) => setTimeout(resolve, 250)));
        }
        assert.ok(reached, 'the loopback publication answers');
        for (const { family, address, internal } of Object.values(networkInterfaces()).flatMap((items) => items ?? [])) {
          if (family === 'IPv4' && !internal) await assert.rejects(connect(address), `${address}:${port} must not answer`);
        }
      }
      assert.deepEqual((await s.down(store, record.id, { engine })).issues, []);
      await absent(engine, record.resources);
    });

    // One request of each kind for a run, with the marks the journal would give it.
    async function requestsFor(engine: Engine, record: Journal, network: string) {
      const named = (kind: string, request?: object) => {
        const token = randomUUID();
        return { ...request, kind, name: objectName(record, { token }), marks: marks(record, { token }) };
      };
      return [named('network'), ...(has('volumes') ? [named('volume', within(network))] : []),
        named('workload', await workloadRequest(engine, network, {
          env: { LAMP: 'lit' }, endpoints: has('publish') ? [loopback(8093)] : [],
        }))];
    }

    it('plans an intent that is plain data, stable for one request, and creates nothing', async (t) => {
      const engine = await use(t);
      const store = await s.store();
      const { record, result: made } = await s.begin(store, { engine }, ({ run }) => launch(run, engine));
      const requests = await requestsFor(engine, record, made.network);
      const created = ledger.length;
      const intents = await engine.plan(requests);
      assert.equal(intents.length, requests.length);
      for (const [index, intent] of intents.entries()) {
        const request = required(requests[index]);
        assert.deepEqual([intent.engine, intent.kind, intent.name], [engine.type, request.kind, request.name]);
        assert.deepEqual(JSON.parse(JSON.stringify(intent)), intent, `${request.kind}: an intent survives the journal`);
        assert.ok((intent.sealed ?? []).every((path) => typeof path === 'string' && path.length > 0));
        // The same request gives the same intent, alone or beside others.
        assert.deepEqual(await engine.plan([structuredClone(request)]), [intent], request.kind);
        // Another object's name and marks change nothing else.
        const twin = (await requestsFor(engine, record, made.network)).find(({ kind }) => kind === request.kind);
        assert.ok(twin);
        const other = required((await engine.plan([twin]))[0]);
        const neutral = (value: object, { name, marks: own }: Request) => [name, ...Object.values(own)]
          .reduce((text, part) => text.replaceAll(part, '-'), JSON.stringify(value));
        assert.equal(neutral(other, twin), neutral(intent, request), `${request.kind}: only the name and marks differ`);
        assert.notDeepEqual(other, intent);
      }
      assert.equal(ledger.length, created, 'planning creates nothing');
      if (has('find')) {
        for (const { kind, marks: own } of requests) assert.deepEqual(await engine.find(journalKind(kind), own), [], kind);
      }
      assert.deepEqual((await s.down(store, record.id, { engine })).issues, []);
    });

    it('journals the intent before the create, and creates exactly what the intent says', async (t) => {
      const opened = await use(t);
      const store = await s.store();
      const seen: { intent: Intent; resource: Resource }[] = [];
      let journal: string;
      // Each create is checked against the journal on disk at the moment the engine is asked.
      const engine = replacing(opened, {
        async create(intent) {
          assert.ok(isIntent(intent));
          const resource = (await s.journal(store, journal)).resources.find(({ name }) => name === intent.name);
          seen.push({ intent, resource: required(resource) });
          // The intent has been through the journal's JSON form. The engine must create from that copy too.
          return opened.create(JSON.parse(JSON.stringify(intent)));
        },
      });
      const { record } = await s.begin(store, { engine }, ({ run }) => {
        journal = run.id;
        return launch(run, engine, { volume: true, env: { LAMP: 'lit-4815' } });
      });
      assert.equal(seen.length, record.resources.length);
      for (const [index, { intent, resource }] of seen.entries()) {
        assert.deepEqual([resource.state, resource.id], ['intent', undefined], 'the intent is on disk before the effect');
        const kept = resource.intent;
        assert.deepEqual([kept.engine, kept.kind, kept.name], [engine.type, intent.kind, intent.name]);
        // Run values are sealed: the journal holds their digest and never the value.
        assert.ok(!JSON.stringify(resource.intent).includes('lit-4815'), 'no run value reaches the journal');
        const final = required(record.resources[index]);
        assert.deepEqual([final.name, final.state, final.intent], [intent.name, 'recorded', resource.intent]);
        // One intent makes one object: the exact ID is the only object with those marks.
        const own = marks(record, final);
        const live = await opened.inspect(final.kind, final.id);
        for (const [key, value] of Object.entries(own)) assert.equal(required(live).labels[key], value, key);
        if (has('find')) assert.deepEqual((await opened.find(final.kind, own)).map(({ id }) => id), [final.id]);
      }
      if (has('find')) {
        const ofRun = { 'io.sandbox.store': record.storeId, 'io.sandbox.run': record.id };
        for (const kind of new Set(record.resources.map((resource) => resource.kind))) {
          assert.deepEqual((await opened.find(kind, ofRun)).map(({ id }) => id).sort(),
            record.resources.filter((resource) => resource.kind === kind).map(({ id }) => id).sort(), kind);
        }
      }
      // An intent the engine did not plan is refused, and makes nothing.
      const created = ledger.length;
      const { intent } = required(seen[0]);
      for (const forged of [{ ...intent, kind: 'host' }, { ...intent, engine: 'another' }, { ...intent, name: 'lamp' }, {}, null]) {
        await assert.rejects(opened.create(forged), JSON.stringify(forged));
      }
      assert.equal(ledger.length, created);
      assert.deepEqual((await s.down(store, record.id, { engine: opened })).issues, []);
      await absent(opened, record.resources);
    });

    it('refuses engine options outside its own allow-list, and accepts the ones it lists', async (t) => {
      const engine = await use(t);
      const store = await s.store();
      const { record, result: made } = await s.begin(store, { engine }, async ({ run }) => {
        const first = await launch(run, engine);
        if (!engineOptions) return first;
        const tuned = await run.create('container', 'tuned', await workloadRequest(engine, first.network, { engineOptions }));
        await run.startContainer(tuned);
        return { ...first, tuned };
      });
      if ('tuned' in made && made.tuned) assert.equal(required(await engine.inspect('container', made.tuned)).running, true);
      const created = ledger.length;
      const request = required((await requestsFor(engine, record, made.network)).at(-1));
      for (const unsafe of [{ 'sbx-unknown-option': true }, ...unsafeOptions]) {
        await assert.rejects(engine.plan([{ ...request, engineOptions: { ...engineOptions, ...unsafe } }]),
          (error) => typeof field(error, 'code') === 'string', JSON.stringify(unsafe));
        await assert.rejects(s.begin(await s.store(), { engine }, async ({ run }) => {
          const network = await run.create('network', 'private');
          await run.create('container', 'lamp', await workloadRequest(engine, network, { engineOptions: unsafe }));
        }), (error) => noIssues(error), JSON.stringify(unsafe));
      }
      // Each refused run made its network and removed it again. No workload was made.
      assert.ok(ledger.slice(created).every(({ kind }) => kind === 'network'));
      await absent(engine, ledger.slice(created));
      assert.deepEqual((await s.down(store, record.id, { engine })).issues, []);
    });

    it('detects a changed engine identity and then touches nothing', async (t) => {
      const engine = await use(t);
      const store = await s.store();
      const pinned = await engine.identify();
      const { record } = await s.begin(store, { engine }, ({ run }) => launch(run, engine));
      assert.equal(record.engine, pinned);

      const other = await use(t);
      const impostor = replacing(other, { identify: async () => pinned + '-replacement' });
      const refused = await s.down(store, record.id, { engine: impostor });
      assert.deepEqual(codes(refused.issues), ['ENGINE_CHANGED']);
      await present(engine, record);

      // The identity is pinned by the first create. A different engine in the middle of a run is refused.
      let identity = pinned;
      const moving = replacing(other, { identify: async () => identity });
      const failure = await s.begin(store, { engine: moving }, async ({ run }) => {
        await run.create('network', 'private');
        identity = pinned + '-replacement';
        await run.create('network', 'second');
      }).then(() => assert.fail('A changed engine must stop the run.'), failureOf);
      assert.equal(failure.code, 'ENGINE_CHANGED');
      assert.deepEqual(codes(failure.issues), ['ENGINE_CHANGED']);
      const kept = await s.journal(store, failure.runId);
      assert.deepEqual(kept.resources.map(({ logical, state }) => [logical, state]), [['private', 'recorded']]);
      await present(engine, kept);

      for (const id of [record.id, failure.runId]) assert.deepEqual((await s.down(store, id, { engine })).issues, []);
      await absent(engine, [...record.resources, ...kept.resources]);
    });

    // The supervisor dies around one create: the intent is in the journal and the reply never arrives.
    function crashing(runtime: Engine, phase: string, kind = 'workload') {
      let dead = false;
      const lost: Tracked[] = [];
      const gone = () => { throw Object.assign(new Error('The supervisor is gone.'), { code: 'ENGINE_UNAVAILABLE' }); };
      const engine = new Proxy(runtime, {
        get(target, key) {
          const value: unknown = Reflect.get(target, key);
          if (typeof value !== 'function' || ['capabilities', 'close'].includes(String(key))) return value;
          return async (...args: unknown[]) => {
            if (dead) gone();
            if (key === 'create' && field(args[0], 'kind') === kind) {
              dead = true;
              if (phase === 'after') lost.push({ ...required(planned.get(String(field(args[0], 'name')))), ...await target.create(args[0]) });
              gone();
            }
            const result: unknown = Reflect.apply(value, target, args);
            return result;
          };
        },
      });
      return { engine, lost };
    }

    async function crash(t: Context, phase: string) {
      const engine = await use(t);
      const store = await s.store();
      const bystander = await s.begin(store, { engine }, ({ run }) => launch(run, engine, { volume: true }));
      const { engine: doomed, lost } = crashing(engine, phase);
      const failure = await s.begin(store, { engine: doomed }, ({ run }) => launch(run, doomed, { volume: true }))
        .then(() => assert.fail('The create must not return.'), failureOf);
      const before = await s.journal(store, failure.runId);
      // Runs after the test's own runtimes are closed, so it opens another.
      const settle = async () => {
        const last = await open();
        try {
          for (const item of lost) await last.remove(item.kind, item.id, item);
          assert.deepEqual((await s.down(store, bystander.record.id, { engine: last })).issues, []);
        } finally {
          last.close?.();
        }
      };
      return { engine, store, bystander, lost, failure, before, settle };
    }

    for (const phase of ['before', 'after']) {
      it(`recovers from a crash ${phase} a create, from the journal alone`, async (t) => {
        const { engine, store, bystander, lost, failure, before, settle } = await crash(t, phase);
        t.after(settle);
        const intent = required(before.resources.at(-1));
        assert.deepEqual([intent.kind, intent.state, intent.id], ['container', 'intent', undefined]);
        assert.equal(intent.name, objectName(before, intent));
        const recorded = before.resources.slice(0, -1);
        assert.ok(recorded.length > 0 && recorded.every(({ state }) => state === 'recorded'));
        await present(engine, { ...before, resources: recorded });
        assert.equal(lost.length, phase === 'after' ? 1 : 0);

        // A new command has only the journal. It removes what the journal names and nothing else.
        const fresh = await use(t);
        const { record, issues } = await s.down(store, failure.runId, { engine: fresh });
        await present(fresh, bystander.record);
        if (has('find')) {
          // The intent's marks settle it: the object made just before the crash is adopted and removed,
          // and an intent that made nothing is closed.
          assert.deepEqual(issues, []);
          assert.equal(record.status, 'stopped');
          assert.deepEqual(record.resources.map(({ state }) => state), [...recorded, ...lost].map(() => 'removed'));
          assert.deepEqual(record.resources.slice(recorded.length).map(({ id }) => id), lost.map(({ id }) => id));
          await absent(fresh, [...recorded, ...lost]);
          return;
        }
        // Without a lookup by marks, the unanswered create stays on record and is reported by name.
        assert.deepEqual(issues.filter(({ code }) => code === 'CREATION_UNCERTAIN').map(({ kind, name }) => [kind, name]),
          [['container', intent.name]]);
        assert.equal(required(record.resources.at(-1)).state, 'intent');
        assert.notEqual(record.status, 'stopped');
        for (const { kind, id, labels } of lost) {
          assert.deepEqual(required(await fresh.inspect(kind, id)).labels, labels, 'the unrecorded object is untouched');
        }
        // An engine may refuse to remove what the unrecorded object still uses. That stays pending.
        const held = issues.filter(({ code }) => code !== 'CREATION_UNCERTAIN');
        assert.ok(held.every(({ code, id }) => code === 'REMOVE_FAILED' && lost.length && recorded.some((item) => item.id === id)),
          JSON.stringify(held));
        const pending = recorded.filter(({ id }) => held.some((item) => item.id === id));
        await present(fresh, { ...before, resources: pending });
        await absent(fresh, recorded.filter((item) => !pending.includes(item)));

        for (const item of lost) await fresh.remove(item.kind, item.id, item);
        const retried = await s.down(store, failure.runId, { engine: fresh });
        assert.deepEqual(codes(retried.issues), ['CREATION_UNCERTAIN']);
        await absent(fresh, recorded);
        assert.deepEqual(retried.record.resources.map(({ state }) => state), [...recorded.map(() => 'removed'), 'intent']);
      });
    }

    it('finds by ownership marks exactly the objects that carry all of them', async (t) => {
      const engine = await use(t);
      if (!has('find')) return t.skip('no lookup by ownership marks');
      const store = await s.store();
      const { record } = await s.begin(store, { engine }, async ({ run }) => {
        await launch(run, engine, { volume: true });
        const journal = await s.journal(store, run.id);
        for (const resource of journal.resources) {
          const own = marks(journal, resource);
          const found = await engine.find(resource.kind, own);
          assert.deepEqual(found.map(({ id }) => id), [resource.id], resource.kind);
          assert.equal(required(found[0]).stamp, resource.stamp);
          for (const [key, value] of Object.entries(own)) assert.equal(required(found[0]).labels[key], value, key);
          // One differing mark, or another kind, finds nothing.
          for (const other of [stale(own), elsewhere(own), { ...own, 'io.sandbox.object': randomUUID() }]) {
            assert.deepEqual(await engine.find(resource.kind, other), [], resource.kind);
          }
          assert.deepEqual(await engine.find(required(kinds.find((kind) => kind !== resource.kind)), own), []);
        }
      });
      assert.equal(record.status, 'unknown');
      assert.deepEqual((await s.down(store, record.id, { engine })).issues, []);
    });

    it('settles an unanswered create from its marks, so the run reaches stopped', async (t) => {
      const { engine, store, bystander, lost, failure, before, settle } = await crash(t, 'after');
      t.after(settle);
      if (!has('find')) return t.skip('no lookup by ownership marks');
      // Objects that look like the run's and are not the journaled intent's: an older generation, another
      // store, and the run's own marks with an object token the journal never wrote.
      const strangers = [];
      for (const labels of [stale, elsewhere, (own: Labels) => own]) strangers.push(await stranger(engine, before, 'network', labels));
      const fresh = await use(t);
      const { record, issues } = await s.down(store, failure.runId, { engine: fresh });
      assert.deepEqual(issues, []);
      assert.equal(record.status, 'stopped');
      assert.equal(required(record.resources.at(-1)).id, required(lost[0]).id);
      await absent(fresh, lost);
      await present(fresh, bystander.record);
      for (const { kind, id, labels } of strangers) {
        assert.deepEqual(required(await fresh.inspect(kind, id)).labels, labels, 'an object outside the journal is untouched');
      }
      for (const item of strangers) await fresh.remove(item.kind, item.id, item);
    });
  });
}

function processSuite({ describe, it, before, after }: Harness, name: string, { open, skip = false, timeout = 60_000, command }: NativeOptions) {
  describe(`runtime conformance: ${name}`, { skip, timeout }, () => {
    let s: Stage;
    const live: { runtime: Native; handle: ProcessHandle }[] = [];
    const idle = { executable: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], env: {} };

    before(async () => { s = await stage(); });
    after(async () => {
      for (const { runtime, handle } of live) await runtime.stop(handle).catch(() => {});
      await s?.close();
    });

    // A managed run has the private work directory in which a stopped process leaves its proof.
    function inRun<T>(store: string, runtime: Native, effect: (run: Run, start: () => Promise<ProcessHandle>) => Promise<T>) {
      return s.managed(store, { processes: runtime }, async ({ run }) => {
        const start = async () => {
          const handle = await runtime.start(run, { cwd: s.tree, ...(command ?? idle) }, () => {}, AbortSignal.timeout(30_000));
          live.push({ runtime, handle });
          return handle;
        };
        return effect(run, start);
      });
    }

    const alive = (pid: number) => {
      try { return process.kill(pid, 0); } catch (error) { return field(error, 'code') === 'EPERM'; }
    };

    it('declares known capabilities and has the methods each one needs', async () => {
      shape(await open(), 'native');
    });

    it('starts, inspects, stops and forgets a process, and stopping is idempotent', async () => {
      const runtime = await open();
      const store = await s.store();
      await inRun(store, runtime, async (run, start) => {
        const handle = await start();
        const { pid, start: lifetime } = handle.identity;
        assert.ok(Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid);
        assert.ok(typeof lifetime === 'string' && lifetime.length > 0);
        // The identity reaches the journal before the command starts.
        assert.deepEqual((await s.journal(store, run.id)).processes, [{ pid, start: lifetime, state: 'recorded' }]);
        const seen = await runtime.inspect(pid, handle.identity, run.workPath);
        assert.ok(seen);
        assert.deepEqual([seen.pid, seen.start, seen.handle], [pid, lifetime, handle]);
        assert.equal(alive(pid), true);

        await runtime.stop(handle);
        assert.equal(await runtime.inspect(pid, handle.identity, run.workPath), null);
        assert.equal(alive(pid), false);
        await runtime.stop(handle);
        await run.retireProcess(handle.identity);
        await runtime.forget(handle, run.workPath);
        await runtime.forget(handle, run.workPath);
        assert.equal(required((await s.journal(store, run.id)).processes[0]).state, 'removed');
      });
    });

    it('stops exactly the processes the journal recorded', async () => {
      const runtime = await open();
      const [here, there] = [await s.store(), await s.store()];
      const holding = Promise.withResolvers<void>();
      const started = Promise.withResolvers<ProcessHandle>();
      const other = inRun(there, runtime, async (_run, start) => {
        started.resolve(await start());
        await holding.promise;
      });
      other.catch(started.reject);
      const bystander = await started.promise;
      try {
        const handles: ProcessHandle[] = [];
        const { record, issues } = await inRun(here, runtime, async (_run, start) => { handles.push(await start(), await start()); });
        assert.deepEqual(issues, []);
        assert.equal(record.status, 'stopped');
        assert.deepEqual(record.processes.map(({ pid, state }) => [pid, state]),
          handles.map(({ identity }) => [identity.pid, 'removed']));
        for (const { identity } of handles) assert.equal(alive(identity.pid), false);
        assert.equal(alive(bystander.identity.pid), true);
        assert.deepEqual((await s.down(here, record.id, { processes: runtime })).issues, []);
      } finally {
        holding.resolve();
      }
      const { issues } = await other;
      assert.deepEqual(issues, []);
      assert.equal(alive(bystander.identity.pid), false);
    });

    it('never signals a foreign process, a reused PID or another command\'s process', async () => {
      const runtime = await open();
      const outsider = await open();
      const [here, there] = [await s.store(), await s.store()];
      await inRun(here, runtime, async (run, start) => {
        const handle = await start();
        const { pid } = handle.identity;

        // A command that did not start the process learns nothing from the PID and gets no handle.
        assert.equal(await outsider.inspect(pid, handle.identity, run.workPath), undefined);
        assert.equal(await outsider.inspect(process.pid, { pid: process.pid, start: randomUUID() }, run.workPath), undefined);
        await assert.rejects(outsider.stop(handle));
        await assert.rejects(runtime.stop({ identity: { pid: process.pid, start: handle.identity.start } }));
        await assert.rejects(runtime.stop({ ...handle }));

        // Another run's journal names the same PID with an earlier lifetime. Cleanup refuses it.
        for (const [processes, code] of [[runtime, 'PROCESS_IDENTITY_CHANGED'], [outsider, 'PROCESS_UNAVAILABLE']] as const) {
          const stale = await s.begin(there, { processes }, ({ run: second }) =>
            second.recordProcess({ pid, start: randomUUID() }));
          assert.deepEqual(codes((await s.down(there, stale.record.id, { processes })).issues), [code]);
          assert.deepEqual(codes((await s.down(there, stale.record.id, {})).issues), ['PROCESS_UNAVAILABLE']);
        }
        assert.equal(alive(pid), true);
        assert.equal(required(await runtime.inspect(pid, handle.identity, run.workPath)).handle, handle);
      });
    });

    it('proves a stopped process to a later command from the journal alone', async () => {
      const runtime = await open();
      const later = await open();
      const store = await s.store();
      await inRun(store, runtime, async (run, start) => {
        const handle = await start();
        const { pid } = handle.identity;
        await runtime.stop(handle);
        assert.equal(await later.inspect(pid, handle.identity, run.workPath), null);
        // The proof belongs to one lifetime. Another start identity for the PID stays unknown.
        assert.equal(await later.inspect(pid, { pid, start: randomUUID() }, run.workPath), undefined);
        assert.equal(await later.inspect(pid, handle.identity), undefined);
        await run.retireProcess(handle.identity);
        await runtime.forget(handle, run.workPath);
        assert.equal(await later.inspect(pid, handle.identity, run.workPath), undefined);
      });
    });
  });
}

/**
 * Declares the checks `plugin test` runs on a runtime plug-in, through the core's own adapter. They
 * need no image: one network is planned, created from its intent with ownership marks, looked up and
 * removed, and unsafe workload requests are refused in `plan`. The workload
 * lifecycle, crash recovery and loopback connections need an image on a real engine, so they stay
 * in the full suite above.
 *
 * @param {object} options
 * @param {() => object} options.open Opens the plug-in as a runtime, as the wiring would.
 * @param {(method: string) => Promise<boolean>} options.offers Whether the plug-in offers a method.
 */
export const pluginRuntimeChecks = (name: string, { open, offers }: PluginOptions): Suite => declare(({ describe, it }) => {
  describe(`runtime conformance: ${name}`, () => {
    const use = (t: Context) => {
      const runtime = open();
      t.after(() => runtime.close?.());
      return runtime;
    };
    it('declares known capabilities and offers the methods each one needs', async (t) => {
      const runtime = use(t);
      shape(runtime, 'container');
      for (const capability of runtime.capabilities()) {
        for (const method of methods(capability)) assert.ok(await offers(method), `${capability} needs ${method}`);
      }
    });

    it('names one engine identity, the same for every command', async (t) => {
      const [first, second] = [use(t), use(t)];
      const identity = await first.identify();
      assert.ok(identity.startsWith(first.type + ':') && identity.length > first.type.length + 1, identity);
      assert.equal(await second.identify(), identity);
    });

    it('plans a stable intent, creates exactly that intent, and removes the object only by its exact ID and marks', async (t) => {
      const runtime = use(t);
      if (!runtime.capabilities().includes('networks')) return t.skip('the runtime declares no networks capability');
      const finds = runtime.capabilities().includes('find');
      const run = { id: randomUUID(), storeId: randomUUID(), generation: randomUUID() };
      const resource = { token: randomUUID() };
      const labels = marks(run, resource);
      const request = { kind: 'network', name: objectName(run, resource), marks: labels };
      const [intent, ...rest] = await runtime.plan([request]);
      assert.ok(intent);
      assert.deepEqual([rest.length, intent.engine, intent.kind, intent.name], [0, runtime.type, 'network', request.name]);
      assert.deepEqual(JSON.parse(JSON.stringify(intent)), intent, 'an intent survives the journal');
      assert.deepEqual(await runtime.plan([structuredClone(request)]), [intent], 'the same request gives the same intent');
      if (finds) assert.deepEqual(await runtime.find('network', labels), [], 'planning creates nothing');
      // An intent the engine did not plan is refused, and makes nothing.
      for (const forged of [{ ...intent, kind: 'host' }, { ...intent, engine: 'another' }, { ...intent, name: 'lamp' }, {}, null]) {
        await assert.rejects(runtime.create(forged), JSON.stringify(forged));
      }
      if (finds) assert.deepEqual(await runtime.find('network', labels), []);
      // The journal's JSON copy is what reaches create.
      const { id, stamp } = await runtime.create(JSON.parse(JSON.stringify(intent)));
      const expected = { id, ...(stamp === undefined ? {} : { stamp }), labels };
      t.after(() => runtime.remove('network', id, expected).catch(() => {}));
      const live = await runtime.inspect('network', id);
      for (const [key, value] of Object.entries(labels)) assert.equal(required(live).labels[key], value, key);
      assert.equal(await runtime.inspect('network', randomBytes(32).toString('hex')).catch(() => null), null);
      if (finds) {
        assert.deepEqual((await runtime.find('network', labels)).map((item) => item.id), [id]);
        assert.deepEqual(await runtime.find('network', { ...labels, 'io.sandbox.object': randomUUID() }), []);
      }
      // Another run's marks do not remove it.
      const another = marks({ ...run, id: randomUUID() }, resource);
      await assert.rejects(runtime.remove('network', id, { ...expected, labels: another }), mismatch);
      assert.ok(await runtime.inspect('network', id));
      await runtime.remove('network', id, expected);
      assert.equal(await runtime.inspect('network', id), null);
      await runtime.remove('network', id, expected);
    });

    it('refuses an engine option it does not list and a publication off 127.0.0.1, before anything exists', async (t) => {
      const runtime = use(t);
      if (!runtime.capabilities().includes('containers')) return t.skip('the runtime declares no containers capability');
      const run = { id: randomUUID(), storeId: randomUUID(), generation: randomUUID() };
      const resource = { token: randomUUID() };
      const request = {
        kind: 'workload', name: objectName(run, resource), marks: marks(run, resource),
        image: 'sha256:' + randomBytes(32).toString('hex'), argv: ['true'], env: {},
        network: { id: randomBytes(32).toString('hex'), aliases: ['lamp'] }, mounts: [], endpoints: [],
      };
      const coded = (error: unknown) => typeof field(error, 'code') === 'string';
      await assert.rejects(runtime.plan([{ ...request, engineOptions: { 'sbx-unknown-option': true } }]), coded);
      const wide = { target: 8080, protocol: 'tcp', host: '0.0.0.0', port: 'auto' };
      await assert.rejects(runtime.plan([{ ...request, endpoints: [wide] }]), coded);
    });
  });
});
