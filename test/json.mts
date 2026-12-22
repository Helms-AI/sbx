import assert from 'node:assert/strict';
import type { Data } from '../src/compose/yaml.ts';
import { isData } from '../src/data.ts';

export function json(text: string): Data {
  const result: unknown = JSON.parse(text);
  assert.ok(isData(result));
  return result;
}

export function field(value: Data, ...keys: (number | string)[]): Data {
  let current = value;
  for (const key of keys) {
    const next: Data | undefined = typeof key === 'number' && Array.isArray(current) ? current[key] :
      typeof key === 'string' && current && typeof current === 'object' && !Array.isArray(current) && Object.hasOwn(current, key)
        ? current[key] : undefined;
    assert.notEqual(next, undefined, 'Missing JSON field ' + key);
    assert.ok(next !== undefined);
    current = next;
  }
  return current;
}

export function textField(value: Data, ...keys: (number | string)[]): string {
  const item = field(value, ...keys);
  assert.ok(typeof item === 'string', 'Expected text at ' + keys.join('.'));
  return item;
}

export function listField(value: Data, ...keys: (number | string)[]): Data[] {
  const items = field(value, ...keys);
  assert.ok(Array.isArray(items));
  return items;
}

interface JsonObject { [key: string]: Data }
export function objectField(value: Data, ...keys: (number | string)[]): JsonObject {
  const item = field(value, ...keys);
  assert.ok(item && typeof item === 'object' && !Array.isArray(item));
  return item;
}

export function present<T>(value: T | undefined | null): T {
  assert.ok(value != null);
  return value;
}

export function numberField(value: Data, ...keys: (number | string)[]): number {
  const item = field(value, ...keys);
  assert.ok(typeof item === 'number', 'Expected a number at ' + keys.join('.'));
  return item;
}
