import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { newIdentity } from '../src/domain/identity.ts';
import { compilePlan } from '../src/plan/compiler.ts';
import { expectedFor, journalController, type CreationEngine } from '../src/run/controller.ts';
import type { RunRecord } from '../src/run/journal.ts';
import { openRunStore } from '../src/run/store.ts';
import { present } from './json.mts';

async function fixture(t: TestContext) {
  const tree = await realpath(await mkdtemp(join(tmpdir(), 'sbx-controller-')));
  t.after(() => rm(tree, { recursive: true, force: true }));
  await writeFile(join(tree, 'compose.yaml'), 'services:\n  api:\n    image: busybox:1.37\n');
  const plan = await compilePlan({ tree });
  const path = join(tree, 'records');
  await mkdir(path, { mode: 0o700 });
  const store = await openRunStore(path, { initialize: true });
  const record: RunRecord = {
    version: 1,
    id: newIdentity('run'),
    storeId: present(store.id),
    generation: newIdentity('generation'),
    tree,
    status: 'starting',
    createdAt: 1,
    expiresAt: null,
    engine: null,
    resources: [],
    processes: [],
  };
  const controller = (engine?: CreationEngine<object>) => journalController(store, record, engine, () => {}, plan);
  return { controller, record, store };
}
void test('an extension is on disk before it counts, and one that cannot be saved changes nothing', async (t) => {
  const { record, controller, store } = await fixture(t);
  record.expiresAt = 100;
  await store.save(record);
  const { run } = controller();
  assert.equal(await run.extend((current) => (current.expiresAt ?? 0) + 50), 150);
  assert.deepEqual([run.expiresAt, record.expiresAt, (await store.read(record.id)).expiresAt], [150, 150, 150]);
  const { save } = store;
  store.save = () => Promise.reject(new Error('disk full'));
  await assert.rejects(run.extend(() => 900), /disk full/);
  store.save = save;
  assert.deepEqual([run.expiresAt, (await store.read(record.id)).expiresAt], [150, 150]);
});
void test('journal keeps only verified live process identities and drains writes before close', async (t) => {
  const { record, controller, store } = await fixture(t);
  const scope = controller();
  const { run } = scope;
  await assert.rejects(run.pinEngine(), { code: 'ENGINE_UNAVAILABLE' });
  await assert.rejects(run.recordProcess({ pid: 0, start: '' }), TypeError);
  for (let pid = 1; pid <= 512; pid++) record.processes.push({ pid, start: 'fixture', state: 'recorded' });
  await assert.rejects(run.recordProcess({ pid: 1, start: 'changed' }), TypeError);
  await run.retireProcess({ pid: 1, start: 'changed' });
  await run.recordProcess({ pid: 513, start: 'new' });
  assert.equal(record.processes.length, 513);
  await run.retireProcess({ pid: 2, start: 'fixture' });
  const write = run.recordProcess({ pid: 514, start: 'next' });
  await scope.close();
  await write;
  const saved = await store.read(record.id);
  assert.equal(saved.processes.length, 513);
  assert.equal(saved.processes[0]?.pid, 1);
  assert.equal(saved.processes[1]?.pid, 3);
  assert.equal(saved.processes.at(-1)?.pid, 514);
  assert.throws(() => run.pinEngine(), { code: 'RUN_CLOSED' });
});
void test('engine identity and structured intents are checked before side effects and uncertain creations remain journaled', async (t) => {
  const { controller, record, store } = await fixture(t);
  let identity = '';
  let plans: object[] = [];
  let created = 0;
  const backend: CreationEngine<object> = {
    type: 'fake',
    async identify() {
      return identity;
    },
    async plan() {
      return plans;
    },
    async create() {
      created++;
      return { id: '' };
    },
    async start() {
      return [];
    },
    async inspect(_kind, id) {
      return { id, labels: {} };
    },
  };
  const { run } = controller(backend);
  await assert.rejects(run.pinEngine(), { code: 'ENGINE_UNAVAILABLE' });
  identity = 'one';
  await run.pinEngine();
  identity = 'another';
  await assert.rejects(run.pinEngine(), { code: 'ENGINE_CHANGED' });
  identity = 'one';
  await assert.rejects(run.inspectResource('network', 'unknown'), { code: 'OWNERSHIP_MISMATCH' });
  for (const invalid of [[], [{}, {}], [[]], [{ toJSON: () => null }]]) {
    plans = invalid;
    await assert.rejects(run.create('network', 'net'), { code: 'ENGINE_RESPONSE' });
  }
  assert.equal(created, 0);
  assert.deepEqual(record.resources, []);
  plans = [{ nested: { value: 'fixture-only' }, sealed: ['nested.value', 'missing.key.x', 'nested.unknown'] }];
  await assert.rejects(run.create('network', 'net'), { code: 'CREATION_UNCERTAIN' });
  const saved = await store.read(record.id);
  const intent = present(saved.resources[0]);
  assert.equal(intent.state, 'intent');
  assert.equal(created, 1);
  assert.throws(() => expectedFor(saved, intent), { code: 'CREATION_UNCERTAIN' });
  assert.doesNotMatch(JSON.stringify(intent), /fixture-only/);
  assert.match(JSON.stringify(intent), /sha256/);
  backend.create = async () => ({ id: 'created', stamp: 'stamp' });
  await assert.rejects(run.create('network', 'net2'), {code:'OWNERSHIP_MISMATCH'});
  await assert.rejects(run.inspectResource('network', 'created'), { code: 'OWNERSHIP_MISMATCH' });
  assert.deepEqual(run.resources(), [{ kind: 'network', logical: 'net2', id: 'created' }]);
});
