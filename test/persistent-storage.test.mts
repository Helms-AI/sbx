import { inertRun } from './fixtures/inert-run.ts';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Ajv } from 'ajv';
import schema from '../schema/plan-v1.json' with { type: 'json' };
import { compilePlan } from '../src/plan/compiler.ts';
import { planReport } from '../src/plan/report.ts';
import { runtimeValues } from '../src/run/values.ts';
import { containerLauncher, validateContainer } from '../src/run/containers.ts';
import { runtimeProviders, supports } from '../src/run/providers.ts';
import { checkCapabilities } from '../src/wiring/index.ts';

import type { TestContext } from 'node:test';
import type { BoundPort, Port } from '../src/wiring/bindings.ts';

interface Mount { lifetime: string; noCopy?: boolean; location?: object }
interface Workload { id: string; storage: Mount[] }
interface Plan { workloads: Workload[]; capabilities: { containers: Workload[] } }
const ajv = new Ajv({ strictRequired: false, strictTypes: false });
const validate = ajv.compile<Plan>(schema);
function checkedPlan<T extends Plan>(value: T): T {
  assert.ok(validate(value), ajv.errorsText(validate.errors));
  return value;
}
function port(port: Port, type: string): BoundPort {
  const source = { layer: 'builtin' } as const;
  const provider: unknown = runtimeProviders.get(type);
  assert.ok(provider && typeof provider === 'object' && 'capabilities' in provider &&
    Array.isArray(provider.capabilities) && provider.capabilities.every(item => typeof item === 'string'));
  return { port, source, binding: type, overridden: [], located: false, capabilities: provider.capabilities,
    instance: { source, type, name: type, options: {} } };
}
const volume = { source: 'state', target: '/data' };
const persistent = { ...volume, lifecycle: 'persistent' };
const service = { run: 'container', workload: { image: 'example.invalid/store:1' } };

/** @param {import('node:test').TestContext} t @param {object} services @param {string} [apiVersion]
 * @returns {Promise<Awaited<ReturnType<typeof compilePlan>>>} */
async function planFor(t: TestContext, services: object, apiVersion = 'sandbox/v1alpha2') {
  const tree = await mkdtemp(join(tmpdir(), 'sbx-storage-'));
  t.after(() => rm(tree, { recursive: true, force: true }));
  await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify({ apiVersion, source: { kind: 'overlay' }, services }));
  return checkedPlan(await compilePlan({ tree }));
}

void test('persistent mounts survive plan reporting and cannot enter the run allocator', async (t) => {
  const plan = await planFor(t, {
    writer: { ...service, storage: [persistent] },
    reader: { ...service, storage: [{ ...persistent, readOnly: true }] },
  });
  for (const output of [plan, planReport(plan, true), planReport(plan, false)]) {
    assert.ok(validate(JSON.parse(JSON.stringify(output))), ajv.errorsText(validate.errors));
    for (const { storage: [mount] } of checkedPlan(output).workloads) {
      assert.ok(mount);
      assert.equal(mount.lifetime, 'persistent');
      assert.equal(mount.noCopy, true);
      assert.ok(!Object.hasOwn(mount, 'lifecycle'));
    }
  }
  assert.equal(supports({}, 'persistent-volumes'), false);
  const refusal = { code: 'PROVIDER_CAPABILITY', message: /persistent-volumes/ };
  for (const type of ['podman', 'kubernetes']) {
    const runtime = port('runtime', type);
    const processes = port('processes', 'native');
    assert.throws(() => checkCapabilities(plan, { runtime, processes }), refusal);
  }
  const [workload] = plan.workloads;
  assert.ok(workload);
  assert.throws(() => validateContainer(workload, undefined), refusal);
  const unexpected = (): never => assert.fail('Unqualified storage must fail before effects');
  const run = inertRun(unexpected);
  const values = runtimeValues(plan, new Map(), new Map());
  const engine = { type: 'unsupported', image: unexpected };
  await assert.rejects(containerLauncher(run, engine, values).start(workload), refusal);
});

void test('storage stays run-scoped unless explicitly opted in with v1alpha2', async (t) => {
  for (const mount of [volume, { ...volume, lifecycle: 'run' }]) {
    const plan = await planFor(t, { store: { ...service, storage: [mount] } });
    const mountRow = plan.workloads[0]?.storage[0];
    assert.ok(mountRow);
    const { location: _location, ...fields } = mountRow;
    assert.deepEqual(fields, { ...volume, kind: 'volume', lifetime: 'run' });
  }
  await assert.rejects(planFor(t, { store: { ...service, storage: [persistent] } }, 'sandbox/v1alpha1'),
    { code: 'INVALID_OVERLAY' });
  await assert.rejects(planFor(t, { store: { ...service, storage: [{ ...volume, lifecycle: 'forever' }] } }),
    { code: 'INVALID_OVERLAY' });
});

void test('rejects mixed ownership, competing writers and implicit image copies', async (t) => {
  for (const mount of [persistent, volume, { ...volume, readOnly: true }]) {
    await assert.rejects(planFor(t, {
      writer: { ...service, storage: [persistent] }, other: { ...service, storage: [mount] },
    }), { code: 'INVALID_ATTACHMENT' });
  }
  await assert.rejects(planFor(t, { writer: { ...service, storage: [{ ...persistent, noCopy: false }] } }),
    { code: 'INVALID_ATTACHMENT' });
});

void test('containers in virtual machines of their own share no volume', async (t) => {
  const tree = await mkdtemp(join(tmpdir(), 'sbx-storage-apart-'));
  t.after(() => rm(tree, { recursive: true, force: true }));
  const planWith = async (isolation: string, other: string) => {
    await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify({ apiVersion: 'sandbox/v1alpha2', source: { kind: 'overlay' }, instance: { isolation },
      services: { writer: { ...service, storage: [volume, { ...volume, target: '/again' }] }, reader: { ...service, storage: [{ ...volume, source: other }] } } }));
    return compilePlan({ tree });
  };
  await planWith('shared-vm', volume.source);
  await planWith('vm-per-container', 'other');
  await assert.rejects(planWith('vm-per-container', volume.source), { code: 'INVALID_ATTACHMENT', message: /"writer" and "reader" share the volume/ });
});

void test('only writers selected in the same profile compete for a template volume', async (t) => {
  const tree = await mkdtemp(join(tmpdir(), 'sbx-storage-profile-'));
  t.after(() => rm(tree, { recursive: true, force: true }));
  await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify({
    apiVersion: 'sandbox/v1alpha2', source: { kind: 'overlay' },
    templates: { store: { run: 'container', image: 'example.invalid/store:1', storage: [persistent] } },
    services: { archive: { ...service, storage: [persistent] } },
    profiles: {
      single: { services: { primary: { use: 'store' } } },
      both: { services: { primary: { use: 'store' }, secondary: { use: 'store' } } },
    },
  }));
  const profilePlan = (profile: string) => {
    const options = { tree, profile };
    return compilePlan(options);
  };
  const plan = checkedPlan(await profilePlan('single'));
  assert.deepEqual(plan.capabilities.containers.map(({ id }) => id), ['primary']);
  assert.equal(plan.capabilities.containers[0]?.storage[0]?.lifetime, 'persistent');
  await assert.rejects(profilePlan('both'), { code: 'INVALID_ATTACHMENT' });
});

void test('volume authorization requires the planned writer, pinned store and verified attachment', async t => {
  const { coordinateLeases } = await import('../src/run/leases.ts');
  const { openRunStore } = await import('../src/run/store.ts');
  const { newIdentity } = await import('../src/domain/identity.ts');
  const plan = await planFor(t, { writer: { ...service, storage: [persistent] } });
  const path = await mkdtemp(join(tmpdir(), 'sbx-leases-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  const store = await openRunStore(path, { initialize: true });
  assert.ok(store.id);
  const record: import('../src/run/journal.ts').RunRecord = {
    version: 1, id: newIdentity('run'), storeId: store.id, generation: newIdentity('generation'),
    tree: plan.inventory.tree.root, status: 'starting', createdAt: 0, expiresAt: null, engine: null, resources: [], processes: [],
  };
  const pin = async () => {};
  const absent = coordinateLeases(store, record, plan, undefined, pin);
  const refusal = { code: 'TRUST_PERSISTENT_VOLUME' };
  await assert.rejects(absent.attachVolume('other', 'state', '/data', false), refusal);
  await assert.rejects(absent.attachVolume('writer', 'state', '/data', true), refusal);
  await assert.rejects(absent.attachVolume('writer', 'state', '/data', false), { code: 'PROVIDER_CAPABILITY' });
  let missing = true;
  let labels: Record<string, string> = {};
  const engine: import('../src/run/controller.ts').CreationEngine<import('../src/run/providers.ts').ResourceRequest> = {
    type: 'docker', capabilities: () => ['persistent-volumes'], identify: async () => 'docker:fixture',
    inspect: async (_, id) => ({ id, stamp: 'one', labels }),
    plan: async requests => missing ? [] : requests,
    create: async intent => { labels = intent.marks; return { id: intent.name, stamp: 'one' }; },
    start: async () => assert.fail('no container creation'),
  };
  const leases = coordinateLeases(store, record, plan, engine, pin);
  const attach = () => leases.attachVolume('writer', 'state', '/data', false);
  await assert.rejects(attach(), { code: 'ENGINE_UNAVAILABLE' });
  record.engine = await engine.identify();
  await store.lock(record.id, async () => {
    await assert.rejects(attach(), { code: 'ENGINE_RESPONSE' });
    assert.equal(record.volumeKeys?.length, 1);
    missing = false;
    record.engine = 'docker:second';
    const name = await attach();
    assert.deepEqual([...leases.names()], [name]);
    assert.ok(await leases.verify(name));
    leases.authorize('writer', name, '/data', false, true);
    assert.throws(() => leases.authorize('writer', name, '/data', false, false), refusal);
    assert.throws(() => leases.authorize('missing', name, '/data', false, true), refusal);
    assert.throws(() => leases.authorize('writer', name, '/elsewhere', false, true), refusal);
    assert.throws(() => leases.authorize('writer', name, '/data', true, true), refusal);
  }, true);
});
