#!/usr/bin/env node
import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

// Verifies a downloaded sbx release without the network. It uses nothing but Node.js, because it must run before
// anything of the release does.

/** The public keys that sign sbx releases: the raw 32 bytes of each Ed25519 key, in base64. */
export const releaseKeys: readonly string[] = ['WuQKZkfoVgtNx3dW2YB1GTX3cSitR3FY56j8jerJ6dA='];
export const manifestName = 'release.json';
export const signatureName = manifestName + '.sig';
export const versionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export interface ReleaseFile { name: string; size: number; sha256: string }
export interface ReleaseManifest {
  version: 1;
  purpose: 'sbx-release';
  /** SHA-256 of the raw public key. */
  keyId: string;
  release: string;
  /** The oldest Node.js that runs this release. */
  node: string;
  /** The versions of each published schema, as `sbx capabilities` reports them. */
  schemas: Record<string, string[]>;
  files: ReleaseFile[];
}
export interface ReleaseCommand {
  readonly args: readonly string[];
  readonly out: (line: string) => void;
  readonly error: (line: string) => void;
}
export type ReleaseExit = 0 | 1 | 2;

// A raw Ed25519 key follows this fixed header in its DER form.
const header = Buffer.from('302a300506032b6570032100', 'hex');
export const publicKeyOf = (key: KeyObject): string => key.export({ format: 'der', type: 'spki' }).subarray(header.length).toString('base64');
export const keyIdOf = (key: string): string => createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex');
export const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

function openKey(key: string): KeyObject {
  const raw = Buffer.from(key, 'base64');
  if (raw.length !== 32) throw new Error('A release key is the base64 of 32 bytes.');
  return createPublicKey({ key: Buffer.concat([header, raw]), format: 'der', type: 'spki' });
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const isFile = (value: unknown): value is ReleaseFile => isRecord(value) &&
  typeof value['name'] === 'string' && /^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(value['name']) &&
  Number.isSafeInteger(value['size']) && Number(value['size']) >= 0 &&
  typeof value['sha256'] === 'string' && /^[a-f0-9]{64}$/.test(value['sha256']);
const isManifest = (value: unknown): value is ReleaseManifest => isRecord(value) && value['version'] === 1 &&
  value['purpose'] === 'sbx-release' && typeof value['keyId'] === 'string' && typeof value['release'] === 'string' &&
  typeof value['node'] === 'string' && isRecord(value['schemas']) && Array.isArray(value['files']) && value['files'].length > 0 &&
  value['files'].every(isFile) && new Set(value['files'].map(({ name }) => name)).size === value['files'].length;

async function regularFile(directory: string, name: string): Promise<Buffer> {
  const path = join(directory, name);
  const info = await lstat(path).catch(() => { throw new Error(`The release has no ${name}.`); });
  if (!info.isFile()) throw new Error(`${name} is not a regular file.`);
  return readFile(path);
}

/**
 * Checks the signature over the exact bytes of the manifest, and only then reads it and compares every file.
 * A field it doesn't know is ignored, so a later release can add one. Another `version` is refused.
 */
export async function verifyRelease(directory: string, version: string, keys: readonly string[] = releaseKeys): Promise<ReleaseManifest> {
  if (!keys.length) throw new Error('Name the public key that the release must be signed with.');
  const bytes = await regularFile(directory, manifestName);
  const text = (await regularFile(directory, signatureName)).toString('utf8').replace(/\n$/, '');
  const signature = Buffer.from(text, 'base64');
  const signer = signature.length === 64 && signature.toString('base64') === text
    ? keys.find((key) => verify(null, bytes, openKey(key), signature)) : undefined;
  if (signer === undefined) throw new Error('The signature of the manifest is not from a trusted release key.');
  const manifest: unknown = JSON.parse(bytes.toString('utf8'));
  if (!isManifest(manifest) || manifest.keyId !== keyIdOf(signer)) throw new Error('The signed manifest is not one for an sbx release.');
  if (manifest.release !== version) throw new Error(`The release is version ${manifest.release}, not the version ${version} you asked for.`);
  for (const { name, size, sha256: digest } of manifest.files) {
    const content = await regularFile(directory, name);
    if (content.length !== size) throw new Error(`${name} has another size than the signed one.`);
    if (sha256(content) !== digest) throw new Error(`${name} has another SHA-256 than the signed one.`);
  }
  const known = new Set([manifestName, signatureName, ...manifest.files.map(({ name }) => name)]);
  const unlisted = (await readdir(directory)).filter((name) => !known.has(name));
  if (unlisted.length) throw new Error(`The signed manifest does not list: ${unlisted.join(', ')}.`);
  return manifest;
}

export async function verifyCommand({ args, out, error }: ReleaseCommand): Promise<ReleaseExit> {
  const [directory, version, key, ...extra] = args;
  if (!directory || !version || extra.length) {
    error('Usage: node scripts/verify-release.mts <release-directory> <version> [public-key]');
    return 2;
  }
  try {
    const { files, keyId } = await verifyRelease(directory, version, key === undefined ? releaseKeys : [key]);
    out(`sbx ${version} is signed by release key ${keyId}, and all ${files.length} files match.`);
    return 0;
  } catch (problem) {
    error(problem instanceof Error ? problem.message : 'The release could not be verified.');
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await verifyCommand({ args: process.argv.slice(2), out: console.log, error: console.error });
}
