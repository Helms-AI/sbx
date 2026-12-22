import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';
import { commands, dispatch } from '../src/commands/index.ts';
import { field, json, listField, objectField, present } from './json.mts';

async function report() {
  const out: string[] = [];
  assert.equal(await dispatch(commands, ['capabilities', '--json'], { out: (line) => out.push(line) }), 0);
  return json(present(out[0]));
}

void test('capabilities lists what this version supports without reading a checkout or a store', async () => {
  const result = await report();
  const manifest = json(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.deepEqual([field(result, 'version'), field(result, 'packageVersion')], [1, field(manifest, 'version')]);
  assert.deepEqual(listField(result, 'commands'), commands.list().map(({ type }) => type));
  assert.deepEqual(objectField(result, 'features'), { watch: 1, detach: 1, lifetime: 1, logs: 1, exec: 1, usage: 1, imagePull: 1, signedApproval: 1, machine: 1, isolation: 1 });
  assert.deepEqual(listField(result, 'runtimes').map((row) => field(row, 'type')), ['apple', 'docker', 'kubernetes', 'native', 'podman']);
});

void test('capabilities names every published schema with its version', async () => {
  const files = (await readdir(new URL('../schema/', import.meta.url))).sort();
  assert.deepEqual(Object.values(objectField(await report(), 'schemas')).flat().sort(),
    files.map((file) => file.replace(/^[a-z-]+?-(v\d.*)\.json$/, '$1')).sort());
});
