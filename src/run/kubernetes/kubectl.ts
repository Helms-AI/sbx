import { field } from './wire.ts';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { DiscoveryError } from '../../errors.ts';
import { RunError } from '../errors.ts';
import { openProgram, type CallOptions, type Pin, type Result } from '../program.ts';

export interface Settings { kubectl?: string; context?: string; kubeconfig?: string; namespacePrefix?: string }
export type { Pin };
export interface Limits { callMs?: number; goneMs?: number }
interface Local { server: string; name: unknown }
export interface Command { executable: string; args: string[]; env: Record<string, string> }
interface Kubectl {
  local(): Promise<Local>;
  call(args: string[], options?: CallOptions): Promise<Result>;
  pin(): Promise<Pin>;
  get(path: string): Promise<unknown>;
  post(path: string, body: object): Promise<unknown>;
  put(path: string, body: object): Promise<unknown>;
  delete(path: string, body: object): Promise<unknown>;
  command(args: string[]): Promise<Command>;
}

// Every call to the cluster goes through one pinned `kubectl` program. This module starts it and
// decides which cluster it may reach. Nothing else in sbx starts kubectl.

const requestSeconds = 10;
const loopbackHosts = ['127.0.0.1', '[::1]', 'localhost'];
// A discovery cache would be written under the operator's home. This path cannot be created, so none is kept.
const noCache = '/dev/null/sbx';

const unavailable = (message = 'Could not reach the local cluster through the accepted kubectl.'): RunError =>
  new RunError('ENGINE_UNAVAILABLE', message);
export const unexpected = (): RunError => new RunError('ENGINE_RESPONSE', 'The cluster returned an unexpected response.');

// Reasons that are an answer from the API server: the request changed nothing.
const refusals = ['AlreadyExists', 'BadRequest', 'Conflict', 'Forbidden', 'Gone', 'Invalid', 'MethodNotAllowed', 'NotAcceptable',
  'NotFound', 'RequestEntityTooLarge', 'Unauthorized', 'UnsupportedMediaType'];

/** The API server's reason for a failed call, such as `NotFound`, or undefined when kubectl gave none. */
export const serverReason = (stderr: string): string | undefined => /^Error from server \(([A-Za-z]+)\):/m.exec(stderr)?.[1];

/** Loopback only. A cluster on another machine breaks the "your machine only" rule. */
export function localServer(server: string): boolean {
  let url;
  try { url = new URL(server); } catch { url = undefined; }
  return url !== undefined && url.protocol === 'https:' && loopbackHosts.includes(url.hostname) && !url.username && !url.password;
}

/**
 * Opens the kubectl of one provider instance. `pin` is the path and SHA-256 that the grant or the run
 * journal recorded. Without one, the first use pins the program as found. `callMs` bounds one call.
 */
export function openKubectl({ kubectl, context, kubeconfig }: Settings = {}, pin?: Pin,
  { callMs = (requestSeconds + 5) * 1000 }: Limits = {}): Kubectl {
  let cluster: Promise<Local> | undefined;

  function settings(): string {
    if (typeof kubectl !== 'string' || !isAbsolute(kubectl) || typeof context !== 'string' || !context ||
        (kubeconfig !== undefined && (typeof kubeconfig !== 'string' || !isAbsolute(kubeconfig)))) {
      throw new DiscoveryError('ENGINE_KUBECTL', 'The kubernetes provider needs a context and absolute paths to kubectl ' +
        'and to the kubeconfig, from machine or private settings.');
    }
    return kubectl;
  }

  const program = openProgram({ name: 'kubectl', code: 'ENGINE_KUBECTL', path: settings, callMs, pin, unexpected });

  // The flags of every call. The environment is empty, so these alone choose the cluster.
  const globals = (server?: string, timeout = requestSeconds) => [
    '--kubeconfig=' + (kubeconfig ?? join(homedir(), '.kube', 'config')), '--context=' + context,
    '--request-timeout=' + timeout + 's', '--cache-dir=' + noCache, ...(server ? ['--server=' + server] : []),
  ];

  // Read from the kubeconfig before anything else, once for this command. Every later call names
  // this server itself, so a kubeconfig that changes afterwards cannot move the command elsewhere.
  function local(): Promise<Local> {
    cluster ??= (async () => {
      const { code, stdout } = await program.call([...globals(), 'config', 'view', '--minify', '-o', 'json']);
      if (code !== 0) throw unavailable(`The kubeconfig has no usable context named "${context}".`);
      let view: unknown;
      try { view = JSON.parse(stdout); } catch { throw unexpected(); }
      const record = field(view, 'clusters', '0');
      const entry = field(record, 'cluster');
      const server = field(entry, 'server');
      const user = field(view, 'users', '0', 'user');
      if (typeof server !== 'string') throw unexpected();
      if (!localServer(server) || field(entry, 'proxy-url') !== undefined) {
        throw new DiscoveryError('PROVIDER_REMOTE', `The kubernetes provider reaches only a cluster on this machine. The ` +
          `context "${context}" names a server that is not on a loopback address, or goes through a proxy.`);
      }
      // A credential plug-in is another program, started by kubectl with the kubeconfig's own arguments.
      if (field(user, 'exec') !== undefined || field(user, 'auth-provider') !== undefined) {
        throw new RunError('ENGINE_UNSUPPORTED', 'The kubernetes provider does not run credential plug-ins. Use a context ' +
          'with a client certificate or a token, as local clusters write.');
      }
      return { server, name: field(record, 'name') };
    })();
    return cluster;
  }

  async function call(args: string[], options?: CallOptions): Promise<Result> {
    const { server } = await local();
    return program.call([...globals(server), ...args], options);
  }

  // One REST call. kubectl is the transport: `--raw` sends the path as given and prints the reply.
  async function api(verb: 'create' | 'replace' | 'get' | 'delete', path: string, body?: object,
    { absent = false, timeoutMs }: { absent?: boolean; timeoutMs?: number } = {}): Promise<unknown> {
    const { code, stdout, stderr } = await call([verb, '--raw', path, ...(body === undefined ? [] : ['-f', '-'])],
      { input: body === undefined ? undefined : JSON.stringify(body), timeoutMs });
    if (code !== 0) {
      const reason = serverReason(stderr);
      if (reason === 'NotFound' && absent) return null;
      if (!reason) throw unavailable();
      throw Object.assign(new RunError('ENGINE_OPERATION', `The cluster refused the request: ${reason}.`),
        { reason, refused: refusals.includes(reason) });
    }
    try { return JSON.parse(stdout); } catch { throw unexpected(); }
  }

  return {
    local,
    call,
    pin: () => program.pin(),
    /** `null` when the object is absent. */
    get: (path) => api('get', path, undefined, { absent: true }),
    post: (path, body) => api('create', path, body),
    put: (path, body) => api('replace', path, body),
    /** Deletes with the body's preconditions. `null` when the object is already gone. */
    delete: (path, body) => api('delete', path, body, { absent: true }),
    /** A long-lived kubectl command for sbx to start itself, such as a port-forward. */
    async command(args) {
      const { server } = await local();
      return { executable: (await program.pin()).path, args: [...globals(server, 0), ...args], env: {} };
    },
  };
}
