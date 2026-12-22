import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/sbx.ts', import.meta.url));
const fixture = (name: string): URL => new URL('./fixtures/compatibility/' + name, import.meta.url);
const store = '11111111-1111-4111-8111-111111111111';
const run = '22222222-2222-4222-8222-222222222222';
const generation = '33333333-3333-4333-8333-333333333333';

interface VolumeCase {
  readonly source: string;
  readonly id: string;
  readonly stamp: string | null;
  readonly lease: string | null;
  readonly state: 'pending' | 'retained' | 'attached';
}

const volumes: readonly VolumeCase[] = [
  { source: 'data', id: '44444444-4444-4444-8444-444444444444', stamp: null, lease: null, state: 'pending' },
  { source: 'archive', id: '55555555-5555-4555-8555-555555555555', stamp: 'v1', lease: null, state: 'retained' },
  { source: 'work', id: '66666666-6666-4666-8666-666666666666', stamp: 'v2', lease: run, state: 'attached' },
];

// Build v1 files independently of the current production writers and digest helpers.
async function installRecords(path: string, tree: string): Promise<void> {
  const info = await stat(path, { bigint: true });
  const directory = { path, device: String(info.dev), inode: String(info.ino), owner: Number(info.uid) };
  const save = (name: string, data: object): Promise<void> =>
    writeFile(join(path, name + '.json'), JSON.stringify(data), { mode: 0o600 });
  await save('.store', { version: 1, id: store, directory });
  const volumeKeys: string[] = [];
  for (const { source, id, stamp, lease } of volumes) {
    const scope = { engine: 'fixture', profile: null, source, store, tree };
    const key = createHash('sha256').update(JSON.stringify(scope)).digest('hex');
    await save('volume-' + key, { version: 1, ...scope, id, generation, stamp, lease });
    if (lease) volumeKeys.push(key);
  }
  const common = { version: 1, storeId: store, tree, generation, resources: [], processes: [], expiresAt: null };
  await save(run, { ...common, id: run, engine: 'fixture', status: 'stopping', createdAt: 2, volumeKeys });
  const legacy = '77777777-7777-4777-8777-777777777777';
  await save(legacy, { ...common, id: legacy, engine: null, status: 'stopped', createdAt: 1 });
}

await test('CLI preserves the v1 plan, approval scope and historical journals', async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'sbx-baseline-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const tree = join(home, 'tree');
  const runs = join(home, 'runs');
  const grants = join(home, 'grants');
  for (const path of [tree, runs, grants]) await mkdir(path, { mode: 0o700 });
  await copyFile(fixture('sandbox.yaml'), join(tree, 'sandbox.yaml'));
  await installRecords(runs, tree);
  const execute = (...args: string[]): string => {
    const start = performance.now();
    const result = execFileSync(process.execPath, [cli, ...args], {
      cwd: tree, encoding: 'utf8', timeout: 60000,
      env: { HOME: home, XDG_CONFIG_HOME: join(home, 'config'), PATH: process.env['PATH'] },
    });
    t.diagnostic(args[0] + ' ' + Math.round(performance.now() - start) + ' ms');
    return result;
  };
  assert.match(execute('--help'), /sbx plan/);
  assert.deepEqual(JSON.parse(execute('plan', '--json')), JSON.parse(await readFile(fixture('plan.json'), 'utf8')));
  const review: unknown = JSON.parse(execute('trust', 'review', '--grant-store', grants, '--json'));
  assert.ok(review && typeof review === 'object' && 'capabilities' in review);
  const baseline: unknown = JSON.parse((await readFile(fixture('grants.json'), 'utf8')).replace('"<tree>"', JSON.stringify(tree)));
  assert.ok(Array.isArray(baseline));
  // The baseline is unchanged. Since `sbx exec`, a review also says that commands can be started in each service.
  assert.deepEqual(review.capabilities, [...(baseline as unknown[]), { kind: 'exec', id: 'db', scope: { command: 'any', confinement: 'container' } }]);
  const flags = ['--run-store', runs, '--json'];
  const inventory: unknown = JSON.parse(execute('volume', 'ls', ...flags));
  assert.ok(inventory && typeof inventory === 'object' && 'volumes' in inventory && Array.isArray(inventory.volumes));
  assert.deepEqual(new Set<unknown>(inventory.volumes), new Set(volumes.map(({ source, id, lease, state }) =>
    ({ source, id, profile: null, lease, state }))));
  const listing: unknown = JSON.parse(execute('ls', ...flags));
  assert.ok(listing && typeof listing === 'object' && 'pending' in listing && 'runs' in listing);
  assert.deepEqual(listing.pending, [run]);
  assert.ok(Array.isArray(listing.runs) && listing.runs.length === 2);
  const status: unknown = JSON.parse(execute('status', run, ...flags));
  assert.ok(status && typeof status === 'object' && 'run' in status);
  assert.ok(status.run && typeof status.run === 'object' && 'status' in status.run && status.run.status === 'stopping');
});
