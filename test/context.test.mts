import assert from 'node:assert/strict';
import { realpath } from 'node:fs/promises';
import { Readable } from 'node:stream';
import test from 'node:test';
import { identityDecoder, runId } from '../src/domain/identity.ts';
import { publicRun, type RunQuery, type PublicRun } from '../src/run/query.ts';
import { handleContextProviderRequest, provideWorkspaceContext } from '../src/spi/context.ts';
import { readContextRequest } from '../src/spi/context-input.ts';

const tree = await realpath('.');
const id = '11111111-1111-4111-8111-111111111111';
const generation = '22222222-2222-4222-8222-222222222222';
assert.ok(runId.accepts(id));
assert.ok(identityDecoder<'generation'>().accepts(generation));
const record: PublicRun = { id, generation, tree, status: 'ready', createdAt: 1, expiresAt: 200 };
const summary = {
  evidence: { validUntil: 100 },
  listeners: [{ id: 'web', origin: 'http://127.0.0.1:8123' }, { id: 'bad', origin: 'https://example.invalid' }],
  endpoints: [{ host: '127.0.0.1', port: 8080, target: 80, protocol: 'tcp' }],
};
const request = { spi: '0.2', contract: 'context-provider@1', id: 'r1', op: 'collect', params: { repoRoot: tree } };

await test('a run reports virtual machines only when something of it is in one', () => {
  const providers = { runtime: { isolation: { mode: 'shared-vm' } } };
  assert.equal(publicRun({ ...record, providers, resources: [{ kind: 'network' }] }, 1).isolation, 'shared-vm');
  // The checkout binds an engine with machines, but this run has native programs only.
  assert.equal('isolation' in publicRun({ ...record, providers, resources: [] }, 1), false);
  assert.equal('isolation' in publicRun({ ...record, resources: [{ kind: 'network' }] }, 1), false);
});

await test('scoped context checks evidence, projects only loopback addresses and bounds output', async () => {
  const query: RunQuery = async () => ({
    version: 1, pending: [],
    runs: [publicRun({ ...record, summary }, 99), { ...record, tree: tree + '-other' }],
  });
  const result = await provideWorkspaceContext({ query, repoRoot: tree });
  const markdown = result.items[0]?.markdown ?? '';
  assert.match(markdown, /web=http:\/\/127\.0\.0\.1:8123/);
  assert.match(markdown, /127\.0\.0\.1:8080->80\/tcp/);
  assert.doesNotMatch(markdown, /example.invalid/);
  assert.equal(markdown.split(id).length, 2);
  for (const maxTokens of [0, 1, 12, 32]) {
    const bounded = await provideWorkspaceContext({ query, repoRoot: tree, maxTokens });
    assert.ok(Buffer.byteLength(bounded.items[0]?.markdown ?? '') <= 4 * maxTokens);
  }
  const stale: RunQuery = async () => ({ version: 1, pending: [], runs: [publicRun({ ...record, summary }, 100)] });
  const item = (await provideWorkspaceContext({ query: stale, repoRoot: tree })).items[0];
  assert.ok(item && item.markdown.includes('unknown'));
  assert.doesNotMatch(item.markdown, /127\.0\.0\.1/);
});

await test('invalid frames and absent workspace never trigger a journal query', async () => {
  let calls = 0;
  const query: RunQuery = async () => {
    calls++;
    return { version: 1, pending: [], runs: [record] };
  };
  for (const params of [{}, { repoRoot: null }, { repoRoot: '.' }, { repoRoot: tree, workspaceRoot: '/' }]) {
    const reply = await handleContextProviderRequest(JSON.stringify({ ...request, params }), { query });
    assert.ok(reply.ok);
    assert.deepEqual(reply.result, { items: [] });
  }
  const valid = JSON.stringify(request);
  for (const raw of ['null', valid + '\n' + valid, valid + ' '.repeat(256 * 1024),
    ...[{ spi: '0.1' }, { contract: 'other' }, { id: '' }, { params: null }, { params: { maxTokens: -1 } }]
      .map((patch) => JSON.stringify({ ...request, ...patch }))]) {
    const reply = await readContextRequest(Readable.from([raw]), { query });
    assert.ok(!reply.ok);
    assert.equal(reply.error.code, 'INVALID_PARAMS');
  }
  assert.equal(calls, 0);
});
