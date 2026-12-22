import { request } from 'node:http';
import { field } from './docker.ts';
import { RunError } from './errors.ts';

export interface PullTarget { name: string; digest: string; platform?: string | undefined }
/** What the engine has downloaded so far. `totalBytes` covers the layers whose size it knows, and is null before the first. */
export interface PullProgress { layers: number; layersDownloaded: number; downloadedBytes: number; totalBytes: number | null }
export interface PullOptions { signal: AbortSignal; /** How long the engine may stay silent. */ idleMs?: number }
interface Connection { socketPath: string; path: string; label: string }

const maxLine = 64 * 1024;
const layerId = /^[a-f0-9]{12,64}$/;
const amount = (value: unknown): number | undefined => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined);

// The engine's own words may name a proxy with its password, so they are only sorted, never repeated.
const reasons: readonly (readonly [RegExp, string])[] = [
  [/toomanyrequests|rate limit/i, 'The registry has reached its limit for this machine. Try again later.'],
  [/denied|unauthorized|authentication required/i, 'The registry refused access, or has no such repository. sbx sends no registry credentials, ' +
    'so pull a private image with the engine\'s own command.'],
  [/no matching manifest|no match for platform|no image found in/i, 'The image has no variant for the platform.'],
  [/not found|manifest unknown/i, 'The registry does not hold this image at this digest.'],
];
function refused(label: string, message: unknown): RunError {
  const [, reason] = reasons.find(([pattern]) => typeof message === 'string' && pattern.test(message)) ?? [];
  return new RunError('IMAGE_PULL_FAILED', reason ?? `${label} could not pull the image. Check that it can reach the registry.`);
}

function progressMeter(report: (progress: PullProgress) => void): (event: unknown) => void {
  const layers = new Map<string, { current: number; total?: number | undefined; done: boolean }>();
  return (event) => {
    const [id, status, detail] = [field(event, 'id'), field(event, 'status'), field(event, 'progressDetail')];
    if (typeof id !== 'string' || !layerId.test(id) || typeof status !== 'string') return;
    const complete = /^(?:Download complete|Pull complete|Already exists)/.test(status);
    const known = layers.get(id);
    // Podman ends with the ID of the image itself, which is not a layer.
    if (!known && complete && status !== 'Already exists') return;
    const layer = known ?? { current: 0, done: false };
    layers.set(id, layer);
    if (status === 'Downloading' && !layer.done) {
      layer.current = amount(field(detail, 'current')) ?? layer.current;
      layer.total = amount(field(detail, 'total')) || layer.total;
    }
    if (complete) {
      layer.done = true;
      layer.current = layer.total ?? layer.current;
    }
    const all = [...layers.values()];
    const sized = all.flatMap(({ total }) => total ?? []);
    report({
      layers: all.length, layersDownloaded: all.filter((item) => item.done).length,
      downloadedBytes: all.reduce((sum, { current }) => sum + current, 0),
      totalBytes: sized.length ? sized.reduce((sum, total) => sum + total, 0) : null,
    });
  };
}

/**
 * Asks the engine to pull and follows its answer to the end. The answer is one JSON object per line. Status 200
 * only says that the pull began: a failure arrives as a line. Leaving the connection makes the engine stop.
 */
export function followPull({ socketPath, path, label }: Connection, { signal, idleMs = 10 * 60_000 }: PullOptions,
  report: (progress: PullProgress) => void): Promise<void> {
  const unavailable = () => new RunError('ENGINE_UNAVAILABLE', `Could not communicate with the accepted local ${label} socket.`);
  const unexpected = () => new RunError('ENGINE_RESPONSE', `${label} returned an unexpected response.`);
  const cancelled = () => new RunError('IMAGE_PULL_CANCELLED', 'The pull was interrupted.');
  if (signal.aborted) return Promise.reject(cancelled());
  return new Promise((resolve, reject) => {
    const meter = progressMeter(report);
    const req = request({ socketPath, path, method: 'POST', agent: false });
    const stop = () => req.destroy(cancelled());
    const idle = setTimeout(() => req.destroy(new RunError('IMAGE_PULL_FAILED', `${label} stopped reporting on the pull.`)), idleMs);
    signal.addEventListener('abort', stop, { once: true });
    function settle(error?: unknown): void {
      clearTimeout(idle);
      signal.removeEventListener('abort', stop);
      if (error === undefined) resolve();
      else reject(error instanceof RunError ? error : unavailable());
      req.destroy();
    }
    function read(line: string): void {
      if (!line.trim()) return;
      let event: unknown;
      try { event = JSON.parse(line); } catch { throw unexpected(); }
      const failure = field(field(event, 'errorDetail'), 'message') ?? field(event, 'error');
      if (failure !== undefined) throw refused(label, failure);
      meter(event);
    }
    req.once('error', settle);
    req.once('close', () => settle(unavailable()));
    req.once('response', (response) => {
      let rest = '';
      const accepted = response.statusCode === 200;
      response.setEncoding('utf8');
      response.once('error', settle);
      response.on('data', (chunk: string) => {
        idle.refresh();
        rest += chunk;
        try {
          if (accepted) {
            const complete = rest.split('\n');
            rest = complete.pop() ?? '';
            complete.forEach(read);
          }
          if (rest.length > maxLine) throw unexpected();
        } catch (error) {
          settle(error);
        }
      });
      response.once('end', () => {
        try {
          if (accepted) read(rest);
          else {
            let message: unknown;
            try { message = field(JSON.parse(rest), 'message'); } catch { /* The status alone is the answer. */ }
            throw refused(label, message);
          }
          settle();
        } catch (error) {
          settle(error);
        }
      });
    });
    req.end();
  });
}
