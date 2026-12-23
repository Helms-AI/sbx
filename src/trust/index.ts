import type { Tree } from '../tree.ts';
import type { PlanRequest } from '../plan/compiler.ts';
import type { Plan } from '../plan/contracts.ts';
import type { Identity, Checkout } from './identity.ts';
import type { Approval, ApprovedPlan, Authority, Enrollment, Initial, Launcher, Policy, Prepared,
  ProviderPins, Providers, Request, Review, Revocation } from './contracts.ts';

function gitDirectory(tree: Tree): string | undefined {
  return tree.kind === 'git' ? tree.git.gitDir : undefined;
}
import { dirname, isAbsolute } from 'node:path';
import { launcherPath as entry } from '../branding.ts';
import { compilePlan } from '../plan/compiler.ts';
import { detectedVersion, readOverlay } from '../plan/config.ts';
import { readTree } from '../tree.ts';
import { builtinProviders } from '../wiring/index.ts';
import { field } from '../run/field.ts';
import {
  approvedImageSources, approvedMounts, approvedPlugins, requireCapabilities, resolveCapabilities, summarizeCapabilities,
} from './capabilities.ts';
import {
  deny, digest, executableIdentity, identifyCheckout, outsideCheckouts, ownedDirectory, resolveExecutableDirectory,
  sameIdentity, verifyLocation,
} from './identity.ts';
import { findApprover, useOnce } from './approvers.ts';
import { packageHash } from './package.ts';
import { readApproval } from './signed.ts';
import { openGrantStore as openStore, readGrant, removeGrant, saveGrant } from '../store/index.ts';

const version = 1;

function checkoutRoots(tree: Tree, family: Checkout, linkedRoots: readonly Identity[] = []): string[] {
  return [tree.root, family.root.path, family.kind === 'git' ? family.common.path : undefined, ...linkedRoots.map(({ path }) => path)].filter((path) => path !== undefined);
}

// The ports a plan uses, each with the provider bound to it. A caller that names no providers runs on
// the built-in ones.
function usedProviders(plan: Plan, authority: Authority): Providers {
  const bound = authority.providers ?? builtinProviders();
  const used: Partial<Record<string, boolean>> = { runtime: plan.capabilities.containers.length > 0, processes: plan.capabilities.native.length > 0 };
  return Object.fromEntries(Object.entries(bound).filter(([port]) => used[port]));
}

// A plug-in that settings bound to a port the plan uses. It is pinned like a plug-in the plan names.
function boundPlugins(plan: Plan, authority: Authority): Request[] {
  const used: Partial<Record<string, boolean>> = { runtime: plan.capabilities.containers.length > 0, evidence: plan.capabilities.native.length > 0 };
  return (authority.plugins ?? []).filter(({ port }) => used[port])
    .map(({ port, name, version, sha256 }) => ({ capability: { kind: 'plugin', id: name, scope: { kind: port, version, sha256 } } }));
}

// The type and version, and each program the provider starts, by path and SHA-256.
const pinned = (providers: Providers): ProviderPins => Object.fromEntries(Object.entries(providers)
  .map(([port, { type, version, executables }]) => [port, { type, version, ...(executables && { executables }) }]));

// A grant written before providers were recorded stands for the built-in types at this version.
function requireProviders(providers: Providers, approved: ProviderPins = pinned(builtinProviders())): void {
  for (const [port, { type, version, executables }] of Object.entries(providers)) {
    const granted = approved[port];
    if (granted?.type !== type || granted.version !== version) {
      deny('TRUST_PROVIDER', `The ${port} provider is ${type} ${version ?? 'with no version'}, which the grant does not ` +
        `cover${granted ? `. It approved ${granted.type} ${granted.version ?? 'with no version'}` : ''}. Review the plan again.`);
    }
    if (!sameIdentity(granted.executables ?? null, executables ?? null)) {
      deny('TRUST_PROVIDER', `A program the ${port} provider starts differs from the one the grant pinned by path and ` +
        'SHA-256. Review the plan again.');
    }
  }
}

async function locate(path: string | undefined, authority: Authority): Promise<Initial> {
  const tree = await readTree(path ?? process.cwd());
  const family = await identifyCheckout(tree);
  const store = await openStore(authority.grantStore, checkoutRoots(tree, family));
  return { tree, family, store };
}

async function getLauncher(authority: Authority, roots: readonly string[]): Promise<Launcher> {
  if (typeof authority.launcher !== 'string' || !isAbsolute(authority.launcher)) {
    deny('TRUST_LAUNCHER', 'A trusted absolute launcher path is required.');
  }
  const launcher = await executableIdentity(authority.launcher, 'TRUST_LAUNCHER', (path) => {
    outsideCheckouts(path, roots, 'TRUST_LAUNCHER');
  });
  if (launcher.path !== entry) deny('TRUST_LAUNCHER', 'Use the entry point from the trusted launcher package.');
  const root = dirname(dirname(launcher.path));
  outsideCheckouts(root, roots, 'TRUST_LAUNCHER');
  const node = await executableIdentity(process.execPath, 'TRUST_LAUNCHER', (path) => {
    outsideCheckouts(path, roots, 'TRUST_LAUNCHER');
  });
  return { ...launcher, packageSha256: await packageHash(root), node: { ...node, version: process.version } };
}

async function verifyStore(authority: Authority, roots: string[], store: Identity): Promise<void> {
  const current = await openStore(authority.grantStore, roots);
  if (!sameIdentity(current, store)) deny('TRUST_STORE', 'The grant store changed during preflight.');
}

async function verifyCheckout(path: string | undefined, initial: Initial, linkedRoots: Identity[]): Promise<void> {
  const current = await readTree(path ?? process.cwd());
  if (current.root !== initial.tree.root || gitDirectory(current) !== gitDirectory(initial.tree) ||
      !sameIdentity(await identifyCheckout(current), initial.family)) {
    deny('TRUST_CHECKOUT', 'The checkout family or worktree registration changed during preflight.');
  }
  await verifyLocation(current, linkedRoots);
}

async function prepareReview(options: PlanRequest, authority: Authority): Promise<Prepared> {
  const initial = await locate(options.tree, authority);
  const { tree, family, store } = initial;
  const linkedRoots = [];
  for (const path of new Set(authority.linkedRoots ?? [])) {
    if (family.kind !== 'git') deny('TRUST_WORKTREE_LOCATION', 'Linked-worktree roots require a Git checkout.');
    linkedRoots.push(await ownedDirectory(path, 'TRUST_WORKTREE_LOCATION'));
  }
  await verifyLocation(tree, linkedRoots);
  const roots = checkoutRoots(tree, family, linkedRoots);
  outsideCheckouts(store.path, roots, 'TRUST_STORE');
  const executableDirs = [];
  for (const directory of new Set(authority.executableDirs ?? [])) {
    const path = await resolveExecutableDirectory(directory);
    outsideCheckouts(path, roots, 'TRUST_EXECUTABLE');
    executableDirs.push(path);
  }
  const plan = await compilePlan({ ...options, plugins: { ...(authority.pluginStore !== undefined && {store: authority.pluginStore}), roots } });
  if (plan.inventory.tree.root !== tree.root || gitDirectory(plan.inventory.tree) !== gitDirectory(tree)) {
    deny('TRUST_CHECKOUT', 'The checkout changed during compilation.');
  }
  const seenDigests = new Set<string>();
  const rows: Request[] = [];
  const collectRows = (items: Request[]): void => {
    for (const item of items) {
      const key = digest(item.capability);
      if (seenDigests.has(key)) continue;
      seenDigests.add(key);
      rows.push(item);
    }
  };
  collectRows([...await resolveCapabilities(plan, executableDirs, roots, usedProviders(plan, authority).runtime), ...boundPlugins(plan, authority)]);
  const providers = { ...usedProviders(plan, authority) };

  if (options.profile === undefined) {
    const rawOverlay = await readOverlay(tree.root, options.config);
    const profileNames = rawOverlay.version === detectedVersion ? Object.keys(rawOverlay.data.profiles ?? {}) : [];
    for (const profileName of profileNames) {
      if (profileName === plan.profile.name) continue;
      const otherPlan = await compilePlan({ ...options, profile: profileName, plugins: { ...(authority.pluginStore !== undefined && {store: authority.pluginStore}), roots } });
      collectRows([...await resolveCapabilities(otherPlan, executableDirs, roots, usedProviders(otherPlan, authority).runtime), ...boundPlugins(otherPlan, authority)]);
      Object.assign(providers, usedProviders(otherPlan, authority));
    }
  }

  const launcher = await getLauncher(authority, roots);
  await verifyCheckout(options.tree, initial, linkedRoots);
  await verifyStore(authority, roots, store);
  // The grant pins the type and version. The instance name and its socket are machine facts and stay out of it.
  const policy: Policy = {
    version, family, launcher, linkedRoots, executableDirs, store,
    capabilities: rows.map(({ capability }) => capability), providers: pinned(providers),
  };
  return { tree, store, policy, providers, reviewId: digest(policy) };
}

export async function reviewTrust(options: PlanRequest, authority: Authority): Promise<Review> {
  const { tree, policy, providers, reviewId } = await prepareReview(options, authority);
  const rendered = policy.capabilities.find(({ kind }) => kind === 'frontend');
  // What the plan chose, which an engine with virtual machines keeps in place of its default.
  const chosen = field(policy.capabilities.find(({ kind }) => kind === 'network')?.scope, 'isolation');
  return {
    version, reviewId, project: digest(policy.family), tree: tree.root, family: policy.family, launcher: policy.launcher,
    // Says up front that the configuration under review is an evaluator's output, and which evaluator.
    ...(rendered && { frontend: { type: rendered.id, ...rendered.scope } }),
    linkedRoots: policy.linkedRoots, executableDirs: policy.executableDirs, grantStore: policy.store.path,
    providers: Object.fromEntries(Object.entries(providers)
      .map(([port, { instance, type, version: release, executables, isolation }]) =>
        [port, { type, version: release, instance, ...(executables && { executables }), ...(isolation && { isolation: { mode: typeof chosen === 'string' ? chosen : isolation.defaultMode, engineImage: isolation.engineImage } }) }])),
    capabilities: summarizeCapabilities(policy.capabilities),
  };
}

export async function enrollTrust(options: PlanRequest, authority: Authority, approvedReviewId: string): Promise<Enrollment> {
  const { tree, store, policy, reviewId } = await prepareReview(options, authority);
  if (approvedReviewId !== reviewId) {
    deny('TRUST_REVIEW_CHANGED', 'The approval does not match this review. Review the current plan before enrolling.');
  }
  await saveGrant(store, policy, reviewId);
  return { version, tree: tree.root, grantId: reviewId, enrolled: true };
}

/**
 * Enrolls the plan that a registered app approved with its signature. The approval names one review of one project,
 * works once and expires. It is used up just before the grant is saved, so a crash between the two leaves no grant.
 */
export async function enrollSigned(options: PlanRequest, authority: Authority, approval: string,
  clock: () => number = Date.now): Promise<Enrollment> {
  const located = await locate(options.tree, authority);
  const signed = await readApproval(located.store, approval, clock());
  const { tree, store, policy, reviewId } = await prepareReview(options, authority);
  if (!sameIdentity(store, located.store)) deny('TRUST_STORE', 'The grant store changed during enrollment.');
  if (signed.project !== digest(policy.family)) deny('TRUST_APPROVAL_PROJECT', 'The signed approval is for another project.');
  if (signed.reviewId !== reviewId) {
    deny('TRUST_REVIEW_CHANGED', 'The approval does not match this review. Review the current plan before enrolling.');
  }
  signed.requireFresh(clock());
  const { name, fingerprint } = signed.approver;
  // The app may have been removed while the plan compiled.
  await findApprover(store, fingerprint);
  await useOnce(store, { fingerprint, nonce: signed.nonce, expiresAt: signed.expiresAt }, clock());
  await saveGrant(store, policy, reviewId);
  return { version, tree: tree.root, grantId: reviewId, enrolled: true, approvedBy: { name, fingerprint } };
}

export async function revokeTrust(path: string | undefined, authority: Authority): Promise<Revocation> {
  const { tree, family, store } = await locate(path, authority);
  return { version, tree: tree.root, grantId: await removeGrant(store, family), revoked: true };
}

async function preflight(options: PlanRequest, authority: Authority): Promise<ApprovedPlan> {
  const initial = await locate(options.tree, authority);
  const { tree, family, store } = initial;
  const { grantId, policy } = await readGrant(store, family);
  await verifyLocation(tree, policy.linkedRoots);
  const roots = checkoutRoots(tree, family, policy.linkedRoots);
  outsideCheckouts(store.path, roots, 'TRUST_STORE');

  const launcher = await getLauncher(authority, roots);
  if (!sameIdentity(launcher, policy.launcher)) deny('TRUST_LAUNCHER', 'The launcher differs from the approved launcher.');
  // Compiling may start a plug-in. Only a version this grant approved is started.
  const plugins = { ...(authority.pluginStore !== undefined && {store: authority.pluginStore}), roots, pins: approvedPlugins(policy.capabilities) };
  const plan = await compilePlan({ ...options, plugins });
  if (plan.inventory.tree.root !== tree.root || gitDirectory(plan.inventory.tree) !== gitDirectory(tree)) {
    deny('TRUST_CHECKOUT', 'The checkout changed during compilation.');
  }
  const rows = [...await resolveCapabilities(plan, policy.executableDirs, roots, usedProviders(plan, authority).runtime), ...boundPlugins(plan, authority)];
  requireCapabilities(rows, policy.capabilities);
  requireProviders(usedProviders(plan, authority), policy.providers);
  await verifyCheckout(options.tree, initial, policy.linkedRoots);
  await verifyStore(authority, roots, store);
  if ((await readGrant(store, family)).grantId !== grantId) deny('TRUST_POLICY_CHANGED', 'The grant changed during preflight.');

  const capabilities = rows.map(({ capability }) => capability);
  const report: Approval = { version, tree: tree.root, grantId, approved: true, capabilities: summarizeCapabilities(capabilities) };
  const executables = capabilities.flatMap(({kind, id, scope}) => {
    if (kind !== 'executable') return [];
    const {phase, path, device, inode, owner, sha256} = scope;
    if (!id || typeof phase !== 'string' || typeof path !== 'string' || typeof device !== 'string' ||
        typeof inode !== 'string' || typeof owner !== 'number' || typeof sha256 !== 'string') {
      deny('TRUST_EXECUTABLE', 'Invalid executable approval.');
    }
    return [{ id, phase, path, device, inode, owner, sha256 }];
  });
  // Only rows that passed `requireCapabilities` get here, so each mount is one the grant names.
  return {
    plan, executables, mounts: approvedMounts(capabilities), report, plugins,
    imageGrants: approvedImageSources(policy.capabilities),
  };
}

export async function checkTrust(options: PlanRequest, authority: Authority): Promise<Approval> {
  return (await preflight(options, authority)).report;
}

// The effect receives the checked snapshot and canonical executable paths.
export async function withApprovedPlan<T>(options: PlanRequest, authority: Authority,
  effect: (approved: ApprovedPlan) => T | Promise<T>): Promise<T> {
  return effect(await preflight(options, authority));
}
