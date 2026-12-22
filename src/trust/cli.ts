import type { Values } from '../commands/dispatch.ts';
import type { Authority, Review, Enrollment, Revocation, Approval } from './contracts.ts';
type Action = 'review' | 'revoke' | 'enroll' | 'check';
type Result = Review | Enrollment | Revocation | Approval;
import { createInterface } from 'node:readline';
import { defaultGrantStore } from '../stores.ts';
import { resolveProviders } from '../wiring/index.ts';
import { openGrantStore } from '../store/index.ts';
import { addApprover, listApprovers, readKeyFile, readPublicKey, removeApprover, requireName, type Approver } from './approvers.ts';
import { checkTrust, enrollSigned, enrollTrust, reviewTrust, revokeTrust } from './index.ts';
import { deny } from './identity.ts';
import { approvalLimit } from './signed.ts';
import { readText } from '../files.ts';

async function operatorInput(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) deny('TRUST_OPERATOR_REQUIRED', 'Grant changes require an operator terminal.');
  const input = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  try {
    process.stderr.write(prompt);
    for await (const line of input) return line.trim();
    deny('TRUST_OPERATOR_REQUIRED', 'No operator confirmation was received.');
  } finally {
    input.close();
  }
}

async function readApprovalText(path: string): Promise<string> {
  const refuse = () => deny('TRUST_APPROVAL_INVALID', 'Could not read the signed approval.');
  if (path !== '-') return readText(path, approvalLimit).catch(refuse);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    if (!Buffer.isBuffer(chunk)) return refuse();
    size += chunk.length;
    if (size > approvalLimit) return refuse();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export type ApproverReport = { version: 1 } & ({ approvers: Approver[] } | { added: Approver } | { removed: string });

/** Registers, lists and removes the apps whose signature may approve a plan. Changes need a person at a terminal. */
export async function approverCommand(action: 'add' | 'ls' | 'remove', subject: string,
  { 'grant-store': path = defaultGrantStore(), key }: Pick<Values, 'grant-store' | 'key'>): Promise<ApproverReport> {
  const store = await openGrantStore(path, []);
  if (action === 'add') {
    requireName(subject);
    const publicKey = await readKeyFile(key ?? '');
    const { fingerprint } = readPublicKey(publicKey);
    // Typed from the app, so that a key file someone swapped is noticed.
    const shown = await operatorInput(`"${subject}" will be able to approve plans without this terminal.\n` +
      'Paste the key fingerprint that the app shows: ');
    if (shown.toLowerCase() !== fingerprint) deny('TRUST_APPROVER_KEY', 'The key file does not hold the key that the app shows.');
    return { version: 1, added: await addApprover(store, subject, publicKey, Date.now()) };
  }
  if (action === 'remove') {
    if (await operatorInput('Type remove to stop this app from approving plans: ') !== 'remove') {
      deny('TRUST_OPERATOR_REQUIRED', 'Removal requires explicit confirmation.');
    }
    await removeApprover(store, subject);
    return { version: 1, removed: subject };
  }
  return { version: 1, approvers: await listApprovers(store) };
}

export async function trustCommand(action: Action, options: Values, launcher?: string): Promise<Result> {
  const {
    'grant-store': grantStore = defaultGrantStore(), 'plugin-store': pluginStore, 'linked-root': linkedRoots,
    'exec-dir': executableDirs, approval, ...plan
  } = options;
  const authority: Authority = { grantStore, pluginStore, linkedRoots, executableDirs, launcher };
  // A grant covers the providers this machine binds for the tree, as `up` will resolve them.
  if (action !== 'revoke') {
    const bound = await resolveProviders({ tree: plan.tree, profile: plan.profile, pluginStore });
    authority.providers = bound.records;
    authority.plugins = bound.plugins;
  }
  switch (action) {
    case 'review':
      return reviewTrust(plan, authority);
    case 'check':
      return checkTrust(plan, authority);
    case 'enroll': {
      if (approval !== undefined) return enrollSigned(plan, authority, await readApprovalText(approval));
      const reviewId = await operatorInput('Paste the review ID to enroll this checkout family: ');
      return enrollTrust(plan, authority, reviewId);
    }
    case 'revoke': {
      const confirmation = await operatorInput('Type revoke to remove the grant for the selected checkout family: ');
      if (confirmation !== 'revoke') deny('TRUST_OPERATOR_REQUIRED', 'Revocation requires explicit confirmation.');
      return revokeTrust(plan.tree, authority);
    }
  }
}
