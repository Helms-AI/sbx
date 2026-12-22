import type { Values } from '../commands/dispatch.ts';
import { defaultGrantStore } from '../stores.ts';
import { withApprovedPlan } from '../trust/index.ts';
import { deny } from '../trust/identity.ts';
import { engineFlags, resolveProviders } from '../wiring/index.ts';
import type { DockerApi } from './docker-contracts.ts';
import { RunError } from './errors.ts';
import type { PullProgress, PullTarget } from './pull-stream.ts';
import { selectedProfile } from './profile.ts';

/** One line of `image pull`. The last line of a pull that worked is the result. */
export type PullLine = { version: 1; reference: string } & (
  ({ type: 'progress' } & PullProgress) | { type: 'result'; digest: string; id: string; pulled: boolean });
type PullEngine = Pick<DockerApi, 'type' | 'identify' | 'image' | 'pull' | 'close'>;
interface PulledPlan {
  capabilities: { containers: readonly { id: string; image?: unknown; imageSource?: unknown; build?: unknown }[] };
  workloads: readonly { id: string; engineOptions?: Readonly<Record<string, unknown>> }[];
}
interface PullRequest {
  values: Pick<Values, 'tree' | 'compose' | 'config' | 'profile' | 'input' | 'grant-store' | 'plugin-store' | 'docker-socket'>;
  reference: string; launcher: string | undefined; signal: AbortSignal; write(line: string): void;
}

const progressEveryMs = 250;
const part = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*';
const exact = new RegExp(`^((?:[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?(?::\\d{1,5})?/)?${part}(?:/${part})*)(?::\\w[\\w.-]{0,127})?@(sha256:[a-f0-9]{64})$`);

/** Splits a reference into what a pull needs. A tag beside the digest is dropped: the digest alone decides. */
export function parseImageReference(reference: string): Pick<PullTarget, 'name' | 'digest'> {
  const [, name, digest] = reference.length <= 512 ? exact.exec(reference) ?? [] : [];
  if (!name || !digest) {
    throw new RunError('IMAGE_REFERENCE', 'Name the image by its exact digest, as <repository>@sha256:<64 hex digits>. ' +
      'Pin that digest in the plan and review it first.');
  }
  return { name, digest };
}

/**
 * The platforms the plan needs this image for. Empty when no container takes the reference from the engine.
 * A run in virtual machines also needs the engine image that this release of sbx names. The approval pins the release.
 */
export function imagePlatforms(plan: PulledPlan, reference: string, engine: string, engineImage?: string): (string | undefined)[] {
  if (reference === engineImage && plan.capabilities.containers.length) return [undefined];
  // A plug-in or a build supplies its own image, so its reference was never meant for a registry.
  const users = plan.capabilities.containers.filter(({ image, imageSource, build }) => image === reference && !imageSource && !build);
  return [...new Set(users.map(({ id }) => {
    const options = plan.workloads.find((workload) => workload.id === id)?.engineOptions?.[engine];
    const platform: unknown = options && typeof options === 'object' ? Reflect.get(options, 'platform') : undefined;
    return typeof platform === 'string' ? platform : undefined;
  }))];
}

const canPull = (engine: object): engine is PullEngine => 'pull' in engine && typeof engine.pull === 'function';

/** The bound runtime, if it is located and can pull. */
export function pullEngine(engine: object | undefined, type: string): PullEngine {
  if (!engine) throw new RunError('ENGINE_SOCKET_REQUIRED', 'Select the engine to pull with, such as with --docker-socket.');
  if (!canPull(engine)) throw new RunError('PROVIDER_CAPABILITY', `The ${type} runtime cannot pull images.`);
  return engine;
}

/**
 * Pulls one image that the current approval of this checkout names by digest. The approval is checked in full
 * before the engine is asked anything. Nothing else in sbx pulls with a built-in image source.
 */
export async function pullImage({ values, reference, launcher, signal, write }: PullRequest): Promise<void> {
  const target = parseImageReference(reference);
  const { 'grant-store': grantStore = defaultGrantStore(), 'plugin-store': pluginStore, 'docker-socket': _socket, ...options } = values;
  const providers = await resolveProviders({
    tree: values.tree, profile: await selectedProfile(values), flags: engineFlags(values), pluginStore,
  });
  const authority = { launcher, grantStore, pluginStore, providers: providers.records, plugins: providers.plugins };
  const print = (line: PullLine) => write(JSON.stringify(line));

  await withApprovedPlan(options, authority, async ({ plan }) => {
    const { type } = providers.runtime.instance;
    const platforms = imagePlatforms(plan, reference, type, providers.records.runtime?.isolation?.engineImage);
    if (!platforms.length) {
      deny('TRUST_IMAGE', 'No container of the approved plan uses this exact image reference. --profile selects another profile.');
    }
    let engine = pullEngine(providers.open('runtime'), type);
    try {
      const identity = await engine.identify();
      let pulled = false;
      // The engine cannot say which platforms of a digest it holds, so a named one is always asked for. Its own
      // platform comes first, while a held image can still only be that one.
      const wanted = [...platforms.filter((platform) => platform === undefined), ...platforms.filter((platform) => platform !== undefined)];
      for (const platform of wanted) {
        if (platform === undefined && await holds(engine, reference)) continue;
        let last = -Infinity;
        await engine.pull({ ...target, platform }, { signal }, (progress) => {
          if (performance.now() - last < progressEveryMs) return;
          last = performance.now();
          print({ version: 1, type: 'progress', reference, ...progress });
        });
        pulled = true;
      }
      if (pulled) {
        // A client keeps one connection and never replaces it. The engine may have closed it during a long pull.
        engine.close();
        engine = pullEngine(providers.open('runtime'), type);
        if (await engine.identify() !== identity) throw new RunError('ENGINE_CHANGED', 'The engine changed during the pull.');
      }
      // The same lookup that `up` makes.
      const { id } = await engine.image(reference);
      print({ version: 1, type: 'result', reference, digest: target.digest, id, pulled });
    } finally {
      engine.close();
    }
  });
}

const holds = (engine: PullEngine, reference: string): Promise<boolean> => engine.image(reference).then(() => true, (error: unknown) => {
  if (error instanceof RunError && error.code === 'IMAGE_NOT_LOCAL') return false;
  throw error;
});
