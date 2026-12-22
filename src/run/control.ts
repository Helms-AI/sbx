import type { IncomingMessage, ClientRequest, RequestOptions } from 'node:http';
import type { RunRecord, RunStore } from './journal.ts';
import type { Run } from './controller.ts';
import type { ExecTarget } from './stages/exec.ts';
import type { UsageReport } from './stages/usage.ts';
import type { DataObject } from '../compose/yaml.ts';
import { isData } from '../data.ts';

interface Responses {
  check: { checks: readonly object[] };
  status: { status: object };
  drain: { accepted: true };
  extend: { expiresAt: number | null };
  exec: { target: ExecTarget };
  usage: UsageReport;
}
type Handlers = { [K in keyof Responses]: (signal: AbortSignal, replied: Promise<void>, argument: string) => Responses[K] | Promise<Responses[K]> };
type Send = (options: RequestOptions, callback: (response: IncomingMessage) => void) => ClientRequest;
interface ControlInfo { key: string; port: number; generation: string }
export interface Reply { statusCode: number; result: DataObject }
function object(value: unknown): value is DataObject {
  return !!value && typeof value === 'object' && !Array.isArray(value) && isData(value);
}
function controlInfo(value: unknown): value is ControlInfo {
  return object(value) && isDigest(value['key']) && validPort(value['port']) && typeof value['generation'] === 'string';
}
function requestType(type: string): type is keyof Responses {
  return controlRequests.some((name) => name === type);
}
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, request } from 'node:http';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { readText } from '../files.ts';
import { RunError } from './errors.ts';
import { loopback, openLoopback } from './gateway.ts';
import { runVersion } from './store.ts';

const validPort = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 65535;
const isDigest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const sign = (key: string, data: string) => createHmac('sha256', Buffer.from(key, 'hex')).update(data).digest('hex');
const signed = (key: string, data: string, signature: unknown) => isDigest(signature) &&
  timingSafeEqual(Buffer.from(sign(key, data), 'hex'), Buffer.from(signature, 'hex'));
// The file keeps the name it had when checks were the only request.
const controlPath = (work: string) => join(work, 'check-control.json');
// A check proof covers the nonce alone, as it always has. Every other proof also names its request,
// so a proof for one request never passes for another. The name includes the argument that `extend` and `exec` carry.
const scope = (type: string, nonce: string) => (type === 'check' ? nonce : nonce + '\n' + type);
const requestWindow = 15_000;
export const batchTimeout = 60_000;
export const controlRequests = ['check', 'status', 'drain', 'extend', 'exec', 'usage'] as const;
// Seconds for `extend`, and the digest of a workload ID for `exec`. The other requests take nothing.
const argumentPatterns: Partial<Record<string, RegExp>> = { extend: /^[1-9]\d{0,8}$/, exec: /^[a-f0-9]{32}$/ };

// The refusals a caller may learn about. Any other failure is reported as unavailable.
const refusals = ['CHECK_APPROVAL', 'RUN_LIFETIME_LIMIT', 'EXEC_APPROVAL', 'EXEC_WORKLOAD', 'EXEC_UNAVAILABLE'] as const;

const failure = (code: 'CONTROL_UNAVAILABLE' | 'CONTROL_IDENTITY') => new RunError(code, {
  CONTROL_UNAVAILABLE: 'The selected run has no reachable supervisor.',
  CONTROL_IDENTITY: 'The control response did not identify the selected run.',
}[code]);
export const controlUnavailable = (): RunError => failure('CONTROL_UNAVAILABLE');

// Opens the private endpoint of one live supervisor. Each handler answers one request type: it takes the
// request's abort signal, a promise that settles once its reply has left and the argument that
// `extend` or `exec` carries (empty for the others), and returns the reply fields.
export async function openControl(run: Pick<Run, 'id' | 'workPath' | 'generation'>, signal: AbortSignal,
  handlers: Handlers): Promise<() => Promise<void>> {
  const key = randomBytes(32).toString('hex');
  const used = new Map<string, number>();
  let active: Promise<void> | undefined;
  const server = createServer({ requestTimeout: 5_000, headersTimeout: 5_000 }, (req, res) => {
    req.on('error', () => res.destroy());
    const nonce = req.headers['x-sbx-check-nonce'];
    const proof = req.headers['x-sbx-check-proof'];
    const target = typeof req.url === 'string' && /^\/[a-z]{1,16}(\/([1-9]\d{0,8}|[a-f0-9]{32}))?$/.test(req.url) ? req.url.slice(1) : undefined;
    const now = Date.now();
    if (signal.aborted || req.method !== 'POST' || !target || req.headers.host !== loopback + ':' + bound.port ||
        req.headers.origin || req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) !== 0 ||
        typeof nonce !== 'string' || !/^\d{13}\.[a-f0-9-]{36}$/.test(nonce) ||
        Math.abs(now - Number(nonce.slice(0, 13))) > requestWindow ||
        !signed(key, 'request\n' + scope(target, nonce), proof)) {
      res.writeHead(404, { connection: 'close' }).end();
      return;
    }
    const [type = '', argument = ''] = target.split('/');
    for (const [past, expires] of used) if (expires < now) used.delete(past);
    const send = (status: number, result: object) => {
      if (res.destroyed) return;
      const body = JSON.stringify(result);
      res.writeHead(status, { 'content-type': 'application/json', connection: 'close',
        'x-sbx-check-proof': sign(key, 'response\n' + scope(target, nonce) + '\n' + status + '\n' + body) }).end(body);
    };
    const checking = type === 'check';
    if (!requestType(type) || !Object.hasOwn(handlers, type) || !(argumentPatterns[type] ?? /^$/).test(argument)) {
      send(400, { code: 'CONTROL_REQUEST' });
      return;
    }
    // One check batch runs at a time. Status and drain are answered while a batch runs.
    if (checking && active || used.has(nonce) || used.size >= 256) {
      send(409, { code: checking ? 'CHECK_BUSY' : 'CONTROL_BUSY' });
      return;
    }
    used.set(nonce, Number(nonce.slice(0, 13)) + requestWindow);
    // Both compile the plan again before they answer.
    if (checking || type === 'exec') req.socket.setTimeout(0);
    const disconnect = new AbortController();
    const replied = new Promise<void>((resolve) => res.once('close', resolve));
    res.once('close', () => disconnect.abort());
    const deadline = AbortSignal.any([signal, disconnect.signal, AbortSignal.timeout(batchTimeout)]);
    const answer = Promise.resolve().then(async () => handlers[type](deadline, replied, argument)).then(
      (fields) => send(200, { version: runVersion, id: run.id, generation: run.generation, ...fields }),
      (error: unknown) => {
        const denied = refusals.find((code) => error instanceof Error && 'code' in error && error.code === code);
        send(denied ? 403 : 503, { code: denied ?? (checking ? 'CHECK_UNAVAILABLE' : 'CONTROL_UNAVAILABLE') });
      },
    );
    if (checking) active = answer.finally(() => { active = undefined; });
  });
  server.setTimeout(5_000, (socket) => socket.destroy());
  const bound = await openLoopback(server);
  try {
    await writeFile(controlPath(run.workPath), JSON.stringify({ key, port: bound.port, generation: run.generation }),
      { mode: 0o600, flag: 'wx' });
  } catch (error) {
    await bound.close();
    throw error;
  }
  return async () => {
    await bound.close();
    await active;
  };
}

export async function readBody(response: IncomingMessage, limit: number): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of response) {
    if (!Buffer.isBuffer(chunk)) throw failure('CONTROL_UNAVAILABLE');
    size += chunk.length;
    if (size > limit) throw new RunError('CHECK_BODY_LIMIT', 'The response exceeds the check body limit.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function receive<T>(send: Send, options: RequestOptions, consume: (res: IncomingMessage) => T | Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = send(options, (res) => {
      res.on('error', reject);
      Promise.resolve().then(() => consume(res)).then(resolve, reject).finally(() => res.destroy());
    });
    req.on('error', reject);
    req.end();
  });
}

// Sends one request to the supervisor of a recorded run and returns its authenticated reply. It fails with
// CONTROL_UNAVAILABLE when no endpoint answers in time, and with CONTROL_IDENTITY when the endpoint or
// its reply is not proven to belong to this run.
export async function callControl(store: Pick<RunStore, 'workPath'>, run: Pick<RunRecord, 'id' | 'generation'>,
  type: string, timeoutMs: number, signal?: AbortSignal): Promise<Reply> {
  let info: unknown;
  try {
    info = JSON.parse(await readText(controlPath(store.workPath(run.id)), 1024));
  } catch {
    throw failure('CONTROL_UNAVAILABLE');
  }
  if (!controlInfo(info) || info.generation !== run.generation) throw failure('CONTROL_IDENTITY');
  const nonce = Date.now() + '.' + randomUUID();
  try {
    return await receive(request, {
      hostname: loopback, port: info.port, path: '/' + type, method: 'POST', agent: false,
      headers: { 'x-sbx-check-nonce': nonce, 'x-sbx-check-proof': sign(info.key, 'request\n' + scope(type, nonce)) },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    }, async (res) => {
      const body = await readBody(res, 1024 * 1024);
      const { statusCode } = res;
      const proven = 'response\n' + scope(type, nonce) + '\n' + statusCode + '\n' + body;
      if (!signed(info.key, proven, res.headers['x-sbx-check-proof'])) throw failure('CONTROL_IDENTITY');
      const result: unknown = JSON.parse(body);
      if (!object(result) || !statusCode) throw failure('CONTROL_IDENTITY');
      const { version, id, generation } = result;
      if (statusCode === 200 && (version !== runVersion || id !== run.id || generation !== run.generation)) {
        throw failure('CONTROL_IDENTITY');
      }
      return { statusCode, result };
    });
  } catch (error) {
    throw error instanceof RunError && error.code === 'CONTROL_IDENTITY' ? error : failure('CONTROL_UNAVAILABLE');
  }
}
