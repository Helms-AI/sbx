import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { oldestNode, signCommand } from '../scripts/sign-release.mts';
import { publicKeyOf, releaseKeys, verifyCommand, verifyRelease } from '../scripts/verify-release.mts';
import { verifyEd25519Signature } from '../scripts/ensure-sbx.mts';
import { json, objectField } from './json.mts';

const version = '9.8.7-alpha.1';
const tarball = `ryanhelms-sbx-${version}.tgz`;
const encode = (key: KeyObject) => key.export({ format: 'der', type: 'pkcs8' }).toString('base64');

/** A release that a throwaway key signed. */
async function release(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'sbx-signed-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const [name, text] of [[tarball, 'the package'], [tarball + '.sha256', 'a digest'], ['installation.json', '{}']] as const) {
    await writeFile(join(directory, name), text);
  }
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const key = publicKeyOf(publicKey);
  const [out, errors]: [string[], string[]] = [[], []];
  const io = { out: (line: string) => out.push(line), error: (line: string) => errors.push(line) };
  const signed = (args: string[], secret: string | undefined = encode(privateKey)) => signCommand({ args, secret, ...io });
  assert.equal(await signed([directory, version, key]), 0, errors.join('\n'));
  const path = (name: string) => join(directory, name);
  /** Signs a manifest that the signing script would not write. */
  const forge = async (change: (manifest: Record<string, unknown>) => unknown) => {
    const manifest = objectField({ value: json(await readFile(path('release.json'), 'utf8')) }, 'value');
    const bytes = Buffer.from(JSON.stringify(change({ ...manifest })));
    await writeFile(path('release.json'), bytes);
    await writeFile(path('release.json.sig'), sign(null, bytes, privateKey).toString('base64'));
  };
  return { directory, path, key, publicKey, privateKey, signed, forge, io, out, errors };
}

void test('a signed release verifies offline, and names every file', async (t) => {
  const r = await release(t);
  const manifest = await verifyRelease(r.directory, version, [r.key]);
  assert.deepEqual([manifest.version, manifest.purpose, manifest.release, manifest.node], [1, 'sbx-release', version, '24.0.0']);
  assert.deepEqual(manifest.files.map(({ name }) => name), ['installation.json', tarball, tarball + '.sha256', tarball + '.sig'].sort());
  assert.match(manifest.keyId, /^[a-f0-9]{64}$/);
  assert.deepEqual(manifest.schemas['sandbox'], ['v1alpha1', 'v1alpha2']);
  assert.equal(Buffer.from(r.key, 'base64').length, 32);
  // The installer checks the package alone, with the same key.
  verifyEd25519Signature(await readFile(r.path(tarball)), await readFile(r.path(tarball + '.sig'), 'utf8'),
    r.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'), tarball);
  assert.equal(await verifyCommand({ args: [r.directory, version, r.key], ...r.io }), 0);
  assert.match(r.out.at(-1) ?? '', /4 files/);
});

void test('the oldest Node.js comes from the package, and an unclear range is refused', () => {
  assert.equal(oldestNode('26.x'), '26.0.0');
  assert.throws(() => oldestNode('>=24 <27'), /names no oldest version/);
});

void test('a field that a later release adds is ignored', async (t) => {
  const r = await release(t);
  await r.forge((manifest) => ({ ...manifest, later: true }));
  assert.equal((await verifyRelease(r.directory, version, [r.key])).release, version);
});

void test('any change to a release fails', async (t) => {
  const other = publicKeyOf(generateKeyPairSync('ed25519').publicKey);
  const cases: [string, RegExp, (r: Awaited<ReturnType<typeof release>>) => Promise<unknown>, { version?: string; keys?: string[] }?][] = [
    ['a changed file of the same size', /SHA-256/, (r) => writeFile(r.path(tarball), 'the PACKAGE')],
    ['a longer file', /size/, (r) => writeFile(r.path(tarball), 'the package and more')],
    ['a changed manifest', /signature/, async (r) => writeFile(r.path('release.json'), (await readFile(r.path('release.json'), 'utf8')).replace('24.0.0', '22.0.0'))],
    ['a changed signature', /signature/, async (r) => {
      const bytes = Buffer.from(await readFile(r.path('release.json.sig'), 'utf8'), 'base64');
      bytes[0] = (bytes[0] ?? 0) ^ 1;
      await writeFile(r.path('release.json.sig'), bytes.toString('base64'));
    }],
    ['a signature with text around it', /signature/, async (r) => writeFile(r.path('release.json.sig'), 'x ' + await readFile(r.path('release.json.sig'), 'utf8'))],
    ['another key', /signature/, async () => {}, { keys: [other] }],
    ['no key', /key/, async () => {}, { keys: [] }],
    ['a key of another length', /key/, async () => {}, { keys: ['bGl0'] }],
    ['another version', /version/, async () => {}, { version: '9.8.7' }],
    ['a missing file', /installation\.json/, (r) => rm(r.path('installation.json'))],
    ['an unlisted file', /extra/, (r) => writeFile(r.path('extra'), '')],
    ['no manifest', /release\.json/, (r) => rm(r.path('release.json'))],
    ['a link in place of a file', /regular/, async (r) => {
      await rm(r.path('installation.json'));
      await symlink(r.path(tarball), r.path('installation.json'));
    }],
    ['a duplicate name', /manifest/, (r) => r.forge((m) => ({ ...m, files: [1, 1].map(() => ({ name: 'x', size: 1, sha256: 'a'.repeat(64) })) }))],
    ['a path as a name', /manifest/, (r) => r.forge((m) => ({ ...m, files: [{ name: '../x', size: 1, sha256: 'a'.repeat(64) }] }))],
    ['a file without a digest', /manifest/, (r) => r.forge((m) => ({ ...m, files: [{ name: 'x', size: 1, sha256: 'x' }] }))],
    ['a file without a size', /manifest/, (r) => r.forge((m) => ({ ...m, files: [{ name: 'x', size: -1, sha256: 'a'.repeat(64) }] }))],
    ['no files', /manifest/, (r) => r.forge((m) => ({ ...m, files: [] }))],
    ['no schemas', /manifest/, (r) => r.forge(({ schemas: _schemas, ...m }) => m)],
    ['another format', /manifest/, (r) => r.forge((m) => ({ ...m, version: 2 }))],
    ['two newlines after the signature', /signature/, async (r) => writeFile(r.path('release.json.sig'), await readFile(r.path('release.json.sig'), 'utf8') + '\n')],
    ['another purpose', /manifest/, (r) => r.forge((m) => ({ ...m, purpose: 'other' }))],
    ['another key named', /manifest/, (r) => r.forge((m) => ({ ...m, keyId: '0'.repeat(64) }))],
    ['a manifest that is no object', /manifest/, (r) => r.forge(() => null)],
  ];
  await Promise.all(cases.map(async ([name, message, change, { version: wanted = version, keys } = {}]) => {
    const r = await release(t);
    await change(r);
    await assert.rejects(verifyRelease(r.directory, wanted, keys ?? [r.key]), message, name);
  }));
});

void test('signing refuses a key that is not the expected one, a wrong version and a signed folder', async (t) => {
  const r = await release(t);
  assert.equal(await r.signed([r.directory, version, r.key]), 1);
  assert.match(r.errors.pop() ?? '', /already/);
  for (const name of ['release.json', 'release.json.sig', tarball + '.sig']) await rm(r.path(name));
  const before = await readdir(r.directory);
  const other = encode(generateKeyPairSync('ed25519').privateKey);
  const { privateKey: elliptic } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const cases: [string[], string | undefined, RegExp, number][] = [
    [[r.directory, version, r.key], other, /not the expected key/, 1],
    [[r.directory, version, r.key], encode(elliptic), /Ed25519/, 1],
    [[r.directory, version, r.key], 'bGl0', /key/, 1],
    [[r.directory, version, r.key], '', /SBX_RELEASE_KEY/, 1],
    // A real release needs a key that sbx itself names.
    [[r.directory, version], encode(r.privateKey), /not the expected key/, 1],
    [[r.directory, '9.8.7', r.key], encode(r.privateKey), /9\.8\.7\.tgz/, 1],
    [[r.directory, 'latest', r.key], encode(r.privateKey), /Usage/, 2],
    [[], encode(r.privateKey), /Usage/, 2],
  ];
  for (const [args, secret, message, code] of cases) {
    assert.equal(await r.signed(args, secret), code, args.join(' '));
    const said = r.errors.pop() ?? '';
    assert.match(said, message);
    if (secret) assert.ok(!said.includes(secret), 'the key is never printed');
  }
  await mkdir(r.path('folder'));
  assert.equal(await r.signed([r.directory, version, r.key]), 1);
  await rm(r.path('folder'), { recursive: true });
  assert.deepEqual(await readdir(r.directory), before, 'a refusal writes nothing');
});

void test('the verify command explains a failure and its usage', async (t) => {
  const r = await release(t);
  await writeFile(r.path(tarball), 'the PACKAGE');
  assert.equal(await verifyCommand({ args: [r.directory, version, r.key], ...r.io }), 1);
  assert.match(r.errors.pop() ?? '', /SHA-256/);
  for (const args of [[], [r.directory], [r.directory, version, r.key, 'x']]) assert.equal(await verifyCommand({ args, ...r.io }), 2);
  // The keys in the script are the default.
  assert.equal(await verifyCommand({ args: [r.directory, version], ...r.io }), 1);
  assert.ok(releaseKeys.length);
  assert.ok(releaseKeys.every((key) => Buffer.from(key, 'base64').length === 32));
});
