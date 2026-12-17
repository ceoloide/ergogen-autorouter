// Readers for the JSON files of the corpora. Each throws if the value has another shape.

function member(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null || !(key in value)) throw new Error(`the JSON has no "${key}" where one is needed`);
  return (value as Readonly<Record<string, unknown>>)[key];
}

export function objectAt(value: unknown, key: string): object {
  const found = member(value, key);
  if (typeof found !== 'object' || found === null) throw new Error(`"${key}" is not an object`);
  return found;
}

export function listAt(value: unknown, key: string): readonly unknown[] {
  const found = member(value, key);
  if (!Array.isArray(found)) throw new Error(`"${key}" is not a list`);
  return found;
}

export function stringAt(value: unknown, key: string): string {
  const found = member(value, key);
  if (typeof found !== 'string') throw new Error(`"${key}" is not a string`);
  return found;
}

export function numberAt(value: unknown, key: string): number {
  const found = member(value, key);
  if (typeof found !== 'number') throw new Error(`"${key}" is not a number`);
  return found;
}
