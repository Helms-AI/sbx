import type { Run } from '../../src/run/controller.ts';
import { newIdentity } from '../../src/domain/identity.ts';

/** Refuse all journal effects unless explicitly provided by the test. */
export function inertRun(unexpected: () => never, effects: Partial<Run> = {}): Run {
  return {
    id: newIdentity('run'), generation: newIdentity('generation'), expiresAt: null, logPath: '', workPath: '',
    emit: unexpected, saveIdentities: unexpected, stopRequested: unexpected, extend: unexpected, update: unexpected,
    inspectResource: unexpected, resources: unexpected, pinEngine: unexpected, attachVolume: unexpected,
    create: unexpected, startContainer: unexpected, recordProcess: unexpected, retireProcess: unexpected,
    ...effects,
  };
}
