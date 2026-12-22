import type { Duplex } from 'node:stream';
import { containerUsage } from './usage.ts';
import { Agent, request } from 'node:http';
import { createConnection, Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { isAbsolute } from 'node:path';
import { DiscoveryError } from '../errors.ts';
import { checkIntent, fullId, objectName as volumeId, planIntent } from './docker-intents.ts';
import { RunError } from './errors.ts';
import { followPull } from './pull-stream.ts';

import type { ApiDialect, DockerApi, Execution, Expected, Marks, Observation, Publication, ResourceKind } from './docker-contracts.ts';

interface ResponseData { status: number; value: unknown }
type RequestOptions = [data: object | undefined, statuses: number[], timeout?: number, binary?: boolean, alone?: boolean];
type Method = 'GET' | 'POST' | 'DELETE';
type Failure = () => RunError;

// JSON is untrusted. Read only the fields required by this operation.
export function field(value: unknown, key: string): unknown {
  return value && typeof value === 'object' && Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined;
}

function labels(value: unknown): Marks {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const entries: [string, string][] = [];
  for (const key of Object.keys(value)) {
    const item = field(value, key);
    if (typeof item === 'string') entries.push([key, item]);
  }
  return Object.fromEntries(entries);
}

const maxResponse = 2 * 1024 * 1024;
const routes = { container: 'containers', volume: 'volumes', network: 'networks' };

function demultiplex(data: Buffer | null): string {
  if (!data?.length) return '';
  if (data.length < 8 || ![1, 2].includes(data[0] ?? -1) || data.readUIntBE(1, 3) !== 0) return data.toString('utf8');
  const chunks: Buffer[] = [];
  for (let offset = 0; offset + 8 <= data.length;) {
    const end = offset + 8 + data.readUInt32BE(offset + 4);
    chunks.push(data.subarray(offset + 8, end));
    offset = end;
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Splits the engine's framed output into its streams. A frame or its header may arrive in pieces. */
export function frameDecoder(write: (stream: 'stdout' | 'stderr', chunk: Buffer) => void, unexpected: Failure): { push(chunk: Buffer): void; end(): void } {
  let header = Buffer.alloc(0);
  let left = 0;
  let stream: 'stdout' | 'stderr' = 'stdout';
  return {
    push(chunk) {
      for (let data = chunk; data.length;) {
        if (left) {
          const part = data.subarray(0, left);
          left -= part.length;
          data = data.subarray(part.length);
          write(stream, part);
          continue;
        }
        const missing = 8 - header.length;
        header = Buffer.concat([header, data.subarray(0, missing)]);
        data = data.subarray(missing);
        if (header.length < 8) return;
        if (![1, 2].includes(header[0] ?? 0) || header.readUIntBE(1, 3) !== 0) throw unexpected();
        stream = header[0] === 1 ? 'stdout' : 'stderr';
        left = header.readUInt32BE(4);
        header = Buffer.alloc(0);
      }
    },
    end() {
      if (left || header.length) throw unexpected();
    },
  };
}

function execOutput(bytes: Buffer, unexpected: Failure): Execution {
  const streams: { 1: Buffer[]; 2: Buffer[] } = { 1: [], 2: [] };
  for (let offset = 0; offset < bytes.length;) {
    if (offset + 8 > bytes.length || bytes.readUIntBE(offset + 1, 3) !== 0 ||
        ![1, 2, 3].includes(bytes[offset] ?? -1)) throw unexpected();
    const end = offset + 8 + bytes.readUInt32BE(offset + 4);
    if (end > bytes.length) throw unexpected();
    streams[bytes[offset] === 1 ? 1 : 2].push(bytes.subarray(offset + 8, end));
    offset = end;
  }
  return { stdout: Buffer.concat(streams[1]).toString('utf8'), stderr: Buffer.concat(streams[2]).toString('utf8') };
}

/** What Docker itself needs. Another engine that serves this API replaces only the entries that differ. */
const docker = Object.freeze<ApiDialect>({
  type: 'docker', label: 'Docker', api: '/v1.48', planIntent, checkIntent,
  async identify(get) {
    const value = await get('/info');
    const version = field(value, 'ServerVersion');
    const id = field(value, 'ID');
    if (field(value, 'OSType') !== 'linux' || typeof version !== 'string' ||
        !/^\d+\./.test(version) || Number(version.split('.')[0]) < 28 ||
        (process.platform === 'darwin' ? field(value, 'OperatingSystem') !== 'Docker Desktop' : process.platform !== 'linux') ||
        typeof id !== 'string' || !id) {
      throw new RunError('ENGINE_UNSUPPORTED', 'Use Docker Engine 28+ on Linux or Docker Desktop with Engine 28+ on macOS.');
    }
    return id;
  },
});

export const dockerBackend = (socketPath = '/var/run/docker.sock'): DockerApi => apiBackend(socketPath, docker);

/**
 * A runtime over a local Unix socket that serves the Docker Engine API. The dialect names the engine,
 * recognises it, plans its intents and may confirm what a started workload published.
 */
export function apiBackend(socketPath: string, dialect: ApiDialect): DockerApi {
  const { type, label, api, planIntent, checkIntent } = dialect;
  if (typeof socketPath !== 'string' || !isAbsolute(socketPath) || socketPath.includes('\0')) {
    throw new DiscoveryError('ENGINE_SOCKET', `Use an absolute path to an explicitly accepted local ${label} Unix socket.`);
  }
  const unavailable = () => new RunError('ENGINE_UNAVAILABLE', `Could not communicate with the accepted local ${label} socket.`);
  const unexpected = () => new RunError('ENGINE_RESPONSE', `${label} returned an unexpected response.`);

  function objectPath(kind: ResourceKind, id: string): string {
    if (!Object.hasOwn(routes, kind) || !(kind === 'volume' ? volumeId : fullId).test(id)) {
      throw new RunError('OWNERSHIP_MISMATCH', `${label} requires an exact recorded object ID.`);
    }
    return `/${routes[kind]}/${encodeURIComponent(id)}`;
  }

  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  let opened = false;
  let identity: string | undefined;
  let machineBytes: unknown;
  // Once identified, this command cannot reconnect to a replacement daemon.
  agent.createConnection = () => {
    if (opened) {
      // Queued requests arrive from the previous socket's close event, outside send's
      // promise. Fail each via its own socket so the agent drains the rest of the queue.
      const closed = new Socket();
      process.nextTick(() => closed.destroy(unavailable()));
      return closed;
    }
    opened = true;
    return createConnection({ path: socketPath });
  };

  const apiRequest = (method: Method, path: string, ...rest: RequestOptions): Promise<ResponseData> => send(method, api + path, ...rest);

  async function send(method: Method, path: string, data: object | undefined, statuses: number[],
    timeout = 10_000, binary = false, alone = false): Promise<ResponseData> {
    const body = data === undefined ? undefined : JSON.stringify(data);
    return new Promise((resolve, reject) => {
      const req = request({
        socketPath, path, method, agent: alone ? false : agent, signal: AbortSignal.timeout(timeout),
        headers: body === undefined ? {} : {
          'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
        },
      }, (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('error', () => reject(unavailable()));
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxResponse) req.destroy(unexpected());
          else chunks.push(chunk);
        });
        response.on('end', () => {
          if (!response.statusCode) return reject(unexpected());
          if (!statuses.includes(response.statusCode)) {
            // A client error is an answer: the request created nothing. Anything else leaves that open.
            const refused = response.statusCode >= 400 && response.statusCode < 500;
            reject(Object.assign(new RunError('ENGINE_OPERATION', `${label} refused the requested operation.`), { refused }));
            return;
          }
          try {
            const bytes = size && response.statusCode < 400 ? Buffer.concat(chunks) : null;
            const value: unknown = bytes && (binary ? bytes : JSON.parse(bytes.toString('utf8')));
            resolve({ status: response.statusCode, value });
          } catch {
            reject(unexpected());
          }
        });
      });
      req.on('error', (error) => reject(error instanceof RunError ? error : unavailable()));
      req.end(body);
    });
  }

  function attachExec(path: string, signal: AbortSignal): Promise<Execution> {
    return new Promise((resolve, reject) => {
      const body = JSON.stringify({ Detach: false, Tty: false });
      let stream: Duplex | undefined;
      const abort = () => stream?.destroy(unavailable());
      const req = request({
        socketPath, path: api + path, method: 'POST', agent: false, signal,
        headers: { Connection: 'Upgrade', Upgrade: 'tcp',
          'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      });
      req.on('upgrade', (response, socket, head) => {
        stream = socket;
        const chunks: Buffer[] = [];
        let size = 0;
        socket.once('error', (error) => reject(error instanceof RunError ? error : unavailable()));
        socket.once('close', () => {
          signal.removeEventListener('abort', abort);
          reject(unavailable());
        });
        if (response.statusCode !== 101) { socket.destroy(unexpected()); return; }
        function receive(chunk: Buffer): void {
          size += chunk.length;
          if (size > maxResponse) socket.destroy(unexpected());
          else chunks.push(chunk);
        }
        receive(head);
        socket.on('data', receive);
        socket.once('end', () => {
          try { resolve(execOutput(Buffer.concat(chunks), unexpected)); }
          catch (error) { reject(error); }
          socket.destroy();
        });
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      });
      req.once('response', (response) => {
        response.destroy();
        reject(new RunError(response.statusCode === 500 ? 'ENGINE_EXEC_START' : 'ENGINE_OPERATION',
          `${label} refused to attach to the recorded exec.`));
      });
      req.once('error', () => reject(unavailable()));
      req.end(body);
    });
  }

  // Opens the stream of a created exec, with no limit on its duration or size.
  function openExec(path: string, tty: boolean, signal: AbortSignal): Promise<Duplex> {
    return new Promise((resolve, reject) => {
      const body = JSON.stringify({ Detach: false, Tty: tty });
      const req = request({
        socketPath, path: api + path, method: 'POST', agent: false, signal,
        headers: { Connection: 'Upgrade', Upgrade: 'tcp',
          'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      });
      req.once('upgrade', (_response, socket, head) => {
        // A write can fail after the reader below has finished.
        socket.on('error', () => {});
        if (head.length) socket.unshift(head);
        resolve(socket);
      });
      req.once('response', (response) => {
        response.destroy();
        reject(new RunError('ENGINE_OPERATION', `${label} refused to attach to the recorded exec.`));
      });
      req.once('error', () => reject(unavailable()));
      req.end(body);
    });
  }

  // A connection of its own: the shared agent has one socket, which an open stream would hold.
  function stream(path: string, signal: AbortSignal, decoder: ReturnType<typeof frameDecoder>): Promise<void> {
    return new Promise((resolve, reject) => {
      const req = request({ socketPath, path: api + path, method: 'GET', agent: false, signal });
      const answered = setTimeout(() => req.destroy(unavailable()), 10_000);
      req.once('response', (response) => {
        clearTimeout(answered);
        if (response.statusCode !== 200) {
          req.destroy(new RunError('ENGINE_OPERATION', `${label} refused the requested operation.`));
          return;
        }
        response.on('error', () => reject(unavailable()));
        response.on('data', (chunk: Buffer) => {
          try {
            decoder.push(chunk);
          } catch (error) {
            req.destroy(error instanceof Error ? error : unexpected());
          }
        });
        response.once('end', () => {
          try {
            decoder.end();
            resolve();
          } catch (error) {
            reject(error);
          }
        });
      });
      req.once('error', (error) => reject(error instanceof RunError ? error : unavailable()));
      req.once('close', () => {
        clearTimeout(answered);
        reject(unavailable());
      });
      req.end();
    });
  }

  function exactId(value: unknown): string {
    const id = field(value, 'Id');
    if (typeof id !== 'string' || !fullId.test(id)) throw unexpected();
    return id;
  }

  function observed(kind: ResourceKind, item: unknown): Observation {
    const marks = labels(field(item, 'Labels'));
    if (kind !== 'volume') return { id: exactId(item), labels: marks };
    const id = field(item, 'Name');
    const stamp = field(item, 'CreatedAt');
    if (typeof id !== 'string' || !volumeId.test(id) || typeof stamp !== 'string' || !stamp) throw unexpected();
    return { id, labels: marks, stamp };
  }

  async function inspect(kind: ResourceKind, id: string): Promise<Observation | null> {
    const path = objectPath(kind, id);
    if (kind === 'container') {
      // Read an exact-ID summary without opening the container configuration.
      const filter = encodeURIComponent(JSON.stringify({ id: [id] }));
      const { value } = await apiRequest('GET', `/containers/json?all=1&filters=${filter}`, undefined, [200]);
      if (!Array.isArray(value)) throw unexpected();
      const item: unknown = value.find((row: unknown) => field(row, 'Id') === id);
      if (!item) return null;
      const state = field(item, 'State');
      const ports = field(item, 'Ports');
      return {
        ...observed(kind, item), running: state === 'running',
        active: state === 'running' || state === 'paused' || state === 'restarting',
        // Only a literal null is Docker's alternate spelling of an empty list.
        ports: ports === null ? [] : ports,
      };
    }
    const { value } = await apiRequest('GET', path, undefined, [200, 404]);
    return value === null ? null : observed(kind, value);
  }

  async function confirm(kind: ResourceKind, id: string, expected: Expected): Promise<Observation | null> {
    const actual = await inspect(kind, id);
    if (actual === null) return null;
    if (actual.id !== expected.id || actual.stamp !== expected.stamp ||
        !Object.entries(expected.labels).every(([key, value]) => actual.labels?.[key] === value)) {
      throw new RunError('OWNERSHIP_MISMATCH', `${label} ownership changed before mutation.`);
    }
    return actual;
  }

  return {
    type,
    close: () => agent.destroy(),
    async identify(read = 'pinned') {
      if (read === 'pinned' && identity !== undefined) return identity;
      // A path that starts with a version is sent as it is. The others get this engine's API version.
      const get = async (path: string): Promise<unknown> => (await send('GET', /^\/v\d/.test(path) ? path : api + path, undefined, [200])).value;
      const observed = `${type}:` + await dialect.identify(get);
      // A comparison must never replace the identity originally pinned for this client.
      if (read === 'fresh') return observed;
      identity ??= observed;
      return identity;
    },
    async image(reference) {
      const { value } = await apiRequest('GET', `/images/${encodeURIComponent(reference)}/json`, undefined, [200, 404]);
      if (!value) throw new RunError('IMAGE_NOT_LOCAL', 'The exact approved image reference must already be available locally.');
      const id = field(value, 'Id');
      const volumes = field(field(value, 'Config'), 'Volumes');
      if (typeof id !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(id) || field(value, 'Os') !== 'linux') throw unexpected();
      return { id, volumes: Object.keys(volumes ?? {}) };
    },
    async pull({ name, digest, platform }, options, report) {
      // Without the digest the engine would pull every tag of the repository.
      const query = new URLSearchParams({ fromImage: name, tag: digest, ...(platform !== undefined && { platform }) });
      await followPull({ socketPath, path: `${api}/images/create?${query}`, label }, options, report);
      const { value } = await apiRequest('GET', `/images/${encodeURIComponent(`${name}@${digest}`)}/json`, undefined, [200, 404],
        10_000, false, true);
      const held = field(value, 'RepoDigests');
      if (!Array.isArray(held) || !held.some((item: unknown) => typeof item === 'string' && item.endsWith('@' + digest))) {
        throw new RunError('IMAGE_UNVERIFIED', `${label} does not hold the image under the approved digest after the pull.`);
      }
    },
    // The tags of every local image. A read: nothing is pulled.
    async images() {
      const { value } = await apiRequest('GET', '/images/json', undefined, [200]);
      if (!Array.isArray(value)) throw unexpected();
      return value.flatMap((item: unknown): string[] => {
        const tags = field(item, 'RepoTags');
        return Array.isArray(tags) ? tags.filter((tag: unknown): tag is string =>
          typeof tag === 'string' && !tag.startsWith('<none>')) : [];
      });
    },
    // What `create` would send for each request. Nothing reaches the daemon here.
    plan: async (requests) => requests.map(planIntent),
    async create(intent) {
      const checked = checkIntent(intent);
      const { kind, name, body } = checked;
      if (kind === 'network') {
        const { value } = await apiRequest('POST', '/networks/create', body, [201]);
        return { id: exactId(value) };
      }
      if (kind === 'volume') {
        const { value } = await apiRequest('POST', '/volumes/create', body, [201]);
        // A local volume's opaque key is returned as Name. Docker may return an existing volume
        // on collision, so retain its creation identity and independently verify all marks.
        const stamp = field(value, 'CreatedAt');
        if (field(value, 'Name') !== name || field(value, 'Driver') !== 'local' ||
            typeof stamp !== 'string' || !stamp) throw unexpected();
        return { id: name, stamp };
      }
      const { platform } = checked;
      const query = `name=${encodeURIComponent(name)}` + (platform ? `&platform=${encodeURIComponent(platform)}` : '');
      const { value } = await apiRequest('POST', `/containers/create?${query}`, body, [201]);
      return { id: exactId(value) };
    },
    inspect,
    // Docker filters by label. Each result is checked again here, mark by mark, before it is returned.
    async find(kind, labels) {
      const marks = Object.entries(labels ?? {});
      if (!Object.hasOwn(routes, kind) || !marks.length) throw unexpected();
      const filters = encodeURIComponent(JSON.stringify({ label: marks.map(([key, value]) => `${key}=${value}`) }));
      const list = kind === 'container' ? '/containers/json?all=1&' : `/${routes[kind]}?`;
      const { value } = await apiRequest('GET', `${list}filters=${filters}`, undefined, [200]);
      const items: unknown = kind === 'volume' ? field(value, 'Volumes') ?? [] : value;
      if (!Array.isArray(items)) throw unexpected();
      return items.filter((item: unknown) => marks.every(([key, mark]) => field(field(item, 'Labels'), key) === mark))
        .map((item: unknown) => observed(kind, item));
    },
    async usage(id, expected) {
      const container = await confirm('container', id, expected);
      if (!container?.running) return null;
      // These have connections of their own, so a slow answer never delays the run. The container may end at any time.
      machineBytes ??= field((await apiRequest('GET', '/info', undefined, [200], 5_000, false, true)).value, 'MemTotal');
      const { status, value } = await apiRequest('GET', objectPath('container', id) + '/stats?stream=false&one-shot=true', undefined,
        [200, 404, 409], 5_000, false, true);
      return status === 200 ? containerUsage(value, machineBytes) : null;
    },
    async exec(id, expected, argv, { timeoutMs = 10_000, signal } = {}) {
      const attempt = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
      const container = await confirm('container', id, expected);
      if (!container?.running) throw new RunError('OWNERSHIP_MISMATCH', 'The recorded container is no longer running.');
      attempt.throwIfAborted();
      const { value: created } = await apiRequest('POST', objectPath('container', id) + '/exec', {
        Cmd: argv, AttachStdout: true, AttachStderr: true, AttachStdin: false, Tty: false,
        // Clear loader settings before the exec process (including env itself) starts.
        Env: ['LD_PRELOAD=', 'LD_LIBRARY_PATH=', 'LD_AUDIT=', 'GLIBC_TUNABLES=', 'LC_ALL=C'],
      }, [201]);
      attempt.throwIfAborted();
      const execId = exactId(created);
      const path = '/exec/' + execId;
      // Docker upgrades this stream on a separate connection. Its only target is
      // the exec ID returned by the pinned daemon for the verified container.
      const output = await attachExec(path + '/start', attempt);
      for (;;) {
        attempt.throwIfAborted();
        const { value } = await apiRequest('GET', path + '/json', undefined, [200]);
        const running = field(value, 'Running');
        if (field(value, 'ID') !== execId || field(value, 'ContainerID') !== id || typeof running !== 'boolean') throw unexpected();
        if (!running) {
          const code = field(value, 'ExitCode');
          if (typeof code !== 'number' || !Number.isInteger(code)) throw unexpected();
          return { ...output, code };
        }
        await delay(20, undefined, { signal: attempt });
      }
    },
    async attach(id, expected, { argv, env, tty, stdin, cwd, size, signal }, write) {
      const container = await confirm('container', id, expected);
      if (!container?.running) throw new RunError('OWNERSHIP_MISMATCH', 'The recorded container is no longer running.');
      signal.throwIfAborted();
      const { value: created } = await apiRequest('POST', objectPath('container', id) + '/exec', {
        Cmd: argv, Env: env, Tty: tty, AttachStdin: stdin !== undefined, AttachStdout: true, AttachStderr: true,
        ...(cwd !== undefined && { WorkingDir: cwd }), ...(size && { ConsoleSize: [size.rows, size.columns] }),
      }, [201]);
      const execId = exactId(created);
      const path = '/exec/' + execId;
      // The shared connection can go idle and close during a long session. An exec ID names one exec of one engine.
      const own = (method: Method, suffix: string, statuses: number[]) => apiRequest(method, path + suffix, undefined, statuses, 10_000, false, true);
      const socket = await openExec(path + '/start', tty, signal);
      const abort = () => socket.destroy(unavailable());
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();

      async function receive(): Promise<void> {
        let writes: (void | Promise<void>)[] = [];
        const decoder = frameDecoder((name, chunk) => { writes.push(write(name, chunk)); }, unexpected);
        for await (const chunk of socket as AsyncIterable<Buffer>) {
          writes = [];
          if (tty) writes.push(write('stdout', chunk));
          else decoder.push(chunk);
          await Promise.all(writes);
        }
        if (!tty) decoder.end();
      }
      async function finish(): Promise<number> {
        let failure: unknown;
        try {
          stdin?.pipe(socket);
          await receive();
        } catch (error) {
          // A command that ends without reading all its input breaks the stream. Its exit code still counts.
          failure = error;
        } finally {
          stdin?.unpipe(socket);
          socket.destroy();
          signal.removeEventListener('abort', abort);
        }
        for (;;) {
          signal.throwIfAborted();
          const { value } = await own('GET', '/json', [200]);
          const running = field(value, 'Running');
          if (field(value, 'ID') !== execId || field(value, 'ContainerID') !== id || typeof running !== 'boolean') throw unexpected();
          if (!running) {
            const code = field(value, 'ExitCode');
            if (typeof code !== 'number' || !Number.isInteger(code)) throw unexpected();
            return code;
          }
          if (failure) throw failure instanceof RunError ? failure : unavailable();
          await delay(20, undefined, { signal });
        }
      }
      return {
        exit: finish(),
        async running() {
          const { status, value } = await own('GET', '/json', [200, 404]);
          // An engine forgets an exec with its container, or some time after it ended.
          return status !== 404 && field(value, 'Running') !== false;
        },
        async resize({ rows, columns }) {
          await own('POST', `/resize?h=${rows}&w=${columns}`, [200, 201]);
        },
      };
    },
    async logs(id, expected) {
      if (!(await confirm('container', id, expected))) return '';
      const { value } = await apiRequest('GET', objectPath('container', id) +
        '/logs?stdout=1&stderr=1&timestamps=1&tail=60', undefined, [200, 404], 1_000, true);
      if (value !== null && !Buffer.isBuffer(value)) throw unexpected();
      return demultiplex(value);
    },
    async follow(id, expected, { signal, live, since }, write) {
      if (!(await confirm('container', id, expected))) return;
      const query = `/logs?stdout=1&stderr=1&follow=${live ? 1 : 0}` + (since === undefined ? '' : `&since=${since}`);
      await stream(objectPath('container', id) + query, signal, frameDecoder(write, unexpected));
    },
    async state(id, expected) {
      if (!(await confirm('container', id, expected))) return null;
      const { value } = await apiRequest('GET', objectPath('container', id) + '/json', undefined, [200, 404]);
      if (!value) return null;
      const state = field(value, 'State');
      const marks = field(field(value, 'Config'), 'Labels');
      if (field(value, 'Id') !== id || !state ||
          !Object.entries(expected.labels).every(([key, label]) => field(marks, key) === label)) {
        throw new RunError('OWNERSHIP_MISMATCH', `${label} ownership changed before reading workload state.`);
      }
      const running = field(state, 'Running');
      const exitCode = field(state, 'ExitCode');
      const health = field(field(state, 'Health'), 'Status');
      if (typeof running !== 'boolean' || typeof exitCode !== 'number' ||
          (health !== undefined && typeof health !== 'string')) throw unexpected();
      return { running, exitCode, health };
    },
    async start(id, expected) {
      if (!(await confirm('container', id, expected))) throw new RunError('OWNERSHIP_MISMATCH', 'The recorded container disappeared.');
      await apiRequest('POST', objectPath('container', id) + '/start', undefined, [204, 304]);
      const actual = await confirm('container', id, expected);
      if (!actual || !Array.isArray(actual.ports)) throw unexpected();
      const published = actual.ports.flatMap((binding: unknown): Publication[] => {
        if (!binding || typeof binding !== 'object' || Array.isArray(binding)) throw unexpected();
        const port = field(binding, 'PublicPort');
        if (port === undefined) return [];
        const target = field(binding, 'PrivatePort');
        const protocol = field(binding, 'Type');
        const host = field(binding, 'IP') ?? (dialect.published ? '' : undefined);
        if (typeof target !== 'number' || typeof port !== 'number' ||
            typeof protocol !== 'string' || typeof host !== 'string') throw unexpected();
        return [{ target, protocol, host, port }];
      });
      if (!dialect.published) return published;
      const { value } = await apiRequest('GET', objectPath('container', id) + '/json', undefined, [200]);
      if (field(value, 'Id') !== id) throw unexpected();
      try {
        dialect.published(published, value);
      } catch (error) {
        // The workload must not keep an address it was never given. It stays on record and is removed with the run.
        await apiRequest('POST', objectPath('container', id) + '/stop?t=0', undefined, [204, 304, 404]);
        throw error;
      }
      return published;
    },
    async remove(kind, id, expected) {
      const path = objectPath(kind, id);
      const actual = await confirm(kind, id, expected);
      if (!actual) return;
      if (kind === 'container' && actual.active) {
        await apiRequest('POST', path + '/stop?t=3', undefined, [204, 304, 404]);
        if (!(await confirm(kind, id, expected))) return;
      }
      await apiRequest('DELETE', path, undefined, [204, 404]);
    },
  };
}
