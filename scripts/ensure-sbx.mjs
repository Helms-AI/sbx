#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify as cryptoVerify } from 'node:crypto';
import {
  accessSync,
  appendFileSync,
  chmodSync,
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * @typedef {'darwin' | 'linux'} SupportedOs
 * @typedef {'arm64' | 'amd64'} SupportedArch
 * @typedef {'antigravity' | 'claude' | 'codex' | 'cursor' | 'cli'} HarnessKind
 * @typedef {'already-installed' | 'installed' | 'updated'} ProvisionStatus
 * @typedef {'standalone-binary' | 'binary-archive' | 'package-bundle'} AssetFormat
 */

/**
 * @typedef {Object} PlatformTarget
 * @property {SupportedOs} os
 * @property {SupportedArch} arch
 * @property {readonly string[]} archAliases
 */

/**
 * @typedef {Object} DiscoveredBinary
 * @property {string} binaryPath
 * @property {string | null} version
 * @property {'path' | 'local-bin' | 'override'} source
 */

/**
 * @typedef {Object} ReleaseAssetCandidate
 * @property {string} assetName
 * @property {AssetFormat} format
 * @property {readonly string[]} checksumNames
 */

/**
 * @typedef {Object} VerifiedReleasePayload
 * @property {ReleaseAssetCandidate} candidate
 * @property {Buffer} bytes
 * @property {string} sha256
 * @property {boolean} signatureVerified
 * @property {string} downloadUrl
 */

/**
 * @typedef {Object} PathSurfaceResult
 * @property {string} binDir
 * @property {boolean} alreadyOnPath
 * @property {boolean} claudeEnvUpdated
 * @property {readonly string[]} updatedRcFiles
 * @property {string} exportCommand
 * @property {readonly string[]} notes
 */

/**
 * @typedef {Object} ProvisionSuccessOutcome
 * @property {true} ok
 * @property {ProvisionStatus} status
 * @property {string} binaryPath
 * @property {string} version
 * @property {string} expectedVersion
 * @property {AssetFormat | null} installedFormat
 * @property {string | null} sha256
 * @property {boolean} signatureVerified
 * @property {PathSurfaceResult} pathSurface
 * @property {readonly string[]} notices
 */

/**
 * @typedef {Object} ProvisionFailureOutcome
 * @property {false} ok
 * @property {string} code
 * @property {string} message
 * @property {string} expectedVersion
 */

/**
 * @typedef {ProvisionSuccessOutcome | ProvisionFailureOutcome} ProvisionOutcome
 */

/**
 * @typedef {Object} FetchResponseLike
 * @property {boolean} ok
 * @property {number} status
 * @property {() => Promise<ArrayBuffer>} arrayBuffer
 * @property {() => Promise<string>} text
 */

/**
 * @callback FetchFn
 * @param {string} url
 * @param {{ headers?: Record<string, string>, signal?: AbortSignal }} [init]
 * @returns {Promise<FetchResponseLike>}
 */

/**
 * @typedef {Object} EnsureSbxOptions
 * @property {NodeJS.ProcessEnv} [env]
 * @property {string} [homeDir]
 * @property {string} [installDir]
 * @property {string} [dataDir]
 * @property {string} [expectedVersion]
 * @property {string} [releaseBaseUrl]
 * @property {string} [publicKeyPem]
 * @property {string} [platform]
 * @property {string} [arch]
 * @property {boolean} [modifyShellRc]
 * @property {boolean} [force]
 * @property {boolean} [allowNewer]
 * @property {FetchFn} [fetchImpl]
 */

/**
 * @template TInput, TOutput
 * @typedef {Object} PipelineStep
 * @property {string} name
 * @property {(input: TInput) => Promise<TOutput>} execute
 */

/**
 * @typedef {Object} AssetInstallerContext
 * @property {VerifiedReleasePayload} payload
 * @property {string} expectedVersion
 * @property {string} binDir
 * @property {string} targetBinPath
 * @property {string} dataDir
 * @property {string} nodeExecutable
 * @property {NodeJS.ProcessEnv} env
 */

/**
 * @typedef {Object} AssetInstallerStrategy
 * @property {AssetFormat} format
 * @property {(format: AssetFormat) => boolean} supports
 * @property {(context: AssetInstallerContext) => string} install
 */

const MANAGED_SHIM_MARKER = '# sbx-managed-shim';
const MANAGED_VERSION_PREFIX = '# sbx-managed-version: ';
const SHELL_RC_MARKER = '# sbx-bootstrap';
const DEFAULT_REPOSITORY = 'Helms-AI/sbx';
const SEMVER_PATTERN = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\b/;

export class ProvisionError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'ProvisionError';
    /** @type {string} */
    this.code = code;
  }
}

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const PLUGIN_ROOT = resolve(dirname(SCRIPT_PATH), '..');

/**
 * Resolve the expected sbx version from options, environment, or plugin manifests.
 * @param {EnsureSbxOptions} options
 * @returns {string}
 */
export function resolveExpectedVersion(options = {}) {
  const env = options.env ?? process.env;
  const candidates = [
    options.expectedVersion,
    env.SBX_EXPECTED_VERSION,
  ];
  for (const raw of candidates) {
    if (typeof raw === 'string' && raw.trim().length > 0) {
      return raw.trim().replace(/^v/, '');
    }
  }
  const manifestPaths = [
    join(PLUGIN_ROOT, 'package.json'),
    join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'),
    join(PLUGIN_ROOT, '.antigravity-plugin', 'plugin.json'),
  ];
  for (const manifestPath of manifestPaths) {
    if (!existsSync(manifestPath)) continue;
    try {
      /** @type {{ version?: unknown }} */
      const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
      if (typeof parsed.version === 'string' && parsed.version.trim().length > 0) {
        return parsed.version.trim().replace(/^v/, '');
      }
    } catch {
      // Continue to next manifest candidate.
    }
  }
  throw new ProvisionError('VERSION_UNKNOWN', 'Unable to determine expected sbx version from environment or plugin manifest.');
}

/**
 * Map Node platform/arch identifiers to canonical release OS/arch descriptors.
 * @param {string} [rawPlatform]
 * @param {string} [rawArch]
 * @returns {PlatformTarget}
 */
export function resolvePlatformTarget(rawPlatform = process.platform, rawArch = process.arch) {
  /** @type {SupportedOs} */
  let os;
  if (rawPlatform === 'darwin') os = 'darwin';
  else if (rawPlatform === 'linux') os = 'linux';
  else {
    throw new ProvisionError(
      'UNSUPPORTED_PLATFORM',
      `sbx supports macOS (darwin) and Linux; got platform "${rawPlatform}".`,
    );
  }

  /** @type {SupportedArch} */
  let arch;
  /** @type {readonly string[]} */
  let archAliases;
  if (rawArch === 'arm64' || rawArch === 'aarch64') {
    arch = 'arm64';
    archAliases = ['arm64', 'aarch64'];
  } else if (rawArch === 'x64' || rawArch === 'amd64' || rawArch === 'x86_64') {
    arch = 'amd64';
    archAliases = ['amd64', 'x64', 'x86_64'];
  } else {
    throw new ProvisionError(
      'UNSUPPORTED_ARCH',
      `sbx supports arm64 and amd64/x64; got architecture "${rawArch}".`,
    );
  }

  return { os, arch, archAliases };
}

/**
 * Check whether a filesystem path is an executable regular file (or symlink to one).
 * @param {string} candidatePath
 * @returns {boolean}
 */
function isExecutableFile(candidatePath) {
  try {
    const info = statSync(candidatePath);
    if (!info.isFile()) return false;
    accessSync(candidatePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Parse a semantic version token from CLI output.
 * @param {string} text
 * @returns {string | null}
 */
function extractVersionToken(text) {
  const match = SEMVER_PATTERN.exec(text);
  return match?.[1] ?? null;
}

/**
 * Compare two semver strings (major.minor.patch with optional prerelease).
 * @param {string} left
 * @param {string} right
 * @returns {number}
 */
export function compareSemver(left, right) {
  if (left === right) return 0;
  const parse = (value) => {
    const [corePart = '0.0.0', prePart] = value.split('-', 2);
    const [maj = '0', min = '0', pat = '0'] = corePart.split('.');
    return {
      nums: [Number(maj), Number(min), Number(pat)],
      pre: prePart ? prePart.split('+')[0] ?? '' : '',
    };
  };
  const a = parse(left);
  const b = parse(right);
  for (let idx = 0; idx < 3; idx += 1) {
    const diff = (a.nums[idx] ?? 0) - (b.nums[idx] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  if (!a.pre && b.pre) return 1;
  if (a.pre && !b.pre) return -1;
  return a.pre.localeCompare(b.pre);
}

/**
 * Probe the version of an installed sbx executable without mutating state.
 * Supports both `sbx --version` and pre-flag v0.1.0-alpha.0 package tarballs.
 * @param {string} binaryPath
 * @param {NodeJS.ProcessEnv} env
 * @returns {string | null}
 */
export function probeBinaryVersion(binaryPath, env) {
  if (!isExecutableFile(binaryPath)) return null;

  const versionRun = spawnSync(binaryPath, ['--version'], {
    env,
    encoding: 'utf8',
    timeout: 4000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  if (!versionRun.error && versionRun.status === 0) {
    const combined = `${versionRun.stdout ?? ''}\n${versionRun.stderr ?? ''}`.trim();
    try {
      /** @type {{ packageVersion?: unknown }} */
      const asJson = JSON.parse(combined);
      if (typeof asJson.packageVersion === 'string') return asJson.packageVersion;
    } catch {
      // Plain text version output.
    }
    const token = extractVersionToken(combined);
    if (token) return token;
  }

  // Fallback for v0.1.0-alpha.0 builds created before `--version` existed:
  // inspect managed shim header or adjacent package.json, then verify `--help` exits 0.
  let fallbackVersion = null;
  try {
    const header = readFileSync(binaryPath, { encoding: 'utf8', flag: 'r' }).slice(0, 512);
    for (const line of header.split('\n')) {
      if (line.startsWith(MANAGED_VERSION_PREFIX)) {
        fallbackVersion = line.slice(MANAGED_VERSION_PREFIX.length).trim();
        break;
      }
    }
  } catch {
    // Binary file or unreadable as UTF-8; continue to realpath package check.
  }

  if (!fallbackVersion) {
    try {
      const canonical = realpathSync(binaryPath);
      const pkgPath = resolve(dirname(canonical), '..', 'package.json');
      if (existsSync(pkgPath)) {
        /** @type {{ name?: unknown, version?: unknown }} */
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
        if (pkg.name === '@ryanhelms/sbx' && typeof pkg.version === 'string') {
          fallbackVersion = pkg.version;
        }
      }
    } catch {
      // Not a symlinked npm package executable.
    }
  }

  if (!fallbackVersion) return null;

  const helpRun = spawnSync(binaryPath, ['--help'], {
    env,
    encoding: 'utf8',
    timeout: 4000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (helpRun.error || helpRun.status !== 0) return null;
  return fallbackVersion;
}

/**
 * Chain-of-Responsibility discovery across SBX_BIN, PATH entries, and ~/.local/bin/sbx.
 * @param {{ env: NodeJS.ProcessEnv, targetBinPath: string }} params
 * @returns {readonly DiscoveredBinary[]}
 */
export function discoverInstalledBinaries({ env, targetBinPath }) {
  /** @type {DiscoveredBinary[]} */
  const discovered = [];
  const seen = new Set();

  /**
   * @param {string} candidate
   * @param {'path' | 'local-bin' | 'override'} source
   */
  const inspectCandidate = (candidate, source) => {
    const resolved = resolve(candidate);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    if (!isExecutableFile(resolved)) return;
    const version = probeBinaryVersion(resolved, env);
    discovered.push({ binaryPath: resolved, version, source });
  };

  if (typeof env.SBX_BIN === 'string' && env.SBX_BIN.trim().length > 0) {
    inspectCandidate(env.SBX_BIN.trim(), 'override');
  }

  const rawPath = typeof env.PATH === 'string' ? env.PATH : '';
  for (const segment of rawPath.split(delimiter)) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    inspectCandidate(join(trimmed, 'sbx'), 'path');
  }

  inspectCandidate(targetBinPath, 'local-bin');
  return discovered;
}

/**
 * Build ordered OS/arch release binary candidates followed by the verified bundled package tarball.
 * @param {string} version
 * @param {PlatformTarget} target
 * @returns {readonly ReleaseAssetCandidate[]}
 */
export function buildReleaseCandidates(version, target) {
  /** @type {ReleaseAssetCandidate[]} */
  const candidates = [];
  const sharedChecksums = ['checksums.txt', 'SHA256SUMS'];

  for (const archName of target.archAliases) {
    const tarVersionHyphen = `sbx-${version}-${target.os}-${archName}.tar.gz`;
    candidates.push({
      assetName: tarVersionHyphen,
      format: 'binary-archive',
      checksumNames: [`${tarVersionHyphen}.sha256`, ...sharedChecksums],
    });

    const tarVersionUnderscore = `sbx_${version}_${target.os}_${archName}.tar.gz`;
    candidates.push({
      assetName: tarVersionUnderscore,
      format: 'binary-archive',
      checksumNames: [`${tarVersionUnderscore}.sha256`, ...sharedChecksums],
    });

    const rawBinary = `sbx-${version}-${target.os}-${archName}`;
    candidates.push({
      assetName: rawBinary,
      format: 'standalone-binary',
      checksumNames: [`${rawBinary}.sha256`, ...sharedChecksums],
    });

    const unversionedBinary = `sbx-${target.os}-${archName}`;
    candidates.push({
      assetName: unversionedBinary,
      format: 'standalone-binary',
      checksumNames: [`${unversionedBinary}.sha256`, ...sharedChecksums],
    });
  }

  const packageTarball = `ryanhelms-sbx-${version}.tgz`;
  candidates.push({
    assetName: packageTarball,
    format: 'package-bundle',
    checksumNames: [`${packageTarball}.sha256`, ...sharedChecksums],
  });

  return candidates;
}

/**
 * Parse an expected SHA-256 hex digest for `assetName` from a `.sha256` or `checksums.txt` document.
 * @param {string} checksumText
 * @param {string} assetName
 * @returns {string | null}
 */
export function parseChecksumForAsset(checksumText, assetName) {
  const lines = checksumText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));

  for (const line of lines) {
    const namedMatch = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line);
    if (namedMatch) {
      const digest = namedMatch[1]?.toLowerCase() ?? '';
      const entryName = basename((namedMatch[2] ?? '').trim());
      if (entryName === assetName) return digest;
      continue;
    }
    if (lines.length === 1 && /^[a-fA-F0-9]{64}$/.test(line)) {
      return line.toLowerCase();
    }
  }
  return null;
}

/**
 * Verify SHA-256 digest of `bytes` in constant time.
 * @param {Buffer} bytes
 * @param {string} expectedHex
 * @param {string} assetName
 * @returns {string}
 */
export function verifySha256Digest(bytes, expectedHex, assetName) {
  const normalizedExpected = expectedHex.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normalizedExpected)) {
    throw new ProvisionError('CHECKSUM_INVALID', `Malformed SHA-256 digest for ${assetName}.`);
  }
  const actualHex = createHash('sha256').update(bytes).digest('hex');
  const expectedBuf = Buffer.from(normalizedExpected, 'hex');
  const actualBuf = Buffer.from(actualHex, 'hex');
  if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
    throw new ProvisionError(
      'CHECKSUM_MISMATCH',
      `SHA-256 checksum mismatch for ${assetName}: expected ${normalizedExpected}, got ${actualHex}.`,
    );
  }
  return actualHex;
}

/**
 * Decode a signature payload stored as base64 or hex text.
 * @param {string} rawSignature
 * @returns {Buffer}
 */
function decodeSignatureText(rawSignature) {
  const trimmed = rawSignature.trim();
  if (!trimmed) {
    throw new ProvisionError('SIGNATURE_INVALID', 'Empty signature document.');
  }
  if (/^[a-fA-F0-9]{128}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  return Buffer.from(trimmed, 'base64');
}

/**
 * Verify an Ed25519 signature over `signedBytes` against a PEM or base64 SPKI public key.
 * @param {Buffer} signedBytes
 * @param {string} rawSignature
 * @param {string} publicKeyInput
 * @param {string} label
 * @returns {void}
 */
export function verifyEd25519Signature(signedBytes, rawSignature, publicKeyInput, label) {
  const normalizedKey = publicKeyInput.includes('BEGIN PUBLIC KEY')
    ? publicKeyInput
    : `-----BEGIN PUBLIC KEY-----\n${publicKeyInput.trim()}\n-----END PUBLIC KEY-----`;

  let keyObject;
  try {
    keyObject = createPublicKey(normalizedKey);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ProvisionError('SIGNATURE_KEY_INVALID', `Invalid release public key: ${detail}`);
  }

  const signatureBuffer = decodeSignatureText(rawSignature);
  const valid = cryptoVerify(null, signedBytes, keyObject, signatureBuffer);
  if (!valid) {
    throw new ProvisionError('SIGNATURE_INVALID', `Cryptographic signature verification failed for ${label}.`);
  }
}

/**
 * Download and verify the first available release asset matching the platform target.
 * @param {{
 *   baseUrl: string,
 *   candidates: readonly ReleaseAssetCandidate[],
 *   fetchImpl: FetchFn,
 *   publicKeyPem: string | null,
 * }} params
 * @returns {Promise<VerifiedReleasePayload>}
 */
async function downloadAndVerifyRelease({ baseUrl, candidates, fetchImpl, publicKeyPem }) {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const headers = { 'user-agent': 'sbx-plugin-bootstrap/1.0' };
  /** @type {Map<string, string | null>} */
  const checksumCache = new Map();

  /**
   * @param {string} fileName
   * @returns {Promise<string | null>}
   */
  const fetchOptionalText = async (fileName) => {
    if (checksumCache.has(fileName)) return checksumCache.get(fileName) ?? null;
    const response = await fetchImpl(`${cleanBase}/${fileName}`, {
      headers,
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      checksumCache.set(fileName, null);
      return null;
    }
    const body = await response.text();
    checksumCache.set(fileName, body);
    return body;
  };

  for (const candidate of candidates) {
    const downloadUrl = `${cleanBase}/${candidate.assetName}`;
    const assetResponse = await fetchImpl(downloadUrl, {
      headers,
      signal: AbortSignal.timeout(60_000),
    });
    if (!assetResponse.ok) {
      if (assetResponse.status === 404) continue;
      throw new ProvisionError(
        'DOWNLOAD_FAILED',
        `Failed to download ${downloadUrl} (HTTP ${assetResponse.status}).`,
      );
    }

    const bytes = Buffer.from(await assetResponse.arrayBuffer());
    let expectedSha256 = null;
    let matchedChecksumName = null;
    let matchedChecksumBody = null;

    for (const checksumName of candidate.checksumNames) {
      const checksumText = await fetchOptionalText(checksumName);
      if (!checksumText) continue;
      const parsed = parseChecksumForAsset(checksumText, candidate.assetName);
      if (parsed) {
        expectedSha256 = parsed;
        matchedChecksumName = checksumName;
        matchedChecksumBody = checksumText;
        break;
      }
    }

    if (!expectedSha256 || !matchedChecksumName || matchedChecksumBody === null) {
      throw new ProvisionError(
        'CHECKSUM_MISSING',
        `Release asset ${candidate.assetName} has no matching SHA-256 checksum entry at ${cleanBase}.`,
      );
    }

    const sha256 = verifySha256Digest(bytes, expectedSha256, candidate.assetName);

    let signatureVerified = false;
    if (publicKeyPem) {
      const checksumSig = await fetchOptionalText(`${matchedChecksumName}.sig`);
      const assetSig = checksumSig ? null : await fetchOptionalText(`${candidate.assetName}.sig`);
      if (checksumSig) {
        verifyEd25519Signature(Buffer.from(matchedChecksumBody, 'utf8'), checksumSig, publicKeyPem, matchedChecksumName);
        signatureVerified = true;
      } else if (assetSig) {
        verifyEd25519Signature(bytes, assetSig, publicKeyPem, candidate.assetName);
        signatureVerified = true;
      } else {
        throw new ProvisionError(
          'SIGNATURE_MISSING',
          `Release signature required for ${candidate.assetName}, but neither ${matchedChecksumName}.sig nor ${candidate.assetName}.sig was found.`,
        );
      }
    }

    return {
      candidate,
      bytes,
      sha256,
      signatureVerified,
      downloadUrl,
    };
  }

  throw new ProvisionError(
    'ASSET_NOT_FOUND',
    `No matching sbx release asset found under ${cleanBase} (checked: ${candidates.map((c) => c.assetName).join(', ')}).`,
  );
}

/**
 * Verify a newly staged binary executes cleanly before moving it into `~/.local/bin/sbx`.
 * @param {string} stagedBinaryPath
 * @param {NodeJS.ProcessEnv} env
 * @returns {void}
 */
function verifyStagedExecutable(stagedBinaryPath, env) {
  const check = spawnSync(stagedBinaryPath, ['--help'], {
    env,
    encoding: 'utf8',
    timeout: 8000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (check.error || check.status !== 0) {
    const detail = check.error?.message ?? (check.stderr || check.stdout || `exit ${check.status}`).trim();
    throw new ProvisionError('BINARY_SMOKE_FAILED', `Downloaded sbx binary failed verification smoke check: ${detail}`);
  }
}

/**
 * Recursively find an executable named `sbx` inside an extracted archive directory.
 * @param {string} directory
 * @returns {string | null}
 */
function findExtractedBinary(directory) {
  const direct = join(directory, 'sbx');
  if (existsSync(direct) && lstatSync(direct).isFile()) return direct;
  const binChild = join(directory, 'bin', 'sbx');
  if (existsSync(binChild) && lstatSync(binChild).isFile()) return binChild;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const nested = join(directory, entry.name, 'sbx');
    if (existsSync(nested) && lstatSync(nested).isFile()) return nested;
  }
  return null;
}

/** @type {AssetInstallerStrategy} */
const standaloneBinaryInstaller = {
  format: 'standalone-binary',
  supports: (format) => format === 'standalone-binary',
  install({ payload, binDir, targetBinPath, env }) {
    mkdirSync(binDir, { recursive: true });
    const stagedPath = join(binDir, `.sbx.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
    try {
      writeFileSync(stagedPath, payload.bytes, { mode: 0o755 });
      chmodSync(stagedPath, 0o755);
      verifyStagedExecutable(stagedPath, env);
      renameSync(stagedPath, targetBinPath);
      chmodSync(targetBinPath, 0o755);
      return targetBinPath;
    } catch (error) {
      rmSync(stagedPath, { force: true });
      throw error;
    }
  },
};

/** @type {AssetInstallerStrategy} */
const binaryArchiveInstaller = {
  format: 'binary-archive',
  supports: (format) => format === 'binary-archive',
  install({ payload, binDir, targetBinPath, env }) {
    mkdirSync(binDir, { recursive: true });
    const scratch = mkdtempSync(join(tmpdir(), 'sbx-extract-'));
    const stagedPath = join(binDir, `.sbx.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
    try {
      const archivePath = join(scratch, payload.candidate.assetName);
      const unpackDir = join(scratch, 'unpacked');
      mkdirSync(unpackDir, { recursive: true });
      writeFileSync(archivePath, payload.bytes);
      const untar = spawnSync('tar', ['-xzf', archivePath, '-C', unpackDir], {
        encoding: 'utf8',
        timeout: 20_000,
      });
      if (untar.error || untar.status !== 0) {
        throw new ProvisionError('ARCHIVE_EXTRACT_FAILED', `Failed to extract ${payload.candidate.assetName}: ${untar.stderr || untar.error?.message}`);
      }
      const extractedBin = findExtractedBinary(unpackDir);
      if (!extractedBin) {
        throw new ProvisionError('ARCHIVE_INVALID', `Archive ${payload.candidate.assetName} did not contain an sbx binary.`);
      }
      copyFileSync(extractedBin, stagedPath);
      chmodSync(stagedPath, 0o755);
      verifyStagedExecutable(stagedPath, env);
      renameSync(stagedPath, targetBinPath);
      chmodSync(targetBinPath, 0o755);
      return targetBinPath;
    } catch (error) {
      rmSync(stagedPath, { force: true });
      throw error;
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  },
};

/** @type {AssetInstallerStrategy} */
const packageBundleInstaller = {
  format: 'package-bundle',
  supports: (format) => format === 'package-bundle',
  install({ payload, expectedVersion, binDir, targetBinPath, dataDir, nodeExecutable, env }) {
    mkdirSync(binDir, { recursive: true });
    const releasesDir = join(dataDir, 'releases');
    mkdirSync(releasesDir, { recursive: true });
    const versionDir = join(releasesDir, expectedVersion);
    const stagingVersionDir = join(releasesDir, `.tmp-${expectedVersion}-${process.pid}-${randomBytes(6).toString('hex')}`);
    const stagedShimPath = join(binDir, `.sbx.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);

    try {
      mkdirSync(stagingVersionDir, { recursive: true });
      const tarballPath = join(stagingVersionDir, payload.candidate.assetName);
      writeFileSync(tarballPath, payload.bytes);
      const untar = spawnSync('tar', ['-xzf', tarballPath, '-C', stagingVersionDir], {
        encoding: 'utf8',
        timeout: 30_000,
      });
      if (untar.error || untar.status !== 0) {
        throw new ProvisionError('ARCHIVE_EXTRACT_FAILED', `Failed to extract ${payload.candidate.assetName}: ${untar.stderr || untar.error?.message}`);
      }
      unlinkSync(tarballPath);

      const stagedEntry = join(stagingVersionDir, 'package', 'bin', 'sbx.js');
      if (!existsSync(stagedEntry)) {
        throw new ProvisionError('ARCHIVE_INVALID', `Package bundle ${payload.candidate.assetName} is missing package/bin/sbx.js.`);
      }
      chmodSync(stagedEntry, 0o755);

      if (existsSync(versionDir)) {
        rmSync(versionDir, { recursive: true, force: true });
      }
      renameSync(stagingVersionDir, versionDir);

      const finalEntry = join(realpathSync(versionDir), 'package', 'bin', 'sbx.js');
      const quotedNode = nodeExecutable.replace(/(["\\$`])/g, '\\$1');
      const quotedEntry = finalEntry.replace(/(["\\$`])/g, '\\$1');
      const shimContent = [
        '#!/bin/sh',
        MANAGED_SHIM_MARKER,
        `${MANAGED_VERSION_PREFIX}${expectedVersion}`,
        `exec "${quotedNode}" "${quotedEntry}" "$@"`,
        '',
      ].join('\n');

      writeFileSync(stagedShimPath, shimContent, { mode: 0o755 });
      chmodSync(stagedShimPath, 0o755);
      verifyStagedExecutable(stagedShimPath, env);
      renameSync(stagedShimPath, targetBinPath);
      chmodSync(targetBinPath, 0o755);
      return targetBinPath;
    } catch (error) {
      rmSync(stagingVersionDir, { recursive: true, force: true });
      rmSync(stagedShimPath, { force: true });
      throw error;
    }
  },
};

/** @type {readonly AssetInstallerStrategy[]} */
const INSTALLER_STRATEGIES = [
  standaloneBinaryInstaller,
  binaryArchiveInstaller,
  packageBundleInstaller,
];

/**
 * Normalize a directory path for PATH membership checks.
 * @param {string} dirPath
 * @param {string} homeDir
 * @returns {string}
 */
function normalizePathEntry(dirPath, homeDir) {
  const expanded = dirPath.startsWith('~/')
    ? join(homeDir, dirPath.slice(2))
    : dirPath === '~'
      ? homeDir
      : dirPath;
  const resolvedPath = resolve(expanded);
  try {
    return realpathSync(resolvedPath);
  } catch {
    return resolvedPath;
  }
}

/**
 * Ensure `~/.local/bin` (or custom `binDir`) is surfaced on PATH across harness sessions and interactive shells.
 * @param {{
 *   binDir: string,
 *   homeDir: string,
 *   env: NodeJS.ProcessEnv,
 *   modifyShellRc: boolean,
 * }} params
 * @returns {PathSurfaceResult}
 */
export function ensureLocalBinOnPath({ binDir, homeDir, env, modifyShellRc }) {
  const normalizedTarget = normalizePathEntry(binDir, homeDir);
  const defaultLocalBin = normalizePathEntry(join(homeDir, '.local', 'bin'), homeDir);
  const displayExpr = normalizedTarget === defaultLocalBin
    ? '$HOME/.local/bin'
    : binDir.replace(/(["\\$`])/g, '\\$1');
  const exportCommand = `export PATH="${displayExpr}:$PATH"`;

  const pathEntries = (typeof env.PATH === 'string' ? env.PATH : '')
    .split(delimiter)
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => normalizePathEntry(item, homeDir));

  const alreadyOnPath = pathEntries.includes(normalizedTarget);
  let claudeEnvUpdated = false;
  /** @type {string[]} */
  const updatedRcFiles = [];
  /** @type {string[]} */
  const notes = [];

  if (alreadyOnPath) {
    return {
      binDir,
      alreadyOnPath: true,
      claudeEnvUpdated,
      updatedRcFiles,
      exportCommand,
      notes,
    };
  }

  // Persist into Claude Code's session environment file when available so subsequent Bash calls see sbx immediately.
  if (typeof env.CLAUDE_ENV_FILE === 'string' && env.CLAUDE_ENV_FILE.trim().length > 0 && isAbsolute(env.CLAUDE_ENV_FILE.trim())) {
    const claudeEnvPath = env.CLAUDE_ENV_FILE.trim();
    try {
      const existing = existsSync(claudeEnvPath) ? readFileSync(claudeEnvPath, 'utf8') : '';
      if (!existing.includes(binDir) && !existing.includes('.local/bin')) {
        mkdirSync(dirname(claudeEnvPath), { recursive: true });
        appendFileSync(claudeEnvPath, `${exportCommand} ${SHELL_RC_MARKER}\n`, 'utf8');
        claudeEnvUpdated = true;
      }
    } catch {
      // Non-fatal if harness env file is read-only.
    }
  }

  if (modifyShellRc && existsSync(homeDir)) {
    const posixLine = `${exportCommand} ${SHELL_RC_MARKER}`;
    const candidateNames = ['.zshrc', '.bashrc', '.profile'];
    const existingCandidates = candidateNames
      .map((name) => join(homeDir, name))
      .filter((rcPath) => existsSync(rcPath));

    if (existingCandidates.length === 0) {
      const shellName = basename(typeof env.SHELL === 'string' ? env.SHELL : '');
      const fallbackRc = shellName === 'zsh'
        ? join(homeDir, '.zshrc')
        : shellName === 'bash'
          ? join(homeDir, '.bashrc')
          : join(homeDir, '.profile');
      existingCandidates.push(fallbackRc);
    }

    const pattern = normalizedTarget === defaultLocalBin
      ? /\.local\/bin/
      : new RegExp(binDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

    for (const rcPath of existingCandidates) {
      try {
        const content = existsSync(rcPath) ? readFileSync(rcPath, 'utf8') : '';
        if (!pattern.test(content) && !content.includes(SHELL_RC_MARKER)) {
          const prefix = content.length > 0 && !content.endsWith('\n') ? '\n' : '';
          writeFileSync(rcPath, `${content}${prefix}${posixLine}\n`, 'utf8');
          updatedRcFiles.push(rcPath);
        }
      } catch {
        // Non-fatal on read-only home configurations.
      }
    }

    const fishConfig = join(homeDir, '.config', 'fish', 'config.fish');
    if (existsSync(fishConfig)) {
      try {
        const content = readFileSync(fishConfig, 'utf8');
        if (!pattern.test(content) && !content.includes(SHELL_RC_MARKER)) {
          const prefix = content.length > 0 && !content.endsWith('\n') ? '\n' : '';
          writeFileSync(fishConfig, `${content}${prefix}fish_add_path -g "${displayExpr}" ${SHELL_RC_MARKER}\n`, 'utf8');
          updatedRcFiles.push(fishConfig);
        }
      } catch {
        // Ignore read-only fish config.
      }
    }
  }

  if (updatedRcFiles.length > 0) {
    notes.push(`Added ${binDir} to ${updatedRcFiles.map((file) => `~/${basename(file)}`).join(', ')}.`);
  }
  notes.push(`${binDir} is not yet in this shell's PATH; run \`${exportCommand}\` (or open a new terminal).`);

  return {
    binDir,
    alreadyOnPath: false,
    claudeEnvUpdated,
    updatedRcFiles,
    exportCommand,
    notes,
  };
}

/**
 * Execute `work` under an advisory lockfile so concurrent SessionStart hooks do not race.
 * @template TResult
 * @param {string} lockPath
 * @param {() => Promise<TResult>} work
 * @returns {Promise<TResult>}
 */
async function withProvisionLock(lockPath, work) {
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + 25_000;
  let acquiredFd = null;

  while (acquiredFd === null) {
    try {
      acquiredFd = openSync(lockPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
      writeFileSync(acquiredFd, `${process.pid}\n${Date.now()}\n`);
    } catch (error) {
      /** @type {NodeJS.ErrnoException} */
      const err = error;
      if (err.code !== 'EEXIST') throw error;
      try {
        const ageMs = Date.now() - statSync(lockPath).mtimeMs;
        if (ageMs > 60_000) {
          rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new ProvisionError('LOCK_TIMEOUT', `Timed out waiting for sbx provision lock at ${lockPath}.`);
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 75));
    }
  }

  try {
    return await work();
  } finally {
    try {
      closeSync(acquiredFd);
    } catch {
      // Ignore already-closed descriptor.
    }
    rmSync(lockPath, { force: true });
  }
}

/**
 * Facade executing the full idempotent sbx provisioning lifecycle.
 * @param {EnsureSbxOptions} [options]
 * @returns {Promise<ProvisionOutcome>}
 */
export async function ensureSbx(options = {}) {
  const env = options.env ?? process.env;
  let expectedVersion = 'unknown';

  try {
    expectedVersion = resolveExpectedVersion(options);
    const resolvedHome = resolve(options.homeDir ?? env.HOME ?? homedir());
    const binDir = resolve(options.installDir ?? env.SBX_INSTALL_DIR ?? join(resolvedHome, '.local', 'bin'));
    const xdgData = typeof env.XDG_DATA_HOME === 'string' && env.XDG_DATA_HOME.trim().length > 0
      ? env.XDG_DATA_HOME.trim()
      : join(resolvedHome, '.local', 'share');
    const dataDir = resolve(options.dataDir ?? env.SBX_DATA_DIR ?? join(xdgData, 'sbx'));
    const targetBinPath = join(binDir, 'sbx');
    const allowNewer = options.allowNewer ?? env.SBX_ALLOW_NEWER === '1';
    const force = options.force === true;
    const modifyShellRc = options.modifyShellRc ?? env.SBX_NO_SHELL_RC !== '1';
    /** @type {FetchFn} */
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;

    const matchesExpected = (/** @type {string | null} */ candidateVersion) => {
      if (!candidateVersion) return false;
      if (candidateVersion === expectedVersion) return true;
      return allowNewer && compareSemver(candidateVersion, expectedVersion) >= 0;
    };

    if (!force) {
      const preLockMatches = discoverInstalledBinaries({ env, targetBinPath });
      const preHit = preLockMatches.find((entry) => matchesExpected(entry.version));
      if (preHit && preHit.version) {
        const pathSurface = preHit.source === 'path' || preHit.source === 'override'
          ? {
            binDir: dirname(preHit.binaryPath),
            alreadyOnPath: true,
            claudeEnvUpdated: false,
            updatedRcFiles: [],
            exportCommand: `export PATH="${dirname(preHit.binaryPath)}:$PATH"`,
            notes: [],
          }
          : ensureLocalBinOnPath({ binDir, homeDir: resolvedHome, env, modifyShellRc });
        return {
          ok: true,
          status: 'already-installed',
          binaryPath: preHit.binaryPath,
          version: preHit.version,
          expectedVersion,
          installedFormat: null,
          sha256: null,
          signatureVerified: false,
          pathSurface,
          notices: [...pathSurface.notes],
        };
      }
    }

    const platformTarget = resolvePlatformTarget(
      options.platform ?? env.SBX_OS ?? process.platform,
      options.arch ?? env.SBX_ARCH ?? process.arch,
    );

    return await withProvisionLock(join(dataDir, '.provision.lock'), async () => {
      const existing = discoverInstalledBinaries({ env, targetBinPath });
      if (!force) {
        const hit = existing.find((entry) => matchesExpected(entry.version));
        if (hit && hit.version) {
          const pathSurface = hit.source === 'path' || hit.source === 'override'
            ? {
              binDir: dirname(hit.binaryPath),
              alreadyOnPath: true,
              claudeEnvUpdated: false,
              updatedRcFiles: [],
              exportCommand: `export PATH="${dirname(hit.binaryPath)}:$PATH"`,
              notes: [],
            }
            : ensureLocalBinOnPath({ binDir, homeDir: resolvedHome, env, modifyShellRc });
          return {
            ok: true,
            status: 'already-installed',
            binaryPath: hit.binaryPath,
            version: hit.version,
            expectedVersion,
            installedFormat: null,
            sha256: null,
            signatureVerified: false,
            pathSurface,
            notices: [...pathSurface.notes],
          };
        }
      }

      const hadPreviousBinary = existing.length > 0 || existsSync(targetBinPath);
      const releaseBaseUrl = options.releaseBaseUrl
        ?? env.SBX_RELEASE_BASE_URL
        ?? `https://github.com/${DEFAULT_REPOSITORY}/releases/download/v${expectedVersion}`;
      const publicKeyPem = options.publicKeyPem
        ?? (typeof env.SBX_RELEASE_PUBLIC_KEY === 'string' && env.SBX_RELEASE_PUBLIC_KEY.trim().length > 0
          ? env.SBX_RELEASE_PUBLIC_KEY.trim()
          : null);

      const candidates = buildReleaseCandidates(expectedVersion, platformTarget);
      const verifiedPayload = await downloadAndVerifyRelease({
        baseUrl: releaseBaseUrl,
        candidates,
        fetchImpl,
        publicKeyPem,
      });

      const strategy = INSTALLER_STRATEGIES.find((item) => item.supports(verifiedPayload.candidate.format));
      if (!strategy) {
        throw new ProvisionError('INSTALLER_UNAVAILABLE', `No installer strategy for ${verifiedPayload.candidate.format}.`);
      }

      const installedPath = strategy.install({
        payload: verifiedPayload,
        expectedVersion,
        binDir,
        targetBinPath,
        dataDir,
        nodeExecutable: process.execPath,
        env,
      });

      const verifiedVersion = probeBinaryVersion(installedPath, env) ?? expectedVersion;
      const pathSurface = ensureLocalBinOnPath({ binDir, homeDir: resolvedHome, env, modifyShellRc });
      /** @type {string[]} */
      const notices = [
        `Provisioned sbx v${verifiedVersion} at ${installedPath} (SHA-256 ${verifiedPayload.sha256.slice(0, 12)}...).`,
        ...pathSurface.notes,
      ];

      const shadowing = existing.find((item) => item.source === 'path' && resolve(item.binaryPath) !== resolve(installedPath));
      if (shadowing) {
        notices.push(
          `Outdated sbx (${shadowing.version ?? 'unknown'}) exists at ${shadowing.binaryPath}; ensure ${binDir} precedes ${dirname(shadowing.binaryPath)} on PATH.`,
        );
      }

      /** @type {ProvisionStatus} */
      const status = hadPreviousBinary ? 'updated' : 'installed';
      return {
        ok: true,
        status,
        binaryPath: installedPath,
        version: verifiedVersion,
        expectedVersion,
        installedFormat: verifiedPayload.candidate.format,
        sha256: verifiedPayload.sha256,
        signatureVerified: verifiedPayload.signatureVerified,
        pathSurface,
        notices,
      };
    });
  } catch (error) {
    if (error instanceof ProvisionError) {
      return {
        ok: false,
        code: error.code,
        message: error.message,
        expectedVersion,
      };
    }
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      code: 'PROVISION_FAILED',
      message: detail,
      expectedVersion,
    };
  }
}

/**
 * Detect active coding harness from explicit argument or environment variables.
 * @param {string | null} explicitHarness
 * @param {NodeJS.ProcessEnv} env
 * @returns {HarnessKind}
 */
export function detectHarnessKind(explicitHarness, env) {
  if (explicitHarness === 'antigravity' || explicitHarness === 'claude' || explicitHarness === 'codex' || explicitHarness === 'cursor' || explicitHarness === 'cli') {
    return explicitHarness;
  }
  if (env.ANTIGRAVITY_CSRF_TOKEN || env.ANTIGRAVITY_LS_ADDRESS || env.ANTIGRAVITY_PLUGIN_ROOT) {
    return 'antigravity';
  }
  if (env.CLAUDE_PLUGIN_ROOT || env.CLAUDE_ENV_FILE || env.CLAUDE_CODE_ENTRYPOINT) {
    return 'claude';
  }
  if (env.CODEX_PLUGIN_ROOT || env.CODEX_HOME) {
    return 'codex';
  }
  if (env.CURSOR_PLUGIN_ROOT || env.CURSOR_TRACE_ID) {
    return 'cursor';
  }
  return 'cli';
}

/**
 * Translate a `ProvisionOutcome` into the target harness's SessionStart hook JSON envelope.
 * @param {ProvisionOutcome} outcome
 * @param {HarnessKind} harness
 * @returns {string}
 */
export function formatHookEnvelope(outcome, harness) {
  const message = outcome.ok
    ? (outcome.notices.length > 0 ? `[sbx] ${outcome.notices.join(' ')}` : '')
    : `[sbx] Automatic sbx v${outcome.expectedVersion} provisioning failed (${outcome.code}): ${outcome.message} Run \`node scripts/ensure-sbx.mjs\` to retry.`;

  if (harness === 'antigravity') {
    if (!message) return '{}';
    return JSON.stringify({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: message,
          },
        },
      ],
    });
  }

  if (harness === 'claude' || harness === 'codex' || harness === 'cursor') {
    if (!message) return '{}';
    return JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: message,
      },
    });
  }

  return message || `[sbx] sbx is ready.`;
}

/**
 * @typedef {Object} ParsedCliFlags
 * @property {boolean} hook
 * @property {boolean} json
 * @property {boolean} quiet
 * @property {boolean} force
 * @property {boolean} noShellRc
 * @property {boolean} help
 * @property {string | null} harness
 * @property {string | undefined} expectedVersion
 * @property {string | undefined} releaseBaseUrl
 * @property {string | undefined} installDir
 * @property {string | undefined} dataDir
 */

/**
 * Parse command-line flags for `ensure-sbx.mjs`.
 * @param {readonly string[]} argv
 * @returns {ParsedCliFlags}
 */
function parseCliFlags(argv) {
  /** @type {ParsedCliFlags} */
  const parsed = {
    hook: false,
    json: false,
    quiet: false,
    force: false,
    noShellRc: false,
    help: false,
    harness: null,
    expectedVersion: undefined,
    releaseBaseUrl: undefined,
    installDir: undefined,
    dataDir: undefined,
  };

  for (let idx = 0; idx < argv.length; idx += 1) {
    const arg = argv[idx];
    if (arg === '--hook') parsed.hook = true;
    else if (arg === '--json') parsed.json = true;
    else if (arg === '--quiet') parsed.quiet = true;
    else if (arg === '--force') parsed.force = true;
    else if (arg === '--no-shell-rc') parsed.noShellRc = true;
    else if (arg === '--help' || arg === '-h') parsed.help = true;
    else if (arg === '--harness') parsed.harness = argv[++idx] ?? null;
    else if (arg === '--expected-version') parsed.expectedVersion = argv[++idx];
    else if (arg === '--release-base-url') parsed.releaseBaseUrl = argv[++idx];
    else if (arg === '--install-dir') parsed.installDir = argv[++idx];
    else if (arg === '--data-dir') parsed.dataDir = argv[++idx];
    else {
      throw new ProvisionError('INVALID_ARGUMENT', `Unknown option: ${arg}`);
    }
  }
  return parsed;
}

/**
 * Run the CLI entrypoint and return an exit code.
 * @param {readonly string[]} argv
 * @param {{ env?: NodeJS.ProcessEnv, stdout?: (text: string) => void, stderr?: (text: string) => void }} [io]
 * @returns {Promise<number>}
 */
export async function runEnsureCli(argv, io = {}) {
  const env = io.env ?? process.env;
  const writeOut = io.stdout ?? ((text) => process.stdout.write(text));
  const writeErr = io.stderr ?? ((text) => process.stderr.write(text));

  let flags;
  try {
    flags = parseCliFlags(argv);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    writeErr(`[sbx] ${detail}\n`);
    return 2;
  }

  if (flags.help) {
    writeOut(
      'Usage: node scripts/ensure-sbx.mjs [--hook] [--harness <antigravity|claude|codex|cursor|cli>] [--json] [--quiet] [--force] [--no-shell-rc] [--expected-version <semver>] [--release-base-url <url>] [--install-dir <dir>] [--data-dir <dir>]\n',
    );
    return 0;
  }

  const outcome = await ensureSbx({
    env,
    expectedVersion: flags.expectedVersion,
    releaseBaseUrl: flags.releaseBaseUrl,
    installDir: flags.installDir,
    dataDir: flags.dataDir,
    modifyShellRc: flags.noShellRc ? false : undefined,
    force: flags.force,
  });

  if (flags.hook) {
    const harness = detectHarnessKind(flags.harness, env);
    writeOut(`${formatHookEnvelope(outcome, harness)}\n`);
    return 0;
  }

  if (flags.json) {
    writeOut(`${JSON.stringify(outcome, null, 2)}\n`);
    return outcome.ok ? 0 : 1;
  }

  if (!outcome.ok) {
    writeErr(`[sbx] Failed to provision sbx v${outcome.expectedVersion} (${outcome.code}): ${outcome.message}\n`);
    return 1;
  }

  if (!flags.quiet) {
    const summary = outcome.status === 'already-installed'
      ? `[sbx] sbx v${outcome.version} is already installed at ${outcome.binaryPath}.`
      : `[sbx] ${outcome.status === 'updated' ? 'Updated' : 'Installed'} sbx v${outcome.version} at ${outcome.binaryPath}.`;
    writeOut(`${summary}\n`);
    for (const note of outcome.pathSurface.notes) {
      writeOut(`[sbx] ${note}\n`);
    }
  } else if (outcome.notices.length > 0) {
    writeOut(`[sbx] ${outcome.notices.join(' ')}\n`);
  }

  return 0;
}

const invokedDirectly = (() => {
  const entryArg = process.argv[1];
  if (!entryArg) return false;
  try {
    return realpathSync(resolve(entryArg)) === realpathSync(SCRIPT_PATH);
  } catch {
    return resolve(entryArg) === resolve(SCRIPT_PATH);
  }
})();

if (invokedDirectly) {
  const code = await runEnsureCli(process.argv.slice(2));
  if (code !== 0) process.exitCode = code;
}
