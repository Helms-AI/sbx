import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { defaultLimits, scanTree, type Scan } from '../detect/scan.ts';
import { DiscoveryError } from '../errors.ts';
import { isWithin } from '../files.ts';
import { snapshotContext } from '../images/context.ts';
import { defaultConfig, detectedVersion, readOverlay } from '../plan/config.ts';
import { parseImageReference } from '../run/image-pull.ts';
import { listRuns } from '../run/query.ts';
import { ownedDirectory } from '../trust/identity.ts';

/** A template is a private directory that holds one overlay. Every other command takes it as its `--tree`. */
export interface Machine { readonly name: string; readonly tree: string; readonly image: string }
/** A template whose overlay can no longer be read keeps its place in the list, so that it can be removed. */
export interface DamagedMachine { readonly name: string; readonly tree: string; readonly problem: 'MACHINE_INVALID' }
export interface CreatedMachine extends Machine {
  readonly files?: { readonly copied: number; readonly skipped: Scan['skipped'] };
}
interface CreateRequest { store: string; name: string; image: string; files?: string | undefined }
interface RemoveRequest { store: string; name: string; runStore: string; busy?: (tree: string, runStore: string) => Promise<boolean> }

const namePattern = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const workload = 'machine';
const filesFolder = 'files';
const limits = Object.freeze({ memory: '2g', cpus: 2, pidsLimit: 512 });
const clusterLimits = Object.freeze({
  resources: { requests: { cpu: '100m', memory: '64Mi' }, limits: { cpu: '2', memory: '2Gi' } },
});
const lifetime = Object.freeze({ ttlSeconds: 3600, maxTtlSeconds: 8 * 3600, expireWhenTreeVanishes: true });
// The first process ends at once when asked to stop, and collects the processes that `exec` leaves behind.
const idle = 'trap "exit 0" TERM INT; while :; do sleep 3600 & wait $!; done';

function deny(code: string, message: string): never { throw new DiscoveryError(code, message); }
const codeOf = (error: unknown): unknown => (error instanceof Error && 'code' in error ? error.code : undefined);
const absent = (error: unknown): undefined => {
  if (codeOf(error) !== 'ENOENT') throw error;
  return undefined;
};

function requireName(name: string): void {
  if (!namePattern.test(name)) deny('MACHINE_NAME', 'Name a machine with 1 to 40 lowercase letters, digits or inner dashes.');
}

async function openStore(path: string): Promise<string> {
  const store = resolve(path);
  const info = await lstat(store).catch(absent);
  if (info && (!info.isDirectory() || (info.mode & 0o777) !== 0o700)) {
    deny('MACHINE_STORE', 'The machine store must be a real directory that only its owner can open (mode 0700).');
  }
  return info ? (await ownedDirectory(store, 'MACHINE_STORE')).path : store;
}

function overlayOf(image: string, withFiles: boolean): string {
  return JSON.stringify({
    apiVersion: detectedVersion, source: { kind: 'overlay' }, instance: lifetime,
    services: {
      [workload]: {
        run: 'container', workload: { image }, argv: ['sh', '-c', idle],
        ...(withFiles && { mount: { path: filesFolder, target: '/files' } }),
        // An engine reads only its own block, so an engine without one would run with no limits.
        engineOptions: { docker: limits, podman: limits, apple: limits, kubernetes: clusterLimits },
      },
    },
  }) + '\n';
}

async function copyFiles(from: string, target: string, store: string): Promise<NonNullable<CreatedMachine['files']>> {
  const root = await realpath(from).catch(() => deny('MACHINE_FILES', 'The files must be an existing directory.'));
  if (!(await lstat(root)).isDirectory()) deny('MACHINE_FILES', 'The files must be an existing directory.');
  if (isWithin(root, store) || isWithin(store, root)) deny('MACHINE_FILES', 'Choose a directory apart from the machine store.');
  await mkdir(target);
  const { files } = await snapshotContext(root, target).catch((error: unknown) => {
    if (!String(codeOf(error)).startsWith('IMAGE_CONTEXT_')) throw error;
    deny('MACHINE_FILES', 'The files could not be copied whole. A machine takes at most 4096 files, 16 MiB in one file and 128 MiB in all.');
  });
  const { skipped } = await scanTree(root, { ...defaultLimits, maxMilliseconds: 30_000 });
  // The image may run as another user, whatever the umask here. The template directory above stays closed to other accounts.
  await chmod(target, 0o755);
  for (const item of await readdir(target, { recursive: true, withFileTypes: true })) {
    const entry = join(item.parentPath, item.name);
    await chmod(entry, item.isDirectory() || (await lstat(entry)).mode & 0o100 ? 0o755 : 0o644);
  }
  return { copied: files, skipped };
}

/** Writes a template whole or not at all, and never over another one. */
export async function createMachine({ store: path, name, image, files }: CreateRequest): Promise<CreatedMachine> {
  requireName(name);
  parseImageReference(image);
  const requested = await openStore(path);
  await mkdir(requested, { recursive: true, mode: 0o700 });
  const store = await openStore(await realpath(requested));
  const tree = join(store, name);
  const pending = join(store, `.${randomUUID()}`);
  try {
    await mkdir(pending, { mode: 0o700 });
    const copied = files === undefined ? undefined : await copyFiles(files, join(pending, filesFolder), store);
    await writeFile(join(pending, defaultConfig), overlayOf(image, copied !== undefined), { mode: 0o600, flag: 'wx' });
    // A template is never empty, so the rename fails when one already has the name.
    await rename(pending, tree).catch((error: unknown) => {
      if (!['ENOTEMPTY', 'EEXIST', 'ENOTDIR'].includes(String(codeOf(error)))) throw error;
      deny('MACHINE_EXISTS', `A machine named ${name} exists. Remove it first, or choose another name.`);
    });
    return { name, tree, image, ...(copied && { files: copied }) };
  } finally {
    await rm(pending, { recursive: true, force: true });
  }
}

export async function listMachines(path: string): Promise<(Machine | DamagedMachine)[]> {
  const store = await openStore(path);
  const names = (await readdir(store).catch(absent) ?? []).filter((name) => namePattern.test(name)).sort();
  return Promise.all(names.map(async (name) => {
    const tree = join(store, name);
    const image = await readOverlay(tree).then(({ data }) => data.services?.[workload]?.workload?.image, (error: unknown) => {
      if (!(error instanceof DiscoveryError)) throw error;
      return undefined;
    });
    return image === undefined ? { name, tree, problem: 'MACHINE_INVALID' } : { name, tree, image };
  }));
}

const hasRun = async (tree: string, runStore: string): Promise<boolean> => {
  if (!await lstat(runStore).catch(absent)) return false;
  return (await listRuns({ store: runStore, tree })).runs.some(({ status }) => status !== 'stopped' && status !== 'failed');
};

/** Removes a template. Its approval stays in the grant store, where it matches no other content. */
export async function removeMachine({ store: path, name, runStore, busy = hasRun }: RemoveRequest): Promise<void> {
  requireName(name);
  const store = await openStore(path);
  const tree = join(store, name);
  const info = await lstat(tree).catch(absent);
  if (!info?.isDirectory()) deny('MACHINE_UNKNOWN', `No machine is named ${name}.`);
  if (await busy(tree, runStore)) deny('MACHINE_IN_USE', `The machine ${name} still has a run. Stop it first.`);
  const pending = join(dirname(tree), `.${randomUUID()}`);
  await rename(tree, pending);
  await rm(pending, { recursive: true, force: true });
}
