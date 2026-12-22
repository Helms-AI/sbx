import { Ajv } from 'ajv';
import type { DataObject } from '../compose/yaml.ts';
import { uuidPattern, type Identity, type RunId } from '../domain/identity.ts';
import type { Records } from '../wiring/bindings.ts';
import type { VolumeFiles } from './volume-journal.ts';

export const runVersion = 1;
export const kinds = ['network', 'volume', 'container'] as const;
export const states = ['starting', 'ready', 'degraded', 'unknown', 'stopping', 'stopped', 'failed'] as const;
export type RunStatus = typeof states[number];
export interface ProcessIdentity { pid: number; start: string }
export interface ProcessRecord extends ProcessIdentity { state: 'recorded' | 'removed' }
interface Resource {
  kind: typeof kinds[number]; token: Identity<'resource'>; logical: string; name: string;
  stamp?: string; intent?: DataObject;
}
export type ResourceRecord = Resource & (
  {state: 'intent'; id?: never} | {state: 'recorded' | 'removed'; id: string}
);
export interface RunRecord {
  version: 1; id: RunId; storeId: Identity<'store'>; generation: Identity<'generation'>; tree: string;
  revision?: string | null; createdAt: number; expiresAt: number | null; expireWhenTreeVanishes?: boolean | undefined;
  status: RunStatus; engine: string | null; resources: ResourceRecord[]; processes: ProcessRecord[];
  managed?: boolean; providers?: Partial<Records>; volumeKeys?: string[]; summary?: DataObject;
}
export interface StoreOptions { initialize?: boolean; create?: boolean; roots?: readonly string[] }
export interface RunReader<T = RunRecord> {
  ids(): Promise<RunId[]>;
  read(id: string): Promise<T>;
}
export type Logins = Record<string, {username: string; email?: string; password?: string}>;
export interface RunStore extends RunReader, VolumeFiles {
  readonly id: Identity<'store'> | undefined;
  logPath(id: string): string;
  /** The directory of the run's output records. */
  outputPath(id: string): string;
  /** Changes whenever the run's journal is replaced. Null when there is none. */
  stamp(id: string): Promise<string | null>;
  eventsPath(id: string): string;
  workPath(id: string): string;
  saveIdentities(id: string, identities: Logins): Promise<void>;
  readIdentities(id: string): Promise<Logins>;
  removeIdentities(id: string): Promise<void>;
  requestStop(id: string): Promise<void>;
  stopRequested(id: string): Promise<boolean>;
  save(run: RunRecord): Promise<void>;
  lock<T>(id: string, effect: () => Promise<T> | T, create?: boolean): Promise<T>;
}

const stem = 'workbench-run';
interface LabelIdentity { id: string; storeId: string; generation: string }
interface ObjectToken { token: string }
export const objectName = (run: Pick<LabelIdentity, 'id'>, resource: ObjectToken): string =>
  `${stem}-${run.id}-${resource.token}`;
export const marks = (run: LabelIdentity, resource: ObjectToken): Record<string, string> => ({
  'io.sandbox.store': run.storeId,
  'io.sandbox.run': run.id,
  'io.sandbox.generation': run.generation,
  'io.sandbox.object': resource.token,
});

const ajv = new Ajv({ownProperties: true});
const uuid = {type: 'string', pattern: uuidPattern.source};
const hash = {type: 'string', pattern: '^[a-f0-9]{64}$'};
const text = {type: 'string'};
const nonempty = {type: 'string', minLength: 1};
const path = {type: 'string', pattern: '^/'};
const processFields = {
  pid: {type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER},
  start: {...nonempty, maxLength: 512},
};
const processIdentity = ajv.compile<ProcessIdentity>({type: 'object', required: ['pid', 'start'], properties: processFields});
export function isProcessIdentity(value: unknown): value is ProcessIdentity {
  return processIdentity(value) && value.start.length <= 512;
}
const resource = {
  type: 'object', required: ['kind', 'token', 'logical', 'name', 'state'],
  properties: {
    kind: {enum: kinds}, token: uuid, logical: text, name: text, state: {enum: ['intent', 'recorded', 'removed']},
    stamp: text, intent: {type: 'object'}, id: nonempty,
  },
};
const provider = {
  type: 'object', required: ['instance', 'type', 'version', 'options'],
  properties: {
    instance: nonempty, type: {type: 'string', pattern: '^[a-z][a-z0-9-]{0,31}$'}, version: {type: ['string', 'null']},
    options: {type: 'object', additionalProperties: {anyOf: [text, {type: 'boolean'}, {type: 'number'}]}},
    executables: {type: 'object', additionalProperties: {
      type: 'object', required: ['path', 'sha256'], properties: {path, sha256: hash},
    }},
  },
};
// Providers, engine intents and retained volume keys were added during v1. Read older records
// without filling in authority or treating an absent engine intent as evidence of creation.
const record = ajv.compile<RunRecord>({
  type: 'object',
  required: ['version', 'id', 'storeId', 'generation', 'tree', 'status', 'createdAt', 'expiresAt', 'engine', 'resources', 'processes'],
  properties: {
    version: {const: runVersion}, id: uuid, storeId: uuid, generation: uuid, tree: path, status: {enum: states},
    createdAt: {type: 'number'}, expiresAt: {type: ['number', 'null']}, revision: {type: ['string', 'null']},
    managed: {type: 'boolean'}, expireWhenTreeVanishes: {type: 'boolean'}, engine: {anyOf: [nonempty, {type: 'null'}]},
    providers: {type: 'object', additionalProperties: false, properties: {runtime: provider, processes: provider}},
    volumeKeys: {type: 'array', items: hash}, resources: {type: 'array', items: resource}, summary: {type: 'object'},
    processes: {type: 'array', items: {type: 'object', required: ['pid', 'start', 'state'],
      properties: {...processFields, state: {enum: ['recorded', 'removed']}}}},
  },
});
export function validRecord(value: unknown, id: string, storeId?: string): value is RunRecord {
  if (!record(value) || value.id !== id || value.storeId !== storeId ||
      (value.resources.length && value.engine === null) || !value.processes.every(isProcessIdentity)) return false;
  return value.resources.every(item => item.name === objectName(value, item) &&
    (item.state === 'intent' ? item.id === undefined : typeof item.id === 'string'));
}
const logins = ajv.compile<Logins>({
  type: 'object', additionalProperties: { type: 'object', required: ['username'],
    properties: {username: text, email: text, password: text} },
});
export function validLogins(value: unknown): value is Logins { return logins(value); }
