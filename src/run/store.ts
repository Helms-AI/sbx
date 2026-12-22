import type { Logins, RunReader, RunRecord, RunStore, StoreOptions } from './journal.ts';
import { runVersion, validRecord, validLogins } from './journal.ts';
import { identityDecoder, type RunId } from '../domain/identity.ts';
export { runVersion, states, kinds, marks, objectName, isProcessIdentity } from './journal.ts';
import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, readdir, realpath, rename, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DiscoveryError } from '../errors.ts';
import { isWithin, readText } from '../files.ts';
import { ownedDirectory, sameIdentity } from '../trust/identity.ts';
import { RunError } from './errors.ts';
import { runId, uuidPattern } from '../domain/identity.ts';
import { volumeFiles } from './volume-journal.ts';

export { uuidPattern };
export const validId = runId.accepts;
const storeIdentity = identityDecoder<'store'>();
function code(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined;
}

const maxBytes = 1024 * 1024;
const invalidRecord = () => new RunError('RUN_RECORD_INVALID', 'The run journal is invalid or belongs to another store.');
const invalidStore = () => new DiscoveryError('RUN_STORE', 'Use an operator-owned run directory with mode 0700 outside the checkout and grant store.');

async function inspectPrivateFile(path: string, maxLinks = 1): Promise<void> {
  const info = await lstat(path);
  if (!info.isFile() || info.nlink > maxLinks || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o600) {
    throw invalidRecord();
  }
}

async function readJSON(path: string, maxLinks?: number): Promise<unknown> {
  try {
    await inspectPrivateFile(path, maxLinks);
    return JSON.parse(await readText(path, maxBytes));
  } catch (error) {
    if (error instanceof SyntaxError || ['ELOOP', 'FILE_LIMIT', 'INVALID_FILE'].includes(code(error) ?? '')) throw invalidRecord();
    throw error;
  }
}

async function atomicJSON<T>(directory: string, target: string, value: T, exclusive = false): Promise<void> {
  const data = JSON.stringify(value, null, 2) + '\n';
  if (Buffer.byteLength(data) > maxBytes) throw new RunError('RUN_RECORD_LIMIT', 'The run journal exceeds its size limit.');
  const pending = join(directory, `.pending-${randomUUID()}`);
  const file = await open(pending, 'wx', 0o600);
  try {
    try {
      await file.chmod(0o600);
      await file.writeFile(data);
      await file.sync();
    } finally {
      await file.close();
    }
    if (exclusive) {
      await link(pending, target);
      await rm(pending);
    } else {
      await rename(pending, target);
    }
    const parent = await open(directory, 'r');
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
  } finally {
    await rm(pending, { force: true });
  }
}

function checkRecord(value: unknown, id: string, storeId?: string): RunRecord {
  if (!validRecord(value, id, storeId)) throw invalidRecord();
  return value;
}

async function withLock<T>(lockPath: string, effect: () => T | Promise<T>): Promise<T> {
  await inspectPrivateFile(lockPath);
  // A transaction holds the OS lock across awaits. The OS releases it when the process dies.
  const db = new DatabaseSync(lockPath);
  try {
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (error) {
      if (error instanceof Error && 'errcode' in error && (error.errcode === 5 || error.errcode === 6)) throw new RunError('RUN_BUSY', 'The run is being changed.');
      throw error;
    }
    return await effect();
  } finally {
    db.close();
  }
}

export async function openRunStore(input: string, { initialize = false, create = false, roots = [] }: StoreOptions = {}): Promise<RunStore> {
  if (typeof input !== 'string' || !isAbsolute(input)) throw invalidStore();
  if (initialize && create) {
    const parent = await ownedDirectory(dirname(input), 'RUN_STORE');
    const candidate = join(parent.path, basename(input));
    if (roots.some((root) => isWithin(root, candidate) || isWithin(root, resolve(input)))) throw invalidStore();
    await mkdir(candidate, { mode: 0o700 }).catch((error: unknown) => {
      if (code(error) !== 'EEXIST') throw error;
    });
  }
  const directory = await ownedDirectory(input, 'RUN_STORE');
  const path = directory.path;
  const info = await lstat(input);
  if (!info.isDirectory() || (info.mode & 0o777) !== 0o700 ||
      roots.some((root) => isWithin(root, path) || isWithin(root, resolve(input)))) throw invalidStore();
  const marker = join(path, '.store.json');

  let metadata: unknown;
  try {
    try {
      // Initializers publish the marker with link(2), briefly leaving a second link.
      metadata = await readJSON(marker, 2);
    } catch (error) {
      if (code(error) !== 'ENOENT') throw error;
      if (initialize) {
        try {
          await atomicJSON(path, marker, { version: runVersion, id: randomUUID(), directory }, true);
        } catch (createError) {
          if (code(createError) !== 'EEXIST') throw createError;
        }
        metadata = await readJSON(marker, 2);
      }
    }
  } catch (error) {
    if (code(error) === 'RUN_RECORD_INVALID') throw invalidStore();
    throw error;
  }
  let storeId: RunStore['id'];
  if (metadata !== undefined) {
    if (!metadata || typeof metadata !== 'object' || !('version' in metadata) || metadata.version !== runVersion ||
        !('id' in metadata) || !storeIdentity.accepts(metadata.id) ||
        !('directory' in metadata) || !sameIdentity(metadata.directory, directory)) throw invalidStore();
    storeId = metadata.id;
  }
  const base = (id: string) => {
    if (!validId(id)) throw new DiscoveryError('INVALID_RUN_ID', 'Provide an opaque run ID.');
    return join(path, id);
  };

  async function identitiesPath(id: string): Promise<string> {
    const work = base(id) + '.work';
    const info = await lstat(work);
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700) {
      throw invalidRecord();
    }
    return join(work, 'identities.json');
  }

  return {
    id: storeId,
    ...volumeFiles(path, storeId, { readJSON, atomicJSON, withLock, invalidStore, invalidRecord }),
    logPath: (id) => base(id) + '.log',
    outputPath: (id) => base(id) + '.output',
    eventsPath: (id) => base(id) + '.events.jsonl',
    workPath: (id) => base(id) + '.work',
    async saveIdentities(id: string, identities: Logins): Promise<void> {
      if (!validLogins(identities)) throw invalidRecord();
      const target = await identitiesPath(id);
      return atomicJSON(dirname(target), target, identities, true);
    },
    async readIdentities(id: string): Promise<Logins> {
      const identities = await readJSON(await identitiesPath(id));
      if (!validLogins(identities)) throw invalidRecord();
      return identities;
    },
    async removeIdentities(id: string): Promise<void> {
      try {
        await rm(await identitiesPath(id), { force: true });
      } catch (error) {
        if (code(error) !== 'ENOENT') throw error;
      }
    },
    async stopRequested(id: string): Promise<boolean> {
      try {
        await inspectPrivateFile(base(id) + '.stop');
        return true;
      } catch (error) {
        if (code(error) === 'ENOENT') return false;
        throw error;
      }
    },
    async requestStop(id: string): Promise<void> {
      const file = await open(base(id) + '.stop', 'wx', 0o600).catch((error: unknown) => {
        if (code(error) !== 'EEXIST') throw error;
      });
      if (file) {
        try {
          await file.chmod(0o600);
        } finally {
          await file.close();
        }
      }
    },
    // Every save renames a new file into place, so the inode changes with the content.
    async stamp(id: string): Promise<string | null> {
      try {
        const info = await lstat(base(id) + '.json', { bigint: true });
        return `${info.ino}:${info.mtimeNs}:${info.size}`;
      } catch (error) {
        if (code(error) === 'ENOENT') return null;
        throw error;
      }
    },
    async ids(): Promise<RunId[]> {
      const entries = await readdir(path);
      const ids = entries.filter((name) => name.endsWith('.json')).map((name) => name.slice(0, -5)).filter(validId).sort();
      if (!storeId && ids.length) throw invalidRecord();
      return ids;
    },
    async read(id: string): Promise<RunRecord> {
      const target = base(id) + '.json';
      try {
        return checkRecord(await readJSON(target), id, storeId);
      } catch (error) {
        if (code(error) === 'ENOENT') throw new DiscoveryError('RUN_NOT_FOUND', 'No run with that ID exists in this store.');
        throw error;
      }
    },
    save(run: RunRecord): Promise<void> {
      return atomicJSON(path, base(run.id) + '.json', checkRecord(run, run.id, storeId));
    },
    async lock<T>(id: string, effect: () => T | Promise<T>, create = false): Promise<T> {
      const lockPath = base(id) + '.lock';
      if (create) {
        const f = await open(lockPath, 'wx', 0o600);
        try {
          await f.chmod(0o600);
        } finally {
          await f.close();
        }
      }
      return withLock(lockPath, effect);
    },
  };
}

export async function selectRun(store: RunReader, tree: string, id?: string): Promise<RunRecord> {
  if (id !== undefined) {
    const record = await store.read(id);
    if (record.tree !== tree) throw new DiscoveryError('RUN_TREE_MISMATCH', 'The run belongs to a different tree.');
    return record;
  }
  let selected;
  for (const candidate of await store.ids()) {
    const record = await store.read(candidate);
    if (record.tree !== tree || ['stopped', 'failed'].includes(record.status)) continue;
    if (selected) throw new DiscoveryError('RUN_AMBIGUOUS', 'Several runs match this tree. Use ls to find and provide a run ID.');
    selected = record;
  }
  if (!selected) throw new DiscoveryError('RUN_NOT_FOUND', 'No active run matches this tree. Provide an ID to select a recorded run.');
  return selected;
}

export async function scopedTree(tree?: string): Promise<string> {
  const path = resolve(tree ?? process.cwd());
  try {
    return await realpath(path);
  } catch (error) {
    if (code(error) === 'ENOENT' || code(error) === 'ENOTDIR') return path;
    throw error;
  }
}
