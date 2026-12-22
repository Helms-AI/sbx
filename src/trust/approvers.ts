import { createHash, createPublicKey, type KeyObject } from 'node:crypto';
import { lstat, open, readdir, rm, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { commandName } from '../branding.ts';
import { readText } from '../files.ts';
import { deny, operatorId, type Identity } from './identity.ts';

/** A host app that may approve plans with its signature. The fingerprint is the SHA-256 of its public key (SPKI, DER). */
export interface Approver { name: string; fingerprint: string; addedAt: string }
interface Registered extends Approver { key: KeyObject }

const fingerprintPattern = /^[a-f0-9]{64}$/;
const namePattern = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
const pem = /^\s*-----BEGIN PUBLIC KEY-----[A-Za-z0-9+/=\s]+-----END PUBLIC KEY-----\s*$/;
const keyLimit = 4096;
// Kept well past its expiry, so that no replay can pass the time check while its record is removed.
const usedForMs = 60 * 60_000;

const failed = (error: unknown, ...codes: string[]): boolean =>
  error instanceof Error && 'code' in error && typeof error.code === 'string' && codes.includes(error.code);
const approverPath = (store: Identity, fingerprint: string) => join(store.path, `approver-${fingerprint}.json`);

const fingerprintOf = (key: KeyObject): string => createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex');

// A P-256 public key in PEM form. A private key is refused, although it holds the public one.
function publicKeyOf(text: string): KeyObject | undefined {
  try {
    const key = pem.test(text) ? createPublicKey(text) : undefined;
    return key?.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1' ? key : undefined;
  } catch {
    return undefined;
  }
}

export function readPublicKey(text: string): { key: KeyObject; fingerprint: string } {
  const key = publicKeyOf(text) ?? deny('TRUST_APPROVER_KEY', 'Expected a P-256 public key in PEM form (BEGIN PUBLIC KEY).');
  return { key, fingerprint: fingerprintOf(key) };
}

export function requireName(name: string): void {
  if (!namePattern.test(name)) deny('TRUST_APPROVER_KEY', 'Name the app with 1 to 64 letters, digits, spaces, dots, dashes or underscores.');
}

export async function readKeyFile(path: string): Promise<string> {
  return readText(path, keyLimit).catch(() => deny('TRUST_APPROVER_KEY', 'Could not read the public key file.'));
}

/** Reads a file of the grant store under the rules of a grant: owned by this user, private and not linked. */
async function readOwned(path: string): Promise<unknown> {
  const info = await lstat(path);
  if (!info.isFile() || info.uid !== operatorId() || info.nlink !== 1 || (info.mode & 0o777) !== 0o600) return undefined;
  try {
    return JSON.parse(await readText(path, 2 * keyLimit)) as unknown;
  } catch {
    return undefined;
  }
}

async function createOwned(path: string, value: object): Promise<void> {
  const file = await open(path, 'wx', 0o600);
  try {
    await file.chmod(0o600);
    await file.writeFile(JSON.stringify(value));
    await file.sync();
  } finally {
    await file.close();
  }
}

function registered(value: unknown, fingerprint: string): Registered {
  if (value && typeof value === 'object' && 'name' in value && 'publicKey' in value && 'addedAt' in value &&
      typeof value.name === 'string' && typeof value.publicKey === 'string' && typeof value.addedAt === 'string') {
    const key = publicKeyOf(value.publicKey);
    if (key && fingerprintOf(key) === fingerprint) return { name: value.name, fingerprint, addedAt: value.addedAt, key };
  }
  deny('TRUST_STORE', `The grant store holds an invalid record of the app ${fingerprint}. Remove it with \`${commandName} approver remove\`.`);
}

export async function findApprover(store: Identity, fingerprint: string): Promise<Registered> {
  try {
    return registered(await readOwned(approverPath(store, fingerprint)), fingerprint);
  } catch (error) {
    if (failed(error, 'ENOENT')) deny('TRUST_APPROVER_UNKNOWN', 'No registered app has this key. A person registers it with `sbx approver add`.');
    throw error;
  }
}

export async function listApprovers(store: Identity): Promise<Approver[]> {
  const found = (await readdir(store.path)).flatMap((name) => /^approver-([a-f0-9]{64})\.json$/.exec(name)?.[1] ?? []);
  const approvers = await Promise.all(found.map((fingerprint) => findApprover(store, fingerprint)));
  return approvers.map(({ name, fingerprint, addedAt }) => ({ name, fingerprint, addedAt })).sort((a, b) => a.name.localeCompare(b.name));
}

export async function addApprover(store: Identity, name: string, publicKey: string, now: number): Promise<Approver> {
  requireName(name);
  const { fingerprint } = readPublicKey(publicKey);
  const approver = { name, fingerprint, addedAt: new Date(now).toISOString() };
  try {
    await createOwned(approverPath(store, fingerprint), { version: 1, ...approver, publicKey });
  } catch (error) {
    if (failed(error, 'EEXIST')) deny('TRUST_APPROVER_KEY', 'This key is already registered.');
    throw error;
  }
  return approver;
}

/** Works on a damaged record too, so that it can always be removed. */
export async function removeApprover(store: Identity, fingerprint: string): Promise<void> {
  try {
    if (!fingerprintPattern.test(fingerprint)) throw Object.assign(new Error(), { code: 'ENOENT' });
    await unlink(approverPath(store, fingerprint));
  } catch (error) {
    if (failed(error, 'ENOENT')) deny('TRUST_APPROVER_UNKNOWN', 'No registered app has this fingerprint. `sbx approver ls` lists them.');
    throw error;
  }
}

/** Records a one-time value before the approval takes effect. A second use fails, also from another process. */
export async function useOnce(store: Identity, { fingerprint, nonce, expiresAt }: { fingerprint: string; nonce: string; expiresAt: number }, now: number): Promise<void> {
  const id = createHash('sha256').update(`${fingerprint}:${nonce}`).digest('hex');
  try {
    await createOwned(join(store.path, `used-${id}.json`), { version: 1, expiresAt });
  } catch (error) {
    if (failed(error, 'EEXIST')) deny('TRUST_APPROVAL_USED', 'This approval has already been used. Ask the app for a new one.');
    throw error;
  }
  for (const name of await readdir(store.path)) {
    if (!/^used-[a-f0-9]{64}\.json$/.test(name)) continue;
    const path = join(store.path, name);
    const record = await readOwned(path).catch(() => undefined);
    if (record && typeof record === 'object' && 'expiresAt' in record && typeof record.expiresAt === 'number' && record.expiresAt + usedForMs < now) {
      await rm(path, { force: true });
    }
  }
}
