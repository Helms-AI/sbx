import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { once } from 'node:events';
import { unlinkSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { addApprover, findApprover, listApprovers, readPublicKey, removeApprover, useOnce } from '../src/trust/approvers.ts';
import { openGrantStore } from '../src/store/index.ts';
import { checkTrust, enrollSigned, reviewTrust, revokeTrust } from '../src/trust/index.ts';
import { readApproval } from '../src/trust/signed.ts';
import { field, json, textField } from './json.mts';

const launcher = fileURLToPath(new URL('../bin/sbx.ts', import.meta.url));
const driver = fileURLToPath(new URL('./fixtures/terminal.py', import.meta.url));
const pemOf = (key: KeyObject) => key.export({ type: 'spki', format: 'pem' }).toString();
const keyPair = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { privateKey, pem: pemOf(publicKey), fingerprint: readPublicKey(pemOf(publicKey)).fingerprint };
};
type Pair = ReturnType<typeof keyPair>;
const codeOf = (error: unknown) => (error instanceof Error && 'code' in error ? error.code : undefined);
let count = 0;
const nonce = () => `one-time-value-${String(++count).padStart(12, '0')}`;

function envelope({ privateKey, fingerprint }: Pair, payload: object | string): string {
  const bytes = Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload));
  return JSON.stringify({ version: 1, approver: fingerprint, payload: bytes.toString('base64'), signature: sign('sha256', bytes, privateKey).toString('base64') });
}

async function fixture(t: TestContext) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-signed-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const [grants, tree, other] = [join(base, 'grants'), join(base, 'tree'), join(base, 'other')];
  await Promise.all([grants, tree, other].map((path) => mkdir(path, { mode: 0o700 })));
  const configure = (path: string, image = 'lamp:1') => writeFile(join(path, 'sandbox.yaml'), JSON.stringify({
    apiVersion: 'sandbox/v1alpha1', source: { kind: 'overlay' }, services: { lamp: { run: 'container', workload: { image } } },
  }));
  await Promise.all([configure(tree), configure(other)]);
  const store = await openGrantStore(grants, []);
  const app = keyPair();
  await addApprover(store, 'Workshop', app.pem, 0);
  const authority = { launcher, grantStore: grants };
  async function payload(path = tree, change: object = {}) {
    const { reviewId, project } = await reviewTrust({ tree: path }, authority);
    return { version: 1, purpose: 'sbx-trust-approval', reviewId, project, nonce: nonce(), expiresAt: new Date(Date.now() + 300_000).toISOString(), ...change };
  }
  const enroll = (text: string, clock?: () => number, path = tree) => enrollSigned({ tree: path }, authority, text, clock);
  const enrolled = () => checkTrust({ tree }, authority).then(() => true, (error: unknown) => {
    assert.equal(codeOf(error), 'TRUST_NOT_ENROLLED');
    return false;
  });
  const used = async () => (await readdir(grants)).filter((name) => name.startsWith('used-')).length;
  return { base, grants, tree, other, configure, store, app, authority, payload, enroll, enrolled, used };
}

void test('a signature made by CryptoKit is read as it was signed', async (t) => {
  const { store } = await fixture(t);
  // Made once with P256.Signing on macOS, as Workshop makes it in the Secure Enclave.
  const vector = {
    publicKey: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEHBHjFDnhars8cxTMEWOoapJ+L9art+/PR8gawTtfjP9/DeCeEgsgmCuUeobRgXl066k2Z/lXcmt0IyPNDFw67g==',
    payload: 'eyJ2ZXJzaW9uIjoxLCJwdXJwb3NlIjoic2J4LXRydXN0LWFwcHJvdmFsIiwicmV2aWV3SWQiOiJhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhIiwicHJvamVjdCI6ImJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmIiLCJub25jZSI6IlptbDRaV1F0ZG1WamRHOXlMVzV2Ym1ObExUQXgiLCJleHBpcmVzQXQiOiIyMDI2LTEyLTIyVDIxOjM1OjAwLjAwMFoifQ==',
    signature: 'MEUCIQD233xWPv8e+f9m1kKMbJVIlA7L4vtIpvQ2qbQGIAgl6AIgYMcxUoQHauAIRs/3JAgo7bLqr18vEejarSKnAFPnQfI=',
  };
  const pem = `-----BEGIN PUBLIC KEY-----\n${vector.publicKey}\n-----END PUBLIC KEY-----\n`;
  const { fingerprint } = await addApprover(store, 'CryptoKit', pem, 0);
  const text = JSON.stringify({ version: 1, approver: fingerprint, payload: vector.payload, signature: vector.signature });
  const read = await readApproval(store, text, Date.parse('2026-12-22T21:30:00Z'));
  assert.deepEqual([read.reviewId, read.project, read.nonce, read.approver.name], ['a'.repeat(64), 'b'.repeat(64), 'Zml4ZWQtdmVjdG9yLW5vbmNlLTAx', 'CryptoKit']);
});

void test('a signed approval enrolls once, and never again', async (t) => {
  const f = await fixture(t);
  const first = envelope(f.app, await f.payload());
  const receipt = await f.enroll(first);
  assert.deepEqual([receipt.enrolled, receipt.approvedBy], [true, { name: 'Workshop', fingerprint: f.app.fingerprint }]);
  assert.equal(await f.enrolled(), true);
  await assert.rejects(f.enroll(first), { code: 'TRUST_APPROVAL_USED' });
  await revokeTrust(f.tree, f.authority);
  await assert.rejects(f.enroll(first), { code: 'TRUST_APPROVAL_USED' });
  assert.equal(await f.enrolled(), false);

  // The same one-time value under a new signature is still the same approval.
  const payload = await f.payload();
  await f.enroll(envelope(f.app, payload));
  await assert.rejects(f.enroll(envelope(f.app, payload)), { code: 'TRUST_APPROVAL_USED' });
});

void test('of two enrollments with one approval, one succeeds', async (t) => {
  const f = await fixture(t);
  const text = envelope(f.app, await f.payload());
  const results = await Promise.allSettled([f.enroll(text), f.enroll(text)]);
  assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
  assert.deepEqual(results.flatMap((result) => (result.status === 'rejected' ? [codeOf(result.reason)] : [])), ['TRUST_APPROVAL_USED']);
});

void test('an app removed while the plan compiles can no longer approve it', async (t) => {
  const f = await fixture(t);
  let calls = 0;
  const clock = () => {
    // The second reading follows the compilation.
    if (++calls === 2) unlinkSync(join(f.grants, `approver-${f.app.fingerprint}.json`));
    return Date.now();
  };
  await assert.rejects(f.enroll(envelope(f.app, await f.payload()), clock), { code: 'TRUST_APPROVER_UNKNOWN' });
  assert.deepEqual([await f.enrolled(), await f.used()], [false, 0]);
});

void test('knowing the review ID does not approve anything', async (t) => {
  const f = await fixture(t);
  const good = await f.payload();
  const stranger = keyPair();
  const signed = envelope(f.app, good);
  const altered = (change: object) => {
    const bytes = Buffer.from(JSON.stringify({ ...good, ...change })).toString('base64');
    return signed.replace(/"payload":"[^"]+"/, `"payload":"${bytes}"`);
  };
  const cases: [string, string][] = [
    [good.reviewId, 'TRUST_APPROVAL_INVALID'], ['{}', 'TRUST_APPROVAL_INVALID'], [JSON.stringify(good), 'TRUST_APPROVAL_INVALID'],
    [envelope(stranger, good), 'TRUST_APPROVER_UNKNOWN'],
    // Signed by a stranger who claims the registered key.
    [envelope({ ...stranger, fingerprint: f.app.fingerprint }, good), 'TRUST_APPROVAL_INVALID'],
    ...[{ reviewId: 'c'.repeat(64) }, { project: 'c'.repeat(64) }, { nonce: nonce() }, { expiresAt: new Date(Date.now() + 400_000).toISOString() }]
      .map((change): [string, string] => [altered(change), 'TRUST_APPROVAL_INVALID']),
    // Signed by the app, but not an approval of this review.
    [envelope(f.app, 'not json'), 'TRUST_APPROVAL_INVALID'], [envelope(f.app, { ...good, purpose: 'another' }), 'TRUST_APPROVAL_INVALID'],
    [envelope(f.app, { ...good, extra: 1 }), 'TRUST_APPROVAL_INVALID'], [envelope(f.app, { ...good, nonce: 'short' }), 'TRUST_APPROVAL_INVALID'],
    [envelope(f.app, { ...good, expiresAt: '2026-99-99T00:00:00Z' }), 'TRUST_APPROVAL_INVALID'],
    [envelope(f.app, { ...good, expiresAt: new Date(Date.now() - 1).toISOString() }), 'TRUST_APPROVAL_EXPIRED'],
    [envelope(f.app, { ...good, expiresAt: new Date(Date.now() + 700_000).toISOString() }), 'TRUST_APPROVAL_EXPIRED'],
    [envelope(f.app, await f.payload(f.other)), 'TRUST_APPROVAL_PROJECT'],
    [envelope(f.app, { ...good, reviewId: 'c'.repeat(64) }), 'TRUST_REVIEW_CHANGED'],
  ];
  for (const [text, code] of cases) await assert.rejects(f.enroll(text), { code }, `${code}: ${text}`);
  assert.deepEqual([await f.enrolled(), await f.used()], [false, 0]);

  // Nothing above used it up. It ends when the plan changes, or when it expires while the plan compiles.
  let calls = 0;
  await assert.rejects(f.enroll(signed, () => Date.now() + (calls++ ? 301_000 : 0)), { code: 'TRUST_APPROVAL_EXPIRED' });
  await f.configure(f.tree, 'lamp:2');
  await assert.rejects(f.enroll(signed), { code: 'TRUST_REVIEW_CHANGED' });
  await f.configure(f.tree);
  await removeApprover(f.store, f.app.fingerprint);
  await assert.rejects(f.enroll(signed), { code: 'TRUST_APPROVER_UNKNOWN' });
  await addApprover(f.store, 'Workshop', f.app.pem, 0);
  assert.equal((await f.enroll(signed)).enrolled, true);
});

void test('an approval replayed after a newer one leaves the newer grant alone', async (t) => {
  const f = await fixture(t);
  const old = envelope(f.app, await f.payload());
  await f.enroll(old);
  await f.configure(f.tree, 'lamp:2');
  const { grantId } = await f.enroll(envelope(f.app, await f.payload()));
  await f.configure(f.tree);
  await assert.rejects(f.enroll(old), { code: 'TRUST_APPROVAL_USED' });
  await f.configure(f.tree, 'lamp:2');
  assert.equal((await checkTrust({ tree: f.tree }, f.authority)).grantId, grantId);
});

void test('only a P-256 public key can be registered, once and under a plain name', async (t) => {
  const f = await fixture(t);
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  for (const pem of ['', 'x', privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), pemOf(generateKeyPairSync('ed25519').publicKey),
    pemOf(generateKeyPairSync('ec', { namedCurve: 'P-384' }).publicKey), '-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----']) {
    await assert.rejects(addApprover(f.store, 'App', pem, 0), { code: 'TRUST_APPROVER_KEY' });
  }
  await assert.rejects(addApprover(f.store, 'Again', f.app.pem, 0), { code: 'TRUST_APPROVER_KEY' });
  for (const name of ['', ' x', 'a\u001b[2J', 'x'.repeat(65)]) await assert.rejects(addApprover(f.store, name, keyPair().pem, 0), { code: 'TRUST_APPROVER_KEY' });
  assert.deepEqual((await listApprovers(f.store)).map(({ name }) => name), ['Workshop']);
  for (const wrong of ['x', '../grants', 'd'.repeat(64)]) await assert.rejects(removeApprover(f.store, wrong), { code: 'TRUST_APPROVER_UNKNOWN' });

  // A record that others could have written is not believed, and can still be removed.
  const path = join(f.grants, `approver-${f.app.fingerprint}.json`);
  await chmod(path, 0o644);
  await assert.rejects(findApprover(f.store, f.app.fingerprint), { code: 'TRUST_STORE' });
  await chmod(path, 0o600);
  for (const text of ['{', JSON.stringify({ name: 'Workshop', publicKey: 'x', addedAt: 'x' }), JSON.stringify({ name: 'Workshop', publicKey: keyPair().pem, addedAt: 'x' })]) {
    await writeFile(path, text);
    // Named, so that a person can remove it.
    await assert.rejects(listApprovers(f.store), { code: 'TRUST_STORE', message: new RegExp(f.app.fingerprint) });
  }
  await removeApprover(f.store, f.app.fingerprint);
  assert.deepEqual(await listApprovers(f.store), []);
});

void test('a used value is forgotten only long after it has expired', async (t) => {
  const f = await fixture(t);
  const hour = 3_600_000;
  const once = (value: string, expiresAt: number, now: number) => useOnce(f.store, { fingerprint: f.app.fingerprint, nonce: value, expiresAt }, now);
  await once('a', 1_000, 0);
  await writeFile(join(f.grants, `used-${'e'.repeat(64)}.json`), '{', { mode: 0o600 });
  await once('b', 2_000 + hour, 1_000 + hour);
  assert.equal(await f.used(), 3);
  await assert.rejects(once('a', 1_000, 0), { code: 'TRUST_APPROVAL_USED' });
  await once('c', 3_000 + hour, 1_001 + hour);
  assert.equal(await f.used(), 3);
});

void test('the commands register an app at a terminal only, and enroll with its approval', async (t) => {
  const f = await fixture(t);
  const app = keyPair();
  const keyFile = join(f.base, 'app.pem');
  await writeFile(keyFile, app.pem);
  const store = ['--grant-store', f.grants];
  async function run(command: string, args: string[], input = '') {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const text = { out: '', err: '' };
    child.stdout.setEncoding('utf8').on('data', (part: string) => { text.out += part; });
    child.stderr.setEncoding('utf8').on('data', (part: string) => { text.err += part; });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    await once(child, 'close');
    return { code: child.exitCode, ...text };
  }
  const sbx = (args: string[], input?: string) => run(process.execPath, [launcher, ...args, ...store], input);
  async function terminal(args: string[], prompt: string, answer: string) {
    const { out } = await run('python3', [driver, JSON.stringify([['expect', prompt], ['send', answer + '\r']]), process.execPath, launcher, ...args, ...store]);
    return { code: field(json(out), 'code'), output: textField(json(out), 'output') };
  }
  const add = ['approver', 'add', 'Test app', '--key', keyFile];
  const refused = await sbx(add, app.fingerprint + '\n');
  assert.equal(refused.code, 2);
  assert.match(refused.err, /TRUST_OPERATOR_REQUIRED/);
  const mistaken = await terminal(add, 'app shows: ', f.app.fingerprint);
  assert.equal(mistaken.code, 2);
  assert.ok(!mistaken.output.includes(app.fingerprint), 'the right fingerprint is not given away');
  assert.equal((await listApprovers(f.store)).length, 1);
  assert.equal((await terminal(add, 'app shows: ', app.fingerprint)).code, 0);

  const hostile = await terminal(['approver', 'add', 'x\u001b[2J', '--key', keyFile], 'TRUST_APPROVER_KEY', '');
  assert.ok(!hostile.output.includes('\u001b[2J'), 'a name is checked before it is shown');
  // Another record that is damaged does not get in the way.
  const damaged = join(f.grants, `approver-${'e'.repeat(64)}.json`);
  await writeFile(damaged, '{', { mode: 0o600 });
  const beside = keyPair();
  await writeFile(keyFile, beside.pem);
  assert.equal((await terminal(['approver', 'add', 'Beside', '--key', keyFile], 'app shows: ', beside.fingerprint)).code, 0);
  assert.equal((await terminal(['approver', 'remove', beside.fingerprint], 'approving plans: ', 'remove')).code, 0);
  assert.match((await sbx(['approver', 'ls'])).err, /e{64}/);
  assert.equal((await terminal(['approver', 'remove', 'e'.repeat(64)], 'approving plans: ', 'remove')).code, 0);

  const enroll = ['trust', 'enroll', '--tree', f.tree, '--approval'];
  const piped = await sbx([...enroll, '-'], envelope(app, await f.payload()));
  assert.equal(piped.code, 0, piped.err);
  assert.equal(textField(json(piped.out), 'approvedBy', 'name'), 'Test app');
  const file = join(f.base, 'approval.json');
  await writeFile(file, envelope(app, await f.payload()));
  assert.equal((await sbx([...enroll, file])).code, 0);
  for (const [path, input] of [['-', 'x'.repeat(9_000)], [join(f.base, 'absent'), '']] as const) {
    assert.match((await sbx([...enroll, path], input)).err, /TRUST_APPROVAL_INVALID/);
  }
  const remove = ['approver', 'remove', app.fingerprint];
  assert.match((await sbx(remove, 'remove\n')).err, /TRUST_OPERATOR_REQUIRED/);
  assert.equal((await terminal(remove, 'approving plans: ', 'no')).code, 2);
  assert.equal((await terminal(remove, 'approving plans: ', 'remove')).code, 0);
  assert.deepEqual((json((await sbx(['approver', 'ls'])).out)), { version: 1, approvers: await listApprovers(f.store) });
  assert.equal((await listApprovers(f.store)).length, 1);
});
