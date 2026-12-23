import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { Ajv } from 'ajv';
import { appleBackend, appleCapabilities } from '../src/run/apple/index.ts';
import type { Limits } from '../src/run/apple/contracts.ts';
import { engineImage } from '../src/run/apple/intents.ts';
import type { State } from './fixtures/apple/fake-container.mts';

// A fake of Apple's command and of the Docker engine inside its machines, for machines without either.

interface Body {
  Name?: string; Image?: string; Labels: Record<string, string>;
  HostConfig?: { NetworkMode: string; Memory?: number; ExtraHosts?: string[]; PortBindings: Record<string, { HostIp: string; HostPort: string }[]> };
}
const strings = { type: 'object', additionalProperties: { type: 'string' } };
const isBody = new Ajv().compile<Body>({ type: 'object', required: ['Labels'], properties: {
  Name: { type: 'string' }, Image: { type: 'string' }, Labels: strings,
  HostConfig: { type: 'object', required: ['NetworkMode', 'PortBindings'], properties: { NetworkMode: { type: 'string' },
    PortBindings: { type: 'object', additionalProperties: { type: 'array', items: strings } } } },
} });
const isState = new Ajv().compile<State>({ type: 'object', required: ['calls', 'networks', 'machines', 'images'] });
const isFilters = new Ajv().compile<{ id?: string[]; label?: string[] }>({ type: 'object', additionalProperties: { type: 'array', items: { type: 'string' } } });
function filtersOf(text: string): { id?: string[]; label?: string[] } {
  const filters: unknown = JSON.parse(text);
  assert.ok(isFilters(filters));
  return filters;
}
interface Item { group: string; id: string; state: string; body: Body }

export const busybox = 'sha256:' + 'a'.repeat(64);

/** The Docker API inside a machine. Every machine that holds a whole run shares one, and the machine of one container has its own. */
async function dockerEngine(t: TestContext, socket: string) {
  const items = new Map<string, Item>();
  const requests: string[] = [];
  const faults: { load?: number; port?: number; id?: string } = {};
  const server = createServer(async (incoming, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) { assert.ok(Buffer.isBuffer(chunk)); chunks.push(chunk); }
    const url = new URL(incoming.url ?? '', 'http://engine.invalid');
    const [group = '', item = '', action] = url.pathname.slice('/v1.48/'.length).split('/').map(decodeURIComponent);
    requests.push(`${incoming.method} /${[group, item, action].filter(Boolean).join('/')}`);
    const reply = (status: number, value?: object) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(value && JSON.stringify(value));
    };
    if (group === 'info') return reply(200, { ID: faults.id ?? 'inner', OSType: 'linux', MemTotal: 2 ** 31 });
    if (group === 'images') return reply(faults.load ?? 200, {});
    if (incoming.method === 'POST' && item === 'create') {
      const body: unknown = JSON.parse(Buffer.concat(chunks).toString());
      assert.ok(isBody(body));
      const id = group === 'volumes' ? body.Name ?? '' : createHash('sha256').update(randomUUID()).digest('hex');
      items.set(id, { group, id, state: 'created', body });
      return reply(201, group === 'volumes' ? { Name: id, Driver: 'local', CreatedAt: 'then' } : { Id: id });
    }
    const list = [...items.values()].filter((entry) => entry.group === group);
    const summary = ({ id, state, body }: Item) => ({ Id: id, Name: id, CreatedAt: 'then', Labels: body.Labels, State: state,
      Ports: state !== 'running' ? null : Object.entries(body.HostConfig?.PortBindings ?? {}).map(([key, [binding]]) => ({
        IP: binding?.HostIp, PrivatePort: Number.parseInt(key, 10), Type: key.split('/')[1], PublicPort: faults.port ?? Number(binding?.HostPort) })) });
    if (!item || (item === 'json' && group === 'containers')) {
      const filters = filtersOf(url.searchParams.get('filters') ?? '{}');
      const found = list.filter(({ id, body }) => (filters.id ?? [id]).includes(id) &&
        (filters.label ?? []).every((mark) => Object.entries(body.Labels).some((pair) => pair.join('=') === mark))).map(summary);
      return reply(200, group === 'volumes' ? { Volumes: found } : found);
    }
    const found = list.find(({ id }) => id === item);
    if (!found) return reply(404, {});
    if (action === 'start') { found.state = 'running'; return reply(204); }
    if (action === 'stop') { found.state = 'exited'; return reply(204); }
    if (action === 'logs') return response.end('shine\n');
    if (action === 'stats') return reply(200, { read: '2026-01-01T00:00:00Z', pids_stats: { current: 1 } });
    if (action === 'json') return reply(200, { Id: item, Config: { Labels: found.body.Labels }, State: { Running: found.state === 'running', ExitCode: 0 } });
    if (incoming.method === 'DELETE') { items.delete(item); return reply(204); }
    return reply(200, summary(found));
  });
  const listen = () => new Promise<void>((resolve) => server.listen(socket, resolve));
  const close = () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
  await listen();
  t.after(close);
  return { items, requests, faults, listen, close, drop: () => server.closeAllConnections() };
}

export async function appleService(t: TestContext) {
  // Short, because the sockets of the machines are below it.
  const base = await realpath(await mkdtemp(join(tmpdir(), 'sbx-a-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const [stateFile, container, engineSocket, home] = [join(base, 'state.json'), join(base, 'container.mts'), join(base, 'e'), join(base, 'v')];
  await mkdir(home, { mode: 0o700 });
  const docker = await dockerEngine(t, engineSocket);
  const guests = [await dockerEngine(t, engineSocket + '-0'), await dockerEngine(t, engineSocket + '-1')] as const;
  const initial: State = {
    calls: [], networks: {}, machines: {}, engine: engineSocket, version: '1.8.0', service: 'running', appRoot: '/Users/op/container/',
    images: {
      'docker.io/library/busybox:1.37': { index: 'sha256:' + 'b'.repeat(64), arm64: busybox },
      [engineImage]: { index: engineImage.split('@')[1] ?? '', arm64: 'sha256:' + 'c'.repeat(64) },
      'docker.io/library/intel:1': { index: 'sha256:' + '1'.repeat(64) },
    },
  };
  await writeFile(stateFile, JSON.stringify(initial));
  const script = await readFile(new URL('./fixtures/apple/fake-container.mts', import.meta.url), 'utf8');
  await writeFile(container, `#!${process.execPath}\n${script.replaceAll('STATE_FILE', stateFile)}`, { mode: 0o755 });
  const read = async (): Promise<State> => {
    const state: unknown = JSON.parse(await readFile(stateFile, 'utf8'));
    assert.ok(isState(state));
    return state;
  };
  return {
    base, container, home, docker, guests, read,
    async update(change: Partial<State> | ((state: State) => void)) {
      const state = await read();
      if (typeof change === 'function') change(state); else Object.assign(state, change);
      await writeFile(stateFile, JSON.stringify(state));
    },
    /** Each call is a new command: its own connections, and nothing remembered. */
    open(extra: Limits = {}, pin?: Parameters<typeof appleBackend>[1]) {
      const engine = { capabilities: () => [...appleCapabilities],
        ...appleBackend({ container }, pin, { platform: 'darwin/arm64', home, callMs: 20_000, bootMs: 20_000, ...extra }) };
      t.after(() => engine.close());
      return engine;
    },
  };
}
