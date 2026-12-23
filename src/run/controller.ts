import { createHash } from 'node:crypto';
import type { Data, DataObject } from '../compose/yaml.ts';
import { isData } from '../data.ts';
import { newIdentity } from '../domain/identity.ts';
import type { Plan } from '../plan/contracts.ts';
import type { Expected, ResourceRequest, WorkloadRequest } from './providers.ts';
import type { NetworkRequest, Place } from './runtime-contracts.ts';
import type { Created, Observation, Publication, ResourceKind } from './docker-contracts.ts';
import type { Logins, ProcessIdentity, ResourceRecord, RunRecord, RunStatus, RunStore } from './journal.ts';
import type { Emit } from './events.ts';
import { isProcessIdentity, kinds, marks, objectName } from './journal.ts';

import { RunError } from './errors.ts';
import { coordinateLeases } from './leases.ts';
import { enter } from './state.ts';

export interface CreationEngine<TIntent extends object> {
  type: string;
  capabilities?(): readonly string[];
  identify(): Promise<string>;
  inspect(kind: ResourceKind, id: string): Promise<Observation | null>;
  plan(requests: ResourceRequest[]): Promise<TIntent[]>;
  create(intent: TIntent): Promise<Created>;
  start(id: string, expected: Expected): Promise<Publication[]>;
}
interface ResourceDetails {
  kind?: ResourceKind | 'volume-lease'; pid?: number; name?: string; logical?: string; id?: string; backup?: string;
}
export interface Issue extends ResourceDetails {code: keyof typeof conflicts; message: string}
type WorkRequest = Omit<WorkloadRequest, 'kind' | 'marks' | 'name'>;
type CreateArgs = [kind: 'network', logical: string, request?: Pick<NetworkRequest, 'isolation' | 'members'> | undefined] |
  [kind: 'volume', logical: string, request?: {network: Place} | undefined] |
  [kind: 'container', logical: string, request: WorkRequest];
type Read<T> = (expected: Expected, live: Observation) => T | Promise<T>;
interface ResourceRef {id: string; logical: string; kind: ResourceKind}
export interface Run extends Pick<RunRecord, 'id' | 'generation' | 'expiresAt'> {
  logPath: string;
  workPath: string;
  emit: Emit;
  saveIdentities(identities: Logins): Promise<void>;
  stopRequested(): Promise<boolean>;
  /** Moves the expiry to what `next` returns for the current record, once that is on disk. */
  extend(next: (current: Pick<RunRecord, 'createdAt' | 'expiresAt'>) => number | null): Promise<number | null>;
  update(status: RunStatus, summary: DataObject): Promise<void>;
  inspectResource(kind: ResourceKind, id: string): Promise<Observation | null>;
  inspectResource<T>(kind: ResourceKind, id: string, read: Read<T>): Promise<T | null>;
  resources(): ResourceRef[];
  pinEngine(): Promise<void>;
  attachVolume(workload: string, source: string, target: string, readOnly: boolean): Promise<string>;
  create(...args: CreateArgs): Promise<string>;
  startContainer(id: string): Promise<Publication[]>;
  recordProcess(identity: ProcessIdentity): Promise<void>;
  retireProcess(identity: ProcessIdentity): Promise<void>;
}
interface Controller { run: Run; close(): Promise<void> }

const conflicts = {
  CREATION_UNCERTAIN: 'No create reply was recorded. The object may exist.',
  ENGINE_CHANGED: 'The local engine identity differs from the run journal.',
  ENGINE_UNAVAILABLE: 'The recorded engine could not be verified.',
  OWNERSHIP_MISMATCH: 'The exact ID, ownership marks or creation identity differ.',
  PROCESS_IDENTITY_CHANGED: 'The PID now has a different start identity.',
  PROCESS_UNAVAILABLE: 'The process identity or stop result could not be verified.',
  REMOVE_FAILED: 'The owned object could not be removed.',
  BUILD_RESTORE_PENDING: 'An interrupted build may have partial outputs. The private build backups were retained.',
};

export function issue(code: Issue['code'], resource: ResourceDetails = {}): Issue {
  return { code, message: conflicts[code], ...resource };
}

export function matches(expected: Expected, actual: Observation): boolean {
  return actual.id === expected.id && actual.stamp === expected.stamp && actual.labels &&
    Object.entries(expected.labels).every(([key, value]) => actual.labels[key] === value);
}

function isMap(value: Data | undefined): value is { [key: string]: Data } {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// The journal's copy of an intent. An engine lists the paths that hold run values, such as the
// environment. Each keeps only a digest, so no value a run generated outlives it on disk.
function journaled<T extends object>(intent: T): DataObject {
  const copy: unknown = JSON.parse(JSON.stringify(intent));
  if (!isData(copy) || !isMap(copy)) throw new RunError('ENGINE_RESPONSE', 'Expected a structured engine intent.');
  for (const path of Array.isArray(copy['sealed']) ? copy['sealed'] : []) {
    const keys = String(path).split('.');
    const last = keys.pop();
    const owner = keys.reduce<Data | undefined>((node, key) => (isMap(node) && Object.hasOwn(node, key) ? node[key] : undefined), copy);
    if (last === undefined || !isMap(owner) || !Object.hasOwn(owner, last)) continue;
    Object.defineProperty(owner, last, {value: { sha256: createHash('sha256').update(JSON.stringify(owner[last])).digest('hex') }});
  }
  return copy;
}

export function expectedFor(run: RunRecord, resource: ResourceRecord): Expected {
  if (resource.id === undefined) throw new RunError('CREATION_UNCERTAIN', conflicts.CREATION_UNCERTAIN);
  return { id: resource.id, ...(resource.stamp !== undefined && {stamp: resource.stamp}), labels: marks(run, resource) };
}

export async function checkEngine(record: RunRecord, engine?: {identify(): Promise<string>}): Promise<Issue | null> {
  try {
    return (await engine?.identify()) === record.engine ? null :
      issue(engine ? 'ENGINE_CHANGED' : 'ENGINE_UNAVAILABLE');
  } catch {
    return issue('ENGINE_UNAVAILABLE');
  }
}

// Stores a status change, then announces it. A repeated state is announced only with a reason.
export async function move(store: RunStore, record: RunRecord, to: RunStatus, emit?: Emit,
  reason: string | null = null): Promise<void> {
  const from = record.status;
  enter(record, to);
  await store.save(record);
  if (from !== to || reason) emit?.('status', { from, to, reason });
}

export function journalController<TIntent extends object>(store: RunStore, record: RunRecord,
  backend: CreationEngine<TIntent> | undefined, emit: Emit, plan: Plan): Controller {
  const leases = coordinateLeases(store, record, plan, backend, pinEngine);
  function current(): CreationEngine<TIntent> {
    if (!backend) throw new RunError('ENGINE_UNAVAILABLE', conflicts.ENGINE_UNAVAILABLE);
    return backend;
  }
  async function checkAttachment(volume: string): Promise<void> {
    if (!await leases.verify(volume)) await verified('volume', volume);
  }
  let pending: Promise<void> = Promise.resolve();
  let closed = false;
  function serialize<T>(effect: () => Promise<T>): Promise<T> {
    if (closed) throw new RunError('RUN_CLOSED', 'This supervisor mutation scope is closed.');
    const result = pending.then(effect);
    pending = result.then(() => {}, () => {});
    return result;
  }

  async function pinEngine(): Promise<void> {
    const identity = await current().identify();
    if (typeof identity !== 'string' || !identity) {
      throw new RunError('ENGINE_UNAVAILABLE', 'An explicitly accepted local engine is required.');
    }
    if (record.engine === identity) return;
    if (record.engine !== null) throw new RunError('ENGINE_CHANGED', conflicts.ENGINE_CHANGED);
    record.engine = identity;
    await store.save(record);
  }

  async function verified(kind: ResourceKind, id: string): Promise<Expected> {
    const resource = record.resources.find((item) =>
      item.id === id && item.kind === kind && item.state === 'recorded');
    const live = resource && await current().inspect(kind, id);
    const expected = resource && expectedFor(record, resource);
    if (!live || !expected || !matches(expected, live)) throw new RunError('OWNERSHIP_MISMATCH', conflicts.OWNERSHIP_MISMATCH);
    return expected;
  }

  return {
    close() {
      closed = true;
      return pending;
    },
    run: {
      id: record.id,
      generation: record.generation,
      // Read from the record each time, because an extension moves it.
      get expiresAt() { return record.expiresAt; },
      logPath: store.logPath(record.id),
      workPath: store.workPath(record.id),
      saveIdentities: (identities) => store.saveIdentities(record.id, identities),
      stopRequested: () => store.stopRequested(record.id),
      emit,
      extend(next) {
        return serialize(async () => {
          const expiresAt = next(record);
          if (expiresAt === record.expiresAt) return expiresAt;
          await store.save({ ...record, expiresAt });
          record.expiresAt = expiresAt;
          return expiresAt;
        });
      },
      update(status, summary) {
        return serialize(async () => {
          const from = record.status;
          const previous = record.summary?.['evidence'];
          const last = isMap(previous) ? previous : undefined;
          const evidence = summary?.['evidence'];
          const { reason = null, step } = isMap(evidence) ? evidence : {};
          enter(record, status);
          record.summary = summary;
          await store.save(record);
          // Each poll confirms the state. Only a change of state, reason or step is an event.
          if (from !== status || reason !== (last?.['reason'] ?? null) || step !== last?.['step']) {
            emit('status', { from, to: status, reason, step });
          }
        });
      },
      inspectResource<T>(kind: ResourceKind, id: string, read?: Read<T>): Promise<T | Observation | null> {
        return serialize(async () => {
          await pinEngine();
          const resource = record.resources.find((item) => item.id === id && item.kind === kind && item.state === 'recorded');
          if (!resource) throw new RunError('OWNERSHIP_MISMATCH', conflicts.OWNERSHIP_MISMATCH);
          const live = await current().inspect(kind, id);
          if (live === null) return null;
          const expected = expectedFor(record, resource);
          if (!matches(expected, live)) throw new RunError('OWNERSHIP_MISMATCH', conflicts.OWNERSHIP_MISMATCH);
          return read ? read(expected, live) : live;
        });
      },
      resources: () => record.resources.flatMap(({kind, id, logical, state}) =>
        state === 'recorded' && id !== undefined ? [{kind, id, logical}] : []),
      pinEngine: () => serialize(pinEngine),
      attachVolume(workload, source, target, readOnly) {
        return serialize(async () => {
          return leases.attachVolume(workload, source, target, readOnly);
        });
      },
      // Two steps. The engine plans the request into an intent, which reaches disk before any effect.
      // Then it creates exactly that intent, and the exact ID it returns is recorded.
      create(...[kind, logical, request]: CreateArgs): Promise<string> {
        return serialize(async () => {
          if (!kinds.includes(kind) || typeof logical !== 'string') throw new TypeError('Invalid journal resource.');
          await pinEngine();
          if (kind === 'volume' && request?.network) await verified('network', request.network.id);
          if (kind === 'container' && request) {
            await verified('network', request.network?.id);
            for (const { volume, target, readOnly, noCopy } of request.mounts ?? []) {
              leases.authorize(logical, volume, target, readOnly, noCopy);
              await checkAttachment(volume);
            }
          }
          const engine = current();
          const token = newIdentity('resource');
          const resource: ResourceRecord = { kind, logical, token, state: 'intent', name: objectName(record, {token}) };
          const labels = marks(record, resource);
          // A request the engine cannot plan is refused here, before anything is journaled.
          const name = resource.name;
          const input: ResourceRequest = kind === 'container' ? {...request, kind: 'workload', name, marks: labels}
            : kind === 'volume' ? {...request, kind: 'volume', name, marks: labels} : {...request, kind, name, marks: labels};
          const planned = await engine.plan([input]);
          if (!Array.isArray(planned) || planned.length !== 1 || (!planned[0] || typeof planned[0] !== 'object' || Array.isArray(planned[0]))) {
            throw new RunError('ENGINE_RESPONSE', 'The engine did not plan exactly the requested resource.');
          }
          const [intent] = planned;
          resource.intent = journaled(intent);
          record.resources.push(resource);
          await store.save(record);

          let reply;
          try {
            reply = await engine.create(intent);
          } catch (error) {
            // Only an explicit refusal retires the intent. A lost reply stays on record.
            if (error && typeof error === 'object' && 'refused' in error && error.refused === true) {
              record.resources.splice(record.resources.indexOf(resource), 1);
              await store.save(record);
            }
            throw error;
          }
          const { id, stamp } = reply;
          if (typeof id !== 'string' || !id || (stamp !== undefined && typeof stamp !== 'string')) {
            throw new RunError('CREATION_UNCERTAIN', conflicts.CREATION_UNCERTAIN);
          }
          record.resources[record.resources.indexOf(resource)] = {
            ...resource, state: 'recorded', id, ...(stamp !== undefined && {stamp}),
          };
          await store.save(record);

          await verified(kind, id);
          return id;
        });
      },
      startContainer(id) {
        return serialize(async () => {
          await pinEngine();
          for (const volume of leases.names()) await checkAttachment(volume);
          return current().start(id, await verified('container', id));
        });
      },
      recordProcess(identity) {
        return serialize(async () => {
          if (!isProcessIdentity(identity) || record.processes.some(({ pid, state }) =>
            pid === identity.pid && state === 'recorded')) {
            throw new TypeError('Record one verified start identity per PID.');
          }
          const { pid, start } = identity;
          if (record.processes.length >= 512) {
            const retired = record.processes.findIndex(({ state }) => state === 'removed');
            if (retired !== -1) record.processes.splice(retired, 1);
          }
          record.processes.push({ pid, start, state: 'recorded' });
          await store.save(record);
        });
      },
      retireProcess({ pid, start }) {
        return serialize(async () => {
          const child = record.processes.find((item) => item.pid === pid && item.start === start);
          if (child) {
            child.state = 'removed';
            await store.save(record);
          }
        });
      },
    },
  };
}
