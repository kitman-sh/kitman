import * as Exit from 'effect/Exit'
import * as JsonSchema from 'effect/JsonSchema'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import type { StandardSchemaV1 } from 'effect/StandardSchema'
import { isJsonObject, isString, type JsonObject, type JsonValue } from './runtime-type'

const Days = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

const DatePattern = /^(\d\d\d\d)-(\d\d)-(\d\d)$/

const TimePattern = /^(\d\d):(\d\d):(\d\d)(?:\.\d+)?(?:([Zz])|([+-])(\d\d):(\d\d))$/

function isRfc3339Date(value: string) {
  const match = DatePattern.exec(value)

  if (match === null) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)

  return month >= 1 && month <= 12 && day >= 1 && day <= (month === 2 && leap ? 29 : (Days[month] ?? 0))
}

function isRfc3339Time(value: string) {
  const match = TimePattern.exec(value)

  if (match === null) return false
  const hour = Number(match[1])
  const minute = Number(match[2])
  const second = Number(match[3])

  if (hour > 23 || minute > 59 || second > 60) return false

  if (match[5] !== undefined && (Number(match[6]) > 23 || Number(match[7]) > 59)) return false

  if (second < 60) return true
  // A leap second is only 23:59:60 in UTC.
  const sign = match[5] === '-' ? -1 : 1
  const utcMinutes = hour * 60 + minute - sign * (Number(match[6] ?? 0) * 60 + Number(match[7] ?? 0))

  return ((utcMinutes % 1440) + 1440) % 1440 === 1439
}

/** An RFC 3339 full date, such as 2027-02-28, that exists in the calendar. */
export const isDate = Schema.makeFilter<string>(isRfc3339Date, {
  expected: 'an RFC 3339 date',
  toJsonSchema: () => ({ format: 'date' })
})

/** An RFC 3339 date-time string with a zone, as JSON Schema's `date-time` format requires. */
export const isDateTime = Schema.makeFilter<string>(
  value => {
    const parts = value.split(/T/i)

    return parts.length === 2 && isRfc3339Date(parts[0] ?? '') && isRfc3339Time(parts[1] ?? '')
  },
  { expected: 'an RFC 3339 date-time', toJsonSchema: () => ({ format: 'date-time' }) }
)

/** A number, or a numeric string read as one, as a query or a JSON body may carry it. */
export const Numeric = Schema.Union([Schema.Finite, Schema.FiniteFromString])

/**
 * A whole `Numeric`. Its JSON Schema is `multipleOf: 1`, which holds for the string a query carries where `isInt`'s
 * `type: integer` would not.
 */
export const isWholeNumber = Schema.makeFilter<number>(Number.isInteger, {
  expected: 'an integer',
  toJsonSchema: () => ({ multipleOf: 1 })
})

/**
 * A type guard that holds only when `input` already is a `schema` value, without properties the schema does not model,
 * as a TypeBox `Check` of a closed object did: no transformation or decoding default applies.
 */
export function guard<S extends Schema.ConstraintDecoder<unknown>>(schema: S): <I>(input: I) => input is I & S['Type'] {
  const cached = guards.get(schema)

  if (cached !== undefined) {
    // SAFETY: the cache is keyed by `schema`, so the guard it holds was built for `S`.
    return cached as <I>(input: I) => input is I & S['Type']
  }

  const decode = Schema.decodeUnknownExit(Schema.toType(schema))

  const created = <I>(input: I): input is I & S['Type'] =>
    Exit.isSuccess(decode(input, { onExcessProperty: 'error' })) ||
    (hasUndefinedProperty(input) && Exit.isSuccess(decode(withoutUndefined(input), { onExcessProperty: 'error' })))

  guards.set(schema, created)

  return created
}

// One guard per schema, so a guard built where it is used costs a lookup after the first call.
const guards = new WeakMap<object, <I>(input: I) => boolean>()

/*
 * TypeBox read a property set to `undefined` as an optional property left out, and JSON never carries one, so a value
 * that fails only through such properties is checked again without them. The retry keeps the passing path free.
 */
function hasUndefinedProperty<Value>(value: Value): boolean {
  if (Array.isArray(value)) return value.some(hasUndefinedProperty)

  if (!Predicate.isObject(value)) return false

  return Object.values(value).some(entry => entry === undefined || hasUndefinedProperty(entry))
}

/**
 * Effect's Standard Schema validator decodes with `errors: "all"` in a fiber, which leaves the fast object parser; a
 * value that passes decodes the same either way, so it is decoded synchronously first and only a failing one goes
 * through `validate` for its issues.
 */
function passingFirst<Output>(
  decode: <Value>(input: Value) => Exit.Exit<Output, unknown>,
  validate: StandardSchemaV1.Props<unknown, Output>['validate']
) {
  return <Value>(value: Value): ReturnType<typeof validate> => {
    const exit = decode(value)

    return Exit.isSuccess(exit) ? { value: exit.value } : validate(value)
  }
}

/** `Schema.toStandardSchemaV1(schema)`, with a passing value decoded synchronously first. */
export function standardSchemaV1<S extends Schema.ConstraintDecoder<unknown>>(schema: S) {
  const validator = Schema.toStandardSchemaV1(schema)

  return Object.assign(validator, {
    '~standard': {
      ...validator['~standard'],
      validate: passingFirst(Schema.decodeUnknownExit(schema), validator['~standard'].validate)
    }
  })
}

function retryingWithoutUndefined<Output>(validate: StandardSchemaV1.Props<unknown, Output>['validate']) {
  return <Value>(value: Value) => {
    const result = validate(value)

    return result instanceof Promise || result.issues === undefined || !hasUndefinedProperty(value)
      ? result
      : validate(withoutUndefined(value))
  }
}

function withoutUndefined<Value>(value: Value): Value {
  if (Array.isArray(value)) {
    // SAFETY: mapping an array yields an array of the same entries' kind.
    return value.map(withoutUndefined) as Value
  }

  if (!Predicate.isObject(value) || Object.getPrototypeOf(value) !== Object.prototype) return value

  // SAFETY: the copy holds the same properties but those set to `undefined`, which read as left out.
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, entry]) => (entry === undefined ? [] : [[key, withoutUndefined(entry)]]))
  ) as Value
}

/** The JSON Schema (draft 2020-12) of `schema`, with objects closed to the properties they model. */
export function jsonSchema(schema: Schema.Top): JsonSchema.JsonSchema {
  return jsonSchemaOf(schema, 'draft-2020-12')
}

/** The JSON Schema of `schema` for `target`, with objects closed to the properties they model. */
function jsonSchemaOf(schema: Schema.Top, target: string): JsonSchema.JsonSchema {
  const document = Schema.toJsonSchemaDocument(schema, { onExcessProperty: 'error' })

  if (target === 'draft-07') {
    const draft07 = JsonSchema.toDocumentDraft07(document)

    return Object.keys(draft07.definitions).length === 0
      ? draft07.schema
      : { ...draft07.schema, definitions: draft07.definitions }
  }

  return Object.keys(document.definitions).length === 0
    ? document.schema
    : { ...document.schema, $defs: document.definitions }
}

/**
 * `value` with every `$defs` entry inside it moved out to `definitions`, and its `#/$defs/` refs pointed at `prefix`. A
 * ref resolves against the whole document, so once a schema that carries its own `$defs` is embedded in a larger one,
 * such as an OpenAPI operation, its refs hold only after the entries sit where `prefix` names. Each schema names its
 * entries on its own, so an entry that would replace a different one under the same name, `known` ones included, moves
 * under a new name.
 */
export function hoistDefinitions(value: JsonValue, prefix: string, known: JsonObject = {}) {
  const definitions = new Map(Object.entries(known))
  const namings = new Map<string, ReadonlyMap<string, string>>()

  const point = (node: JsonValue, names: ReadonlyMap<string, string>): JsonValue => {
    if (Array.isArray(node)) return node.map(entry => point(entry, names))

    if (!isJsonObject(node)) return node
    const ref = node.$ref

    return Object.fromEntries(
      Object.entries(node).map(([key, entry]) => {
        if (key !== '$ref' || !isString(ref) || !ref.startsWith('#/$defs/')) return [key, point(entry, names)]
        const name = ref.slice('#/$defs/'.length)

        return [key, prefix + (names.get(name) ?? name)]
      })
    )
  }

  const naming = (scope: JsonObject) => {
    const key = JSON.stringify(scope)
    const named = namings.get(key)

    if (named !== undefined) return named

    const placed = (names: ReadonlyMap<string, string>) =>
      Object.entries(scope).map(([name, definition]) => [names.get(name) ?? name, point(definition, names)] as const)

    let names: ReadonlyMap<string, string> = new Map(Object.keys(scope).map(name => [name, name]))
    let entries = placed(names)

    const replaces = ([name, definition]: readonly [string, JsonValue]) =>
      definitions.has(name) && JSON.stringify(definitions.get(name)) !== JSON.stringify(definition)

    if (entries.some(replaces)) {
      names = new Map(
        Object.keys(scope).map(name => {
          let suffix = 1

          while (definitions.has(`${name}_${suffix}`)) suffix += 1

          return [name, `${name}_${suffix}`]
        })
      )
      entries = placed(names)
    }

    for (const [name, definition] of entries) if (!definitions.has(name)) definitions.set(name, definition)
    namings.set(key, names)

    return names
  }

  // Inner `$defs` move out first, so the refs left under `#/$defs/` belong to the scope being moved.
  const hoist = (node: JsonValue): JsonValue => {
    if (Array.isArray(node)) return node.map(hoist)

    if (!isJsonObject(node)) return node

    const rest = Object.fromEntries(
      Object.entries(node).flatMap(([key, entry]) => (key === '$defs' ? [] : [[key, hoist(entry)]]))
    )

    const scope = node.$defs

    if (!isJsonObject(scope)) return rest

    return point(rest, naming(Object.fromEntries(Object.entries(scope).map(([name, entry]) => [name, hoist(entry)]))))
  }

  const hoisted = hoist(value)

  return { value: hoisted, definitions: Object.fromEntries(definitions) }
}

/**
 * `value` with null listed in every enum whose `type` allows null. Elysia's OpenAPI folds `anyOf: [enum, null]`
 * into `type: [type, 'null']` and keeps the enum without null, which then refuses null.
 */
export function withNullableEnums(value: JsonObject): JsonObject {
  const node = Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, nullableEnumsIn(entry)]))

  return Array.isArray(node.type) && node.type.includes('null') && Array.isArray(node.enum) && !node.enum.includes(null)
    ? { ...node, enum: [...node.enum, null] }
    : node
}

function nullableEnumsIn(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(nullableEnumsIn)

  return isJsonObject(value) ? withNullableEnums(value) : value
}

/**
 * `schema` as a Standard Schema validator with its JSON Schema, for Elysia routes and their OpenAPI. Validation strips
 * properties the schema does not model; the JSON Schema closes objects, as the TypeBox contracts did. An invalid value
 * answers `status`, 400 as TypeBox routes did, with `refused` in place of the message, which otherwise quotes the
 * value. The validator is a copy, so the shared schema stays as it is.
 */
export function standard<S extends Schema.Top & Schema.ConstraintDecoder<unknown>>(
  schema: S,
  options: {
    readonly refused?: string
    readonly status?: number
    readonly onExcessProperty?: 'ignore' | 'error'
  } = {}
) {
  const parseOptions =
    options.onExcessProperty === undefined ? undefined : { onExcessProperty: options.onExcessProperty }

  const decode = Schema.decodeUnknownExit(schema)

  // SAFETY: annotating with nothing rebuilds the same schema as a new object.
  const validator = Schema.toStandardSchemaV1(
    schema.annotate({}) as S,
    parseOptions === undefined ? undefined : { parseOptions }
  )

  return Object.assign(validator, {
    invalidStatus: options.status ?? 400,
    ...(options.refused === undefined ? undefined : { refused: options.refused }),
    '~standard': {
      ...validator['~standard'],
      validate: retryingWithoutUndefined(
        passingFirst(
          parseOptions === undefined ? decode : value => decode(value, parseOptions),
          validator['~standard'].validate
        )
      ),
      jsonSchema: {
        input: (target: { readonly target: string }) => jsonSchemaOf(schema, target.target),
        output: (target: { readonly target: string }) => jsonSchemaOf(Schema.toType(schema), target.target)
      }
    }
  })
}

/**
 * `schema` as an Elysia response validator: the handler's value encodes to what the wire carries, without properties
 * the schema does not model, and the JSON Schema on both sides is that encoded form.
 */
export function standardResponse<S extends Schema.Top & Schema.ConstraintEncoder<unknown>>(schema: S) {
  const flipped = Schema.flip(schema)
  const validator = Schema.toStandardSchemaV1(flipped)
  const encoded = (options: { readonly target: string }) => jsonSchemaOf(schema, options.target)

  return Object.assign(validator, {
    '~standard': {
      ...validator['~standard'],
      validate: retryingWithoutUndefined(
        passingFirst(Schema.decodeUnknownExit(flipped), validator['~standard'].validate)
      ),
      jsonSchema: { input: encoded, output: encoded }
    }
  })
}
