import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { dockerBackend } from '../src/run/docker.ts';
import { RunError } from '../src/run/errors.ts';
import { imagePlatforms, parseImageReference, pullEngine, pullImage } from '../src/run/image-pull.ts';
import { selectedProfile } from '../src/run/profile.ts';
import { enrollTrust, reviewTrust } from '../src/trust/index.ts';
import { json, present, textField } from './json.mts';

const launcher = fileURLToPath(new URL('../bin/sbx.ts', import.meta.url));
const digest = 'sha256:' + 'a'.repeat(64);
const other = 'sha256:' + 'b'.repeat(64);
const id = 'sha256:' + 'c'.repeat(64);
const reference = 'example.test/kiln/lamp@' + digest;
const done = [
  { status: 'Pulling from kiln/lamp', id: reference },
  { status: 'Pulling fs layer', progressDetail: {}, id: '58dee6a49ef1' },
  { status: 'Downloading', progressDetail: { current: 5, total: 20 }, id: '58dee6a49ef1' },
  { status: 'Download complete', progressDetail: { hidecounts: true }, id: '58dee6a49ef1' },
  { status: 'Digest: ' + digest },
];

type Reply = (response: ServerResponse) => void | Promise<void>;
const lines = (...events: object[]): Reply => (response) => { response.writeHead(200).end(events.map((event) => JSON.stringify(event) + '\r\n').join('')); };
const refusal = (status: number, message: string): Reply => (response) => { response.writeHead(status).end(JSON.stringify({ message })); };

// An engine that holds nothing until a pull succeeds.
async function engineFixture(t: TestContext) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-pull-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const socket = join(base, 's');
  const calls: string[] = [];
  const state: { engine: string; reply: Reply; held: object | undefined; after: object } = {
    engine: 'fixture',
    reply: lines(...done), held: undefined, after: { Id: id, Os: 'linux', RepoDigests: ['example.test/kiln/lamp@' + digest] },
  };
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://fixture.invalid');
    const path = url.pathname.replace(/^\/v[\d.]+/, '');
    calls.push(`${request.method} ${path}${url.search}`);
    request.resume();
    if (path === '/info') {
      response.end(JSON.stringify({ ServerVersion: '28.0.0', ID: state.engine, OSType: 'linux', OperatingSystem: 'Docker Desktop' }));
    } else if (path === '/images/create') {
      void Promise.resolve(state.reply(response)).then(() => { state.held = state.after; });
    } else if (path.startsWith('/images/') && state.held) response.end(JSON.stringify(state.held));
    else response.writeHead(404).end('{}');
  });
  server.listen(socket);
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const pulls = () => calls.filter((call) => call.startsWith('POST'));
  return { base, socket, server, calls, pulls, state };
}

async function fixture(t: TestContext, image = reference, engineOptions?: object) {
  const engine = await engineFixture(t);
  const [tree, grants] = [join(engine.base, 'tree'), join(engine.base, 'grants')];
  await Promise.all([tree, grants].map((path) => mkdir(path, { mode: 0o700 })));
  await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify({
    apiVersion: 'sandbox/v1alpha1', source: { kind: 'overlay' },
    services: { lamp: { run: 'container', workload: { image }, ...(engineOptions && { engineOptions }) } },
  }));
  const authority = { launcher, grantStore: grants };
  await enrollTrust({ tree }, authority, (await reviewTrust({ tree }, authority)).reviewId);
  const written: ReturnType<typeof json>[] = [];
  const values = { tree, 'grant-store': grants, 'docker-socket': engine.socket };
  const pull = (wanted = reference, signal = new AbortController().signal) =>
    pullImage({ values, reference: wanted, launcher, signal, write: (line) => { written.push(json(line)); } });
  return { ...engine, tree, grants, values, written, pull };
}

void test('only an exact digest names an image to pull', () => {
  assert.deepEqual(parseImageReference(reference), { name: 'example.test/kiln/lamp', digest });
  // The digest decides, so a tag beside it is not sent.
  assert.deepEqual(parseImageReference('localhost:5000/lamp:1.2@' + digest), { name: 'localhost:5000/lamp', digest });
  for (const bad of ['lamp', 'lamp:1.2', 'lamp@sha256:abc', '@' + digest, 'lamp@' + digest + '0', 'lamp@' + digest.toUpperCase(),
    'lamp?x=1@' + digest, '../lamp@' + digest, 'https://a/b@' + digest, 'lamp @' + digest, 'x'.repeat(600) + '@' + digest]) {
    assert.throws(() => parseImageReference(bad), { code: 'IMAGE_REFERENCE' }, bad);
  }
});

void test('an approved digest is pulled once, with progress and the exact ID', async (t) => {
  const f = await fixture(t);
  // The engine splits its lines anywhere.
  f.state.reply = async (response) => {
    response.writeHead(200);
    for (const part of done.map((event) => JSON.stringify(event) + '\n').join('').match(/[^]{1,37}/g) ?? []) {
      response.write(part);
      await delay(5);
    }
    response.end();
  };
  await f.pull();
  assert.deepEqual(f.pulls(), [`POST /images/create?fromImage=${encodeURIComponent('example.test/kiln/lamp')}&tag=${encodeURIComponent(digest)}`]);
  assert.deepEqual(f.written.at(-1), { version: 1, type: 'result', reference, digest, id, pulled: true });
  const progress = f.written.slice(0, -1);
  assert.ok(progress.length > 0);
  assert.deepEqual(progress[0], { version: 1, type: 'progress', reference, layers: 1, layersDownloaded: 0, downloadedBytes: 0, totalBytes: null });

  f.written.length = 0;
  await f.pull();
  assert.deepEqual(f.written, [{ version: 1, type: 'result', reference, digest, id, pulled: false }]);
  assert.equal(f.pulls().length, 1, 'an image the engine holds needs no registry');
});

void test('a reference outside the approval never reaches the engine', async (t) => {
  const f = await fixture(t);
  for (const wanted of ['example.test/kiln/lamp@' + other, 'example.test/kiln/moth@' + digest, 'docker.io/' + reference, 'example.test/kiln/lamp:1@' + digest]) {
    await assert.rejects(f.pull(wanted), { code: 'TRUST_IMAGE' }, wanted);
  }
  assert.deepEqual([f.calls, f.written], [[], []]);
  // Approving a tag does not approve a pull.
  const tagged = await fixture(t, 'lamp:1.2');
  await assert.rejects(tagged.pull('lamp:1.2'), { code: 'IMAGE_REFERENCE' });
  // A plan that changed since its approval is refused too.
  await writeFile(join(f.tree, 'sandbox.yaml'), JSON.stringify({
    apiVersion: 'sandbox/v1alpha1', source: { kind: 'overlay' },
    services: { lamp: { run: 'container', workload: { image: 'example.test/kiln/lamp@' + other } } },
  }));
  await assert.rejects(f.pull('example.test/kiln/lamp@' + other), { code: 'TRUST_IMAGE' });
  assert.deepEqual([f.calls, tagged.calls], [[], []]);
});

void test('an image that a plug-in or a build supplies is not one to pull', () => {
  const containers = [
    { id: 'plug', image: reference, imageSource: { source: 'pack' } }, { id: 'made', image: reference, build: { context: '.' } },
    { id: 'lamp', image: reference }, { id: 'moth', image: reference }, { id: 'web', image: 'web' },
  ];
  const workloads = [{ id: 'moth', engineOptions: { docker: { platform: 'linux/amd64' }, podman: {} } }];
  assert.deepEqual(imagePlatforms({ capabilities: { containers }, workloads }, reference, 'docker'), [undefined, 'linux/amd64']);
  assert.deepEqual(imagePlatforms({ capabilities: { containers }, workloads }, reference, 'podman'), [undefined]);
  assert.deepEqual(imagePlatforms({ capabilities: { containers: containers.slice(0, 2) }, workloads }, reference, 'docker'), []);
  // Virtual machines start from an image of sbx's own, which no container names. Any other reference still needs one.
  const engineImage = 'example.test/engine@' + digest;
  assert.deepEqual(imagePlatforms({ capabilities: { containers }, workloads }, engineImage, 'apple', engineImage), [undefined]);
  assert.deepEqual(imagePlatforms({ capabilities: { containers: [] }, workloads: [] }, engineImage, 'apple', engineImage), []);
  assert.deepEqual(imagePlatforms({ capabilities: { containers }, workloads }, engineImage, 'docker'), []);
  assert.deepEqual(imagePlatforms({ capabilities: { containers }, workloads }, 'example.test/other@' + digest, 'apple', engineImage), []);
});

void test('the platform a workload asks for is pulled, even when the engine holds the digest', async (t) => {
  const f = await fixture(t, reference, { docker: { platform: 'linux/amd64' } });
  f.state.held = f.state.after;
  await f.pull();
  assert.match(f.pulls()[0] ?? '', /&platform=linux%2Famd64$/);
});

void test('a pull that fails says why and never reports a result', async (t) => {
  const f = await fixture(t);
  const cases: [Reply, string, RegExp][] = [
    // Status 200 is not success: the failure is a line of the stream.
    [lines(...done.slice(0, 2), { errorDetail: { message: 'toomanyrequests: You have reached your pull rate limit' }, error: 'x' }), 'IMAGE_PULL_FAILED', /limit/],
    [lines({ error: 'proxy http://user:hunter2@proxy.test refused' }), 'IMAGE_PULL_FAILED', /could not pull/],
    [refusal(404, 'pull access denied for kiln/lamp, repository does not exist or may require \'docker login\''), 'IMAGE_PULL_FAILED', /credentials/],
    [refusal(404, 'failed to resolve reference: not found'), 'IMAGE_PULL_FAILED', /does not hold/],
    [refusal(404, 'no matching manifest for linux/sparc in the manifest list entries: not found'), 'IMAGE_PULL_FAILED', /platform/],
    [(response) => { response.writeHead(500).end('not json'); }, 'IMAGE_PULL_FAILED', /could not pull/],
    [(response) => { response.writeHead(200).end('{"status":"Pull'); }, 'ENGINE_RESPONSE', /./],
    [(response) => { response.writeHead(200).end('x'.repeat(70_000)); }, 'ENGINE_RESPONSE', /./],
    [(response) => { response.writeHead(200).write('{"status":"a"}\n'); setTimeout(() => response.destroy(), 20); }, 'ENGINE_UNAVAILABLE', /./],
  ];
  for (const [reply, code, message] of cases) {
    f.state.reply = async (response) => { await reply(response); await new Promise(() => {}); };
    await assert.rejects(f.pull(), (error) => {
      assert.ok(error instanceof RunError);
      assert.equal(error.code, code);
      assert.match(error.message, message);
      assert.doesNotMatch(error.message, /hunter2/);
      return true;
    });
  }
  assert.ok(!f.written.some((line) => textField(line, 'type') === 'result'));
});

void test('a long pull succeeds although the engine has closed the idle connection', async (t) => {
  const f = await fixture(t);
  f.state.reply = async (response) => {
    f.server.closeIdleConnections();
    response.writeHead(200).write(JSON.stringify(done[1]) + '\n');
    await delay(100);
    response.end();
  };
  await f.pull();
  assert.equal(textField(present(f.written.at(-1)), 'type'), 'result');
});

void test('progress counts layers whatever the engine leaves out', async (t) => {
  const f = await engineFixture(t);
  const [first, second, image] = ['1'.repeat(12), '2'.repeat(12), '3'.repeat(64)];
  f.state.reply = lines(
    { id: first, status: 'Already exists' }, { id: second, status: 'Downloading' },
    { id: second, status: 'Downloading', progressDetail: { current: -1, total: 'x' } },
    { id: second, status: 'Downloading', progressDetail: { current: 7, total: 9 } },
    { id: second, status: 'Extracting', progressDetail: { current: 1, total: 99 } },
    { id: second, status: 'Pull complete' }, { id: second, status: 'Downloading', progressDetail: { current: 1, total: 9 } },
    // Podman names the finished image like this. It is not a layer.
    { id: image, status: 'Download complete' }, { id: first }, {},
  );
  const api = dockerBackend(f.socket);
  t.after(() => api.close());
  const seen: unknown[] = [];
  await api.pull({ name: 'lamp', digest }, { signal: new AbortController().signal }, (progress) => { seen.push(progress); });
  const start = { layers: 2, layersDownloaded: 1, downloadedBytes: 0, totalBytes: null };
  const sized = { ...start, downloadedBytes: 7, totalBytes: 9 };
  const finished = { layers: 2, layersDownloaded: 2, downloadedBytes: 9, totalBytes: 9 };
  assert.deepEqual(seen, [{ ...start, layers: 1 }, start, start, sized, sized, finished, finished]);
});

void test('the profile of the checkout chooses the providers unless one is named', async (t) => {
  const tree = await realpath(await mkdtemp(join(tmpdir(), 'sbx-profile-')));
  t.after(() => rm(tree, { recursive: true, force: true }));
  assert.equal(await selectedProfile({ tree, profile: 'dev' }), 'dev');
  assert.equal(await selectedProfile({ tree: join(tree, 'absent') }), undefined);
  await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify({ apiVersion: 'sandbox/v1alpha2', source: { kind: 'overlay' }, defaultProfile: 'wide', profiles: { wide: {} } }));
  assert.equal(await selectedProfile({ tree }), 'wide');
  await writeFile(join(tree, 'sandbox.yaml'), JSON.stringify({ apiVersion: 'sandbox/v1alpha2', source: { kind: 'overlay' } }));
  assert.equal(await selectedProfile({ tree }), undefined);
  await writeFile(join(tree, 'sandbox.yaml'), '{');
  assert.equal(await selectedProfile({ tree }), undefined);
});

void test('a runtime that is not located or cannot pull is refused by name', () => {
  assert.throws(() => pullEngine(undefined, 'docker'), { code: 'ENGINE_SOCKET_REQUIRED' });
  assert.throws(() => pullEngine({}, 'kubernetes'), { code: 'PROVIDER_CAPABILITY', message: /kubernetes/ });
});

void test('the engine\'s own platform is settled before a named one, and a changed engine is refused', async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.tree, 'sandbox.yaml'), JSON.stringify({
    apiVersion: 'sandbox/v1alpha1', source: { kind: 'overlay' }, services: {
      lamp: { run: 'container', workload: { image: reference }, engineOptions: { docker: { platform: 'linux/amd64' } } },
      moth: { run: 'container', workload: { image: reference } },
    },
  }));
  const authority = { launcher, grantStore: f.grants };
  await enrollTrust({ tree: f.tree }, authority, (await reviewTrust({ tree: f.tree }, authority)).reviewId);
  await f.pull();
  assert.deepEqual(f.pulls().map((call) => call.includes('platform=')), [false, true]);
  f.state.reply = (response) => { f.state.engine = 'another'; return lines(...done)(response); };
  await assert.rejects(f.pull(), { code: 'ENGINE_CHANGED' });
});

void test('an unclear lookup is not taken for a missing image', async (t) => {
  const f = await fixture(t);
  f.state.held = { Id: 'nonsense', Os: 'linux' };
  await assert.rejects(f.pull(), { code: 'ENGINE_RESPONSE' });
  assert.deepEqual(f.pulls(), []);
});

void test('an engine that ends with another digest is not believed', async (t) => {
  const f = await fixture(t);
  f.state.after = { Id: id, Os: 'linux', RepoDigests: ['example.test/kiln/lamp@' + other] };
  await assert.rejects(f.pull(), { code: 'IMAGE_UNVERIFIED' });
  f.state.held = undefined;
  f.state.after = { Id: id, Os: 'linux' };
  await assert.rejects(f.pull(), { code: 'IMAGE_UNVERIFIED' });
});

void test('an interrupted or silent pull stops the request', async (t) => {
  const f = await fixture(t);
  const closed: Promise<unknown>[] = [];
  f.state.reply = async (response) => {
    closed.push(once(response, 'close'));
    response.writeHead(200).write(JSON.stringify(done[1]) + '\n');
    await new Promise(() => {});
  };
  const stop = new AbortController();
  const pulling = f.pull(reference, stop.signal);
  while (!f.written.length) await delay(5);
  stop.abort();
  await assert.rejects(pulling, { code: 'IMAGE_PULL_CANCELLED' });
  await assert.rejects(f.pull(reference, AbortSignal.abort()), { code: 'IMAGE_PULL_CANCELLED' });
  const api = dockerBackend(f.socket);
  t.after(() => api.close());
  await assert.rejects(api.pull({ name: 'lamp', digest }, { signal: new AbortController().signal, idleMs: 50 }, () => {}), { code: 'IMAGE_PULL_FAILED' });
  await Promise.all(closed);
});

void test('the command prints JSON lines, and up never pulls', async (t) => {
  const f = await fixture(t);
  async function sbx(...args: string[]) {
    const child = spawn(process.execPath, [launcher, ...args, '--tree', f.tree, '--grant-store', f.grants, '--docker-socket', f.socket],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    const text = { out: '', err: '' };
    child.stdout.setEncoding('utf8').on('data', (part: string) => { text.out += part; });
    child.stderr.setEncoding('utf8').on('data', (part: string) => { text.err += part; });
    await once(child, 'close');
    return { code: child.exitCode, ...text };
  }
  const runs = join(f.base, 'runs');
  await mkdir(runs, { mode: 0o700 });
  const up = await sbx('up', '--run-store', runs);
  assert.equal(up.code, 1);
  assert.match(up.err, /IMAGE_NOT_LOCAL/);
  assert.deepEqual(f.pulls(), []);
  const pulled = await sbx('image', 'pull', reference);
  assert.equal(pulled.code, 0, pulled.err);
  assert.deepEqual(pulled.out.trim().split('\n').map(json).at(-1), { version: 1, type: 'result', reference, digest, id, pulled: true });
});
