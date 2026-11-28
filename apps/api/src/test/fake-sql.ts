import * as RuntimeType from '@kitman/core/runtime-type'

// Structural readers for Drizzle SQL objects, shared by the in-memory database fakes in service tests.

/** Any value read off a Drizzle SQL object or row. */
export type SqlPartValue = string | number | bigint | boolean | object | null | undefined

export function objectProperty<ValueType>(value: ValueType, key: string): SqlPartValue {
  if (!RuntimeType.isObject(value) || value === null) return undefined

  return Object.getOwnPropertyDescriptor(value, key)?.value
}

export function queryChunks<ValueType>(value: ValueType): readonly SqlPartValue[] | undefined {
  const chunks = objectProperty(value, 'queryChunks')

  return Array.isArray(chunks) ? chunks : undefined
}

export function stringChunk<ValueType>(value: ValueType) {
  const raw = objectProperty(value, 'value')

  if (RuntimeType.isString(raw)) return raw

  if (Array.isArray(raw) && raw.every(item => RuntimeType.isString(item))) return raw.join('')

  return undefined
}

export function paramValue<ValueType>(value: ValueType) {
  return objectProperty(value, 'value')
}
