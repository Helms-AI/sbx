// JSON is untrusted. Read only the fields required by this operation.
export function field(value: unknown, key: string): unknown {
  return value && typeof value === 'object' && Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined;
}
