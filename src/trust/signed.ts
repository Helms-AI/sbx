import { verify } from 'node:crypto';
import { Ajv } from 'ajv';
import schema from '../../schema/approval-v1.json' with { type: 'json' };
import { findApprover, type Approver } from './approvers.ts';
import { deny, type Identity } from './identity.ts';

/** The largest signed approval sbx reads, in bytes. */
export const approvalLimit = 8 * 1024;
const longestMs = 10 * 60_000;

interface Envelope { version: 1; approver: string; payload: string; signature: string }
interface Payload { version: 1; purpose: string; reviewId: string; project: string; nonce: string; expiresAt: string }
export interface SignedApproval extends Pick<Payload, 'reviewId' | 'project' | 'nonce'> {
  approver: Approver;
  expiresAt: number;
  /** Fails once the approval has expired. */
  requireFresh(now: number): void;
}

const { $schema: _dialect, $id: _id, definitions, ...envelope } = schema;
const ajv = new Ajv({ ownProperties: true });
const isEnvelope = ajv.compile<Envelope>(envelope);
const isPayload = ajv.compile<Payload>(definitions.payload);
const invalid = (): never => deny('TRUST_APPROVAL_INVALID', 'The signed approval is malformed or was changed after it was signed.');

function parse<T>(text: string, valid: (value: unknown) => value is T): T {
  try {
    const value: unknown = JSON.parse(text);
    if (valid(value)) return value;
  } catch { /* Refused below. */ }
  return invalid();
}

/** Checks who signed an approval, over the exact bytes received, and only then reads what it says. */
export async function readApproval(store: Identity, text: string, now: number): Promise<SignedApproval> {
  const { approver: fingerprint, payload, signature } = parse(text, isEnvelope);
  const { key, ...approver } = await findApprover(store, fingerprint);
  const signed = Buffer.from(payload, 'base64');
  if (!verify('sha256', signed, { key, dsaEncoding: 'der' }, Buffer.from(signature, 'base64'))) invalid();
  const { reviewId, project, nonce, expiresAt: until } = parse(signed.toString('utf8'), isPayload);
  const expiresAt = Date.parse(until);
  if (Number.isNaN(expiresAt)) invalid();
  if (expiresAt > now + longestMs) deny('TRUST_APPROVAL_EXPIRED', 'The signed approval lasts too long. Its expiry may be at most ten minutes ahead.');
  const approval: SignedApproval = {
    approver, reviewId, project, nonce, expiresAt,
    requireFresh(at) {
      if (at >= expiresAt) deny('TRUST_APPROVAL_EXPIRED', 'The signed approval has expired. Ask the app for a new one.');
    },
  };
  approval.requireFresh(now);
  return approval;
}
