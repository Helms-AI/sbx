import { createPrivateKey, createPublicKey, sign, type KeyObject } from 'node:crypto';
import { lstat, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import packageManifest from '../package.json' with { type: 'json' };
import {
  keyIdOf, manifestName, publicKeyOf, releaseKeys, sha256, signatureName, verifyRelease, versionPattern,
  type ReleaseCommand, type ReleaseExit, type ReleaseFile, type ReleaseManifest,
} from './verify-release.mts';

// Signs a built release. The release workflow runs this in the protected environment that holds the key.

export interface SignCommand extends ReleaseCommand {
  /** The Ed25519 private key: PKCS #8 DER in base64, on one line. */
  readonly secret: string | undefined;
}

function openSecret(secret: string | undefined): KeyObject {
  if (!secret) throw new Error('SBX_RELEASE_KEY holds no key.');
  let key: KeyObject;
  // The reason is left out, because it could describe the key.
  try { key = createPrivateKey({ key: Buffer.from(secret, 'base64'), format: 'der', type: 'pkcs8' }); } catch { throw new Error('SBX_RELEASE_KEY is not a private key.'); }
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('SBX_RELEASE_KEY is not an Ed25519 key.');
  return key;
}

/** The oldest Node.js in a range such as `24.x`, the form that package.json uses. */
export function oldestNode(range: string): string {
  const [, major] = /^(\d+)\.x$/.exec(range) ?? [];
  if (!major) throw new Error(`package.json has a Node.js range that names no oldest version: ${range}`);
  return major + '.0.0';
}

async function publishedSchemas(): Promise<Record<string, string[]>> {
  const schemas: Record<string, string[]> = {};
  for (const file of (await readdir(new URL('../schema/', import.meta.url))).sort()) {
    const [, name, version] = /^([a-z-]+)-(v\d[a-z0-9]*)\.json$/.exec(file) ?? [];
    if (name && version) (schemas[name] ??= []).push(version);
  }
  return schemas;
}

async function signRelease(directory: string, version: string, expected: readonly string[], secret: string | undefined): Promise<ReleaseManifest> {
  const key = openSecret(secret);
  const publicKey = publicKeyOf(createPublicKey(key));
  if (!expected.includes(publicKey)) throw new Error('SBX_RELEASE_KEY is not the expected key.');
  const tarball = `ryanhelms-sbx-${version}.tgz`;
  const names = await readdir(directory);
  if (names.some((name) => name.endsWith('.sig') || name === manifestName)) throw new Error('The release is already signed.');
  if (!names.includes(tarball)) throw new Error(`The release has no ${tarball}.`);
  const files: ReleaseFile[] = [];
  const describe = (name: string, bytes: Buffer) => files.push({ name, size: bytes.length, sha256: sha256(bytes) });
  for (const name of names) {
    const path = join(directory, name);
    if (!(await lstat(path)).isFile()) throw new Error(`${name} is not a regular file.`);
    describe(name, await readFile(path));
  }
  const signed = (bytes: Buffer) => Buffer.from(sign(null, bytes, key).toString('base64') + '\n');
  // The installer checks this one, over the package alone.
  const packageSignature = signed(await readFile(join(directory, tarball)));
  describe(tarball + '.sig', packageSignature);
  files.sort((a, b) => (a.name < b.name ? -1 : 1));
  const manifest: ReleaseManifest = {
    version: 1, purpose: 'sbx-release', keyId: keyIdOf(publicKey), release: version, node: oldestNode(packageManifest.engines.node), schemas: await publishedSchemas(), files,
  };
  const bytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
  await writeFile(join(directory, tarball + '.sig'), packageSignature, { flag: 'wx' });
  await writeFile(join(directory, manifestName), bytes, { flag: 'wx' });
  await writeFile(join(directory, signatureName), signed(bytes), { flag: 'wx' });
  return verifyRelease(directory, version, [publicKey]);
}

export async function signCommand({ args, secret, out, error }: SignCommand): Promise<ReleaseExit> {
  const [directory, version, key, ...extra] = args;
  if (!directory || !version || !versionPattern.test(version) || extra.length) {
    error('Usage: SBX_RELEASE_KEY=… node scripts/sign-release.mts <release-directory> <version> [public-key]');
    return 2;
  }
  try {
    const { files } = await signRelease(directory, version, key === undefined ? releaseKeys : [key], secret);
    out(`Signed sbx ${version}: ${files.length} files.`);
    return 0;
  } catch (problem) {
    error(problem instanceof Error ? problem.message : 'The release could not be signed.');
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await signCommand({ args: process.argv.slice(2), secret: process.env['SBX_RELEASE_KEY'], out: console.log, error: console.error });
}
