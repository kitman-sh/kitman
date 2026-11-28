import * as Predicate from 'effect/Predicate'

type RuntimeTypeName = 'bigint' | 'boolean' | 'function' | 'number' | 'object' | 'string' | 'symbol' | 'undefined'

type JsonPrimitive = null | boolean | number | string

export type JsonValue = JsonPrimitive | readonly JsonValue[] | JsonObject

export type JsonObject = { readonly [key: string]: JsonValue }

/** In-memory structured data, before normalization for a JSON boundary. */
export type StructuredValue = JsonValue | undefined | Date | readonly StructuredValue[] | StructuredObject

export type StructuredObject = { readonly [key: string]: StructuredValue }

const UnsafeJsonObjectKeys = new Set(['__proto__', 'constructor', 'prototype'])

function jsonDataError(): never {
  throw new TypeError('Value is not JSON data')
}

function parseJsonValue<ValueType>(value: ValueType, ancestors: WeakSet<object>): JsonValue {
  if (value === null) return null

  if (value === undefined) return jsonDataError()

  if (isString(value)) return String(value)

  if (isNumber(value)) return Number.isFinite(value) ? Number(value) : jsonDataError()

  if (isBoolean(value)) return Boolean(value)

  if (value instanceof Date) {
    const timestamp = Date.prototype.getTime.call(value)

    return Number.isNaN(timestamp) ? jsonDataError() : Date.prototype.toISOString.call(value)
  }

  if (!isObject(value)) return jsonDataError()

  if (ancestors.has(value)) throw new TypeError('JSON data must not contain cycles')

  const prototype = Object.getPrototypeOf(value)

  if (Array.isArray(value)) {
    ancestors.add(value)

    try {
      const keys = Object.keys(value)

      const hasNamedProperty =
        keys.some((key, index) => key !== String(index)) ||
        Object.getOwnPropertySymbols(value).some(symbol => Object.getOwnPropertyDescriptor(value, symbol)?.enumerable)

      if (hasNamedProperty) throw new TypeError('JSON arrays must not contain named properties')

      if (keys.length !== value.length) throw new TypeError('JSON arrays must not contain sparse slots')

      const result: JsonValue[] = []

      for (const key of keys) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key)

        if (descriptor === undefined || !('value' in descriptor))
          throw new TypeError('JSON array entries must be data properties')
        result.push(parseJsonValue(descriptor.value, ancestors))
      }

      return result
    } finally {
      ancestors.delete(value)
    }
  }

  if (prototype !== Object.prototype && prototype !== null) return jsonDataError()

  ancestors.add(value)

  try {
    const result: { [key: string]: JsonValue } = Object.create(null)

    for (const key of Object.keys(value)) {
      if (UnsafeJsonObjectKeys.has(key)) throw new TypeError(`Unsafe JSON object key: ${key}`)
      const descriptor = Object.getOwnPropertyDescriptor(value, key)

      if (descriptor === undefined || !('value' in descriptor))
        throw new TypeError('JSON object properties must be data properties')

      if (descriptor.value !== undefined) result[key] = parseJsonValue(descriptor.value, ancestors)
    }

    return result
  } finally {
    ancestors.delete(value)
  }
}

/** Normalize a JavaScript value into data that serializes without information loss. */
export function toJsonValue<ValueType>(value: ValueType): JsonValue {
  return parseJsonValue(value, new WeakSet())
}

function isJsonArray(value: JsonValue): value is readonly JsonValue[] {
  return Array.isArray(value)
}

/** Narrow a value to one member of a readonly literal list. */
export function isOneOf<const Literal extends string | number, Value>(
  values: readonly Literal[],
  value: Value
): value is Value & Literal {
  return values.some(item => Object.is(item, value))
}

/** Narrow a value to one member of a readonly literal set. */
export function isMemberOf<const Literal extends string | number, Value>(
  values: ReadonlySet<Literal>,
  value: Value
): value is Value & Literal {
  return [...values].some(item => Object.is(item, value))
}

/** Narrow a property key to an own key of a lookup record. */
export function isKeyOf<Lookup extends object>(record: Lookup, key: PropertyKey): key is keyof Lookup {
  return Object.hasOwn(record, key)
}

/** Read an own data property of untrusted input as JSON; undefined when missing or not JSON. */
export function jsonProperty<Value extends object>(value: Value, key: string): JsonValue | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(value, key)

  if (descriptor === undefined || !('value' in descriptor) || descriptor.value === undefined) return undefined

  try {
    return toJsonValue(descriptor.value)
  } catch {
    return undefined
  }
}

export function toJsonObject<ValueType>(value: ValueType): JsonObject {
  const parsed = toJsonValue(value)

  if (parsed === null || isJsonArray(parsed) || !isObject(parsed)) throw new TypeError('Value is not a JSON object')

  return parsed
}

type RuntimeNarrow<Value, Target, Fallback = Target> = [Extract<Value, Target>] extends [never]
  ? Value & Fallback
  : Extract<Value, Target>

/** Runtime predicates for values entering an untyped boundary. */
export function isBigInt<Value>(value: Value): value is RuntimeNarrow<Value, bigint> {
  return Predicate.isBigInt(value)
}

export function isBoolean<Value>(value: Value): value is RuntimeNarrow<Value, boolean> {
  return Predicate.isBoolean(value)
}

export function isFunction<Value>(value: Value): value is RuntimeNarrow<Value, globalThis.Function> {
  return Predicate.isFunction(value)
}

export function isNumber<Value>(value: Value): value is RuntimeNarrow<Value, number> {
  return Predicate.isNumber(value)
}

export function isObject<Value>(value: Value): value is Value & object {
  return Predicate.isObjectOrArray(value)
}

export function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return isObject(value) && value !== null && !Array.isArray(value)
}

export function isString<Value>(value: Value): value is RuntimeNarrow<Value, string> {
  return Predicate.isString(value)
}

export function isSymbol<Value>(value: Value): value is RuntimeNarrow<Value, symbol> {
  return Predicate.isSymbol(value)
}

export function isUndefined<Value>(value: Value): value is RuntimeNarrow<Value, undefined> {
  return Predicate.isUndefined(value)
}

/** Return the ECMAScript runtime category after checking every primitive schema. */
export function kindOf<Value>(value: Value): RuntimeTypeName {
  if (isString(value)) return 'string'

  if (isNumber(value)) return 'number'

  if (isBoolean(value)) return 'boolean'

  if (isBigInt(value)) return 'bigint'

  if (isSymbol(value)) return 'symbol'

  if (isUndefined(value)) return 'undefined'

  if (isFunction(value)) return 'function'

  return 'object'
}
