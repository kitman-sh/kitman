import * as Schema from 'effect/Schema'
import { decodeJsonStringOption, encodeJsonStringSync } from './json'
import { redactCredentialText } from './redaction'
import * as RuntimeType from './runtime-type'
import type { JsonValue } from './runtime-type'

type Described = { readonly description?: string }

/**
 * What a structured Question's answer is: a closed subset of JSON Schema, stored with the Question. Kitman and the Loop
 * check an answer against it with the same `answerProblem`, so an answer Kitman takes is one the Loop decodes.
 */
export type AnswerSchema =
  | (Described & { readonly type: 'boolean'; readonly const?: boolean })
  | (Described & {
      readonly type: 'string'
      readonly const?: string
      readonly enum?: readonly string[]
      readonly minLength?: number
      readonly maxLength?: number
    })
  | (Described & {
      readonly type: 'integer'
      readonly const?: number
      readonly minimum?: number
      readonly maximum?: number
    })
  | (Described & {
      readonly type: 'array'
      readonly items: AnswerSchema
      readonly minItems?: number
      readonly maxItems?: number
    })
  | (Described & {
      readonly type: 'object'
      readonly properties: { readonly [key: string]: AnswerSchema }
      readonly required: readonly string[]
      readonly additionalProperties: false
    })
  | (Described & { readonly anyOf: readonly AnswerSchema[] })

/** An answer schema as the wire carries it; `decodeAnswerSchema` reads it as one. */
export const AnswerSchemaJson = Schema.Record(Schema.String, Schema.Json)

export type AnswerSchemaJson = (typeof AnswerSchemaJson)['Type']

const description = Schema.optionalKey(Schema.String)

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

const Nested = Schema.suspend((): Schema.Codec<AnswerSchema> => DeclaredAnswerSchema)

const DeclaredAnswerSchema: Schema.Codec<AnswerSchema> = Schema.Union([
  Schema.Struct({ description, type: Schema.Literal('boolean'), const: Schema.optionalKey(Schema.Boolean) }),
  Schema.Struct({
    description,
    type: Schema.Literal('string'),
    const: Schema.optionalKey(Schema.String),
    enum: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMinLength(1))),
    minLength: Schema.optionalKey(Count),
    maxLength: Schema.optionalKey(Count)
  }),
  Schema.Struct({
    description,
    type: Schema.Literal('integer'),
    const: Schema.optionalKey(Schema.Int),
    minimum: Schema.optionalKey(Schema.Int),
    maximum: Schema.optionalKey(Schema.Int)
  }),
  Schema.Struct({
    description,
    type: Schema.Literal('array'),
    items: Nested,
    minItems: Schema.optionalKey(Count),
    maxItems: Schema.optionalKey(Count)
  }),
  Schema.Struct({
    description,
    type: Schema.Literal('object'),
    properties: Schema.Record(Schema.String, Nested),
    required: Schema.Array(Schema.String),
    additionalProperties: Schema.Literal(false)
  }),
  Schema.Struct({ description, anyOf: Schema.Array(Nested).check(Schema.isMinLength(1)) })
])

const decodeDeclared = Schema.decodeUnknownExit(DeclaredAnswerSchema, { onExcessProperty: 'error' })

const inverted = (low: number | undefined, high: number | undefined) =>
  low !== undefined && high !== undefined && low > high

/** Why a declared schema is not one Kitman checks exactly: a bound past its other end, or a required field it lacks. */
const declarationProblem = (schema: AnswerSchema, path: string): string | undefined => {
  if ('anyOf' in schema) {
    for (const [index, form] of schema.anyOf.entries()) {
      const problem = declarationProblem(form, `${path}anyOf[${index}].`)

      if (problem !== undefined) return problem
    }

    return undefined
  }

  switch (schema.type) {
    case 'boolean':
      return undefined
    case 'string':
      return inverted(schema.minLength, schema.maxLength) ? `${path}minLength is past maxLength` : undefined
    case 'integer':
      return inverted(schema.minimum, schema.maximum) ? `${path}minimum is past maximum` : undefined
    case 'array':
      return inverted(schema.minItems, schema.maxItems)
        ? `${path}minItems is past maxItems`
        : declarationProblem(schema.items, `${path}items.`)
    case 'object': {
      const missing = schema.required.find(key => !Object.hasOwn(schema.properties, key))

      if (missing !== undefined) return `${path}required names "${missing}", which is not one of its properties`

      for (const [key, field] of Object.entries(schema.properties)) {
        const problem = declarationProblem(field, `${path}properties.${key}.`)

        if (problem !== undefined) return problem
      }

      return undefined
    }
  }
}

/** A declared answer schema, read as one Kitman checks exactly; a reason when it is not one. */
export const decodeAnswerSchema = (
  declared: AnswerSchemaJson
): { readonly schema: AnswerSchema } | { readonly problem: string } => {
  const decoded = decodeDeclared(declared)

  if (decoded._tag === 'Failure')
    return {
      problem: `The answer schema is not one Kitman supports: boolean, string, integer, array, object with additionalProperties false, or anyOf, each with only their own keywords`
    }

  const problem = declarationProblem(decoded.value, '')

  return problem === undefined ? { schema: decoded.value } : { problem: `The answer schema is invalid: ${problem}` }
}

const shown = (value: JsonValue) => encodeJsonStringSync(value)

/** Why `value` is not an answer `schema` accepts; none when it is. */
const valueProblem = (schema: AnswerSchema, value: JsonValue, path: string): string | undefined => {
  const at = path === '' ? 'The answer' : path

  if ('anyOf' in schema)
    return schema.anyOf.some(form => valueProblem(form, value, path) === undefined)
      ? undefined
      : `${at} is none of the forms it accepts`

  switch (schema.type) {
    case 'boolean':
      if (!RuntimeType.isBoolean(value)) return `${at} must be true or false`

      return schema.const !== undefined && value !== schema.const ? `${at} must be ${schema.const}` : undefined
    case 'string':
      if (!RuntimeType.isString(value)) return `${at} must be a string`

      if (schema.const !== undefined && value !== schema.const) return `${at} must be ${shown(schema.const)}`

      if (schema.enum !== undefined && !schema.enum.includes(value))
        return `${at} must be one of ${schema.enum.map(shown).join(', ')}`

      if (schema.minLength !== undefined && value.length < schema.minLength)
        return `${at} must be at least ${schema.minLength} characters`

      return schema.maxLength !== undefined && value.length > schema.maxLength
        ? `${at} must be at most ${schema.maxLength} characters`
        : undefined
    case 'integer':
      if (!Number.isInteger(value)) return `${at} must be an integer`

      if (schema.const !== undefined && value !== schema.const) return `${at} must be ${schema.const}`

      if (schema.minimum !== undefined && Number(value) < schema.minimum)
        return `${at} must be at least ${schema.minimum}`

      return schema.maximum !== undefined && Number(value) > schema.maximum
        ? `${at} must be at most ${schema.maximum}`
        : undefined
    case 'array': {
      if (!Array.isArray(value)) return `${at} must be an array`

      if (schema.minItems !== undefined && value.length < schema.minItems)
        return `${at} must hold at least ${schema.minItems} item${schema.minItems === 1 ? '' : 's'}`

      if (schema.maxItems !== undefined && value.length > schema.maxItems)
        return `${at} must hold at most ${schema.maxItems} item${schema.maxItems === 1 ? '' : 's'}`

      for (const [index, item] of value.entries()) {
        const problem = valueProblem(schema.items, item, `${path === '' ? '' : path}[${index}]`)

        if (problem !== undefined) return problem
      }

      return undefined
    }

    case 'object': {
      if (!RuntimeType.isJsonObject(value)) return `${at} must be an object`

      const extra = Object.keys(value).find(key => !Object.hasOwn(schema.properties, key))

      if (extra !== undefined) return `${at} must not have "${extra}"`

      const missing = schema.required.find(key => !Object.hasOwn(value, key))

      if (missing !== undefined) return `${at} must have "${missing}"`

      for (const [key, field] of Object.entries(schema.properties)) {
        const given = value[key]

        if (given === undefined) continue

        const problem = valueProblem(field, given, path === '' ? key : `${path}.${key}`)

        if (problem !== undefined) return problem
      }

      return undefined
    }
  }
}

const sketch = (schema: AnswerSchema): string => {
  if ('anyOf' in schema) return schema.anyOf.map(sketch).join(' or ')

  switch (schema.type) {
    case 'boolean':
      return schema.const === undefined ? '<true or false>' : String(schema.const)
    case 'string':
      if (schema.const !== undefined) return shown(schema.const)

      return schema.enum === undefined ? '"<text>"' : schema.enum.map(shown).join(' or ')
    case 'integer':
      return schema.const === undefined ? '<integer>' : String(schema.const)
    case 'array':
      return `[${sketch(schema.items)}, …]`
    case 'object':
      return `{${Object.entries(schema.properties)
        .map(([key, field]) => `${shown(key)}${schema.required.includes(key) ? '' : '?'}:${sketch(field)}`)
        .join(',')}}`
  }
}

/** What a structured Question accepts, in words: its schema's description, else a sketch of the JSON it takes. */
export const answerAccepts = (declared: AnswerSchemaJson) => {
  const read = decodeAnswerSchema(declared)

  if ('problem' in read) return 'JSON its schema accepts'

  const described = read.schema.description?.trim()

  return redactCredentialText(
    described === undefined || described === '' ? `JSON like ${sketch(read.schema)}` : described
  )
}

/** Why `answer`, the JSON text a structured answer is, is refused by `schema`, naming what it accepts; none when it is taken. */
export const answerProblem = (schema: AnswerSchema, answer: string): string | undefined => {
  const decoded = decodeJsonStringOption(answer)

  const problem = decoded._tag === 'None' ? 'The answer is not JSON' : valueProblem(schema, decoded.value, '')

  return problem === undefined ? undefined : redactCredentialText(`${problem}. It accepts ${answerAccepts(schema)}`)
}

/** The value a structured answer holds, when `schema` takes it. */
export const answerValue = (schema: AnswerSchema, answer: string) => {
  const decoded = decodeJsonStringOption(answer)

  return decoded._tag === 'Some' && valueProblem(schema, decoded.value, '') === undefined
    ? { value: decoded.value }
    : undefined
}

const redactedSchema = (schema: AnswerSchema): AnswerSchema => {
  const described =
    schema.description === undefined ? undefined : { description: redactCredentialText(schema.description) }

  if ('anyOf' in schema) return { ...schema, ...described, anyOf: schema.anyOf.map(redactedSchema) }

  switch (schema.type) {
    case 'string':
      return {
        ...schema,
        ...described,
        ...(schema.const === undefined ? undefined : { const: redactCredentialText(schema.const) }),
        ...(schema.enum === undefined ? undefined : { enum: schema.enum.map(redactCredentialText) })
      }
    case 'array':
      return { ...schema, ...described, items: redactedSchema(schema.items) }
    case 'object':
      return {
        ...schema,
        ...described,
        properties: Object.fromEntries(
          Object.entries(schema.properties).map(([key, field]) => [key, redactedSchema(field)])
        )
      }
    default:
      return { ...schema, ...described }
  }
}

/** A stored answer schema as readers see it, its descriptions and fixed strings without credentials. */
export const shownAnswerSchema = (schema: AnswerSchema): AnswerSchemaJson => redactedSchema(schema)

declare const answerType: unique symbol

/** An answer schema that types the answer it takes as `A`; build one with `Answer`. */
export type AnswerSchemaOf<A> = AnswerSchema & { readonly [answerType]?: A }

export type AnswerOf<S> = S extends AnswerSchemaOf<infer A> ? A : never

type OptionalField<A> = { readonly optional: AnswerSchemaOf<A> }

type Field = AnswerSchemaOf<unknown> | OptionalField<unknown>

type FieldsOf<F extends Record<string, Field>> = {
  readonly [K in keyof F as F[K] extends OptionalField<unknown> ? never : K]: AnswerOf<F[K]>
} & {
  readonly [K in keyof F as F[K] extends OptionalField<unknown> ? K : never]?: F[K] extends OptionalField<infer A>
    ? A
    : never
}

type Flat<T> = { [K in keyof T]: T[K] } & {}

const typed = <A>(schema: AnswerSchema): AnswerSchemaOf<A> => schema

/** The answer schemas a structured Question declares, each typing the answer it takes. */
export const Answer = {
  literal: <const V extends string | number | boolean>(value: V): AnswerSchemaOf<V> =>
    typed(
      RuntimeType.isString(value)
        ? { type: 'string', const: value }
        : RuntimeType.isBoolean(value)
          ? { type: 'boolean', const: value }
          : { type: 'integer', const: Number(value) }
    ),
  string: (bounds?: { readonly minLength?: number; readonly maxLength?: number }): AnswerSchemaOf<string> =>
    typed({ type: 'string', ...bounds }),
  integer: (bounds?: { readonly minimum?: number; readonly maximum?: number }): AnswerSchemaOf<number> =>
    typed({ type: 'integer', ...bounds }),
  boolean: (): AnswerSchemaOf<boolean> => typed({ type: 'boolean' }),
  array: <A>(
    items: AnswerSchemaOf<A>,
    bounds?: { readonly minItems?: number; readonly maxItems?: number }
  ): AnswerSchemaOf<readonly A[]> => typed({ type: 'array', items, ...bounds }),
  optional: <A>(field: AnswerSchemaOf<A>): OptionalField<A> => ({ optional: field }),
  struct: <const F extends Record<string, Field>>(fields: F): AnswerSchemaOf<Flat<FieldsOf<F>>> => {
    const entries = Object.entries(fields)

    return typed({
      type: 'object',
      properties: Object.fromEntries(
        entries.map(([key, field]) => [key, 'optional' in field ? field.optional : field])
      ),
      required: entries.flatMap(([key, field]) => ('optional' in field ? [] : [key])),
      additionalProperties: false
    })
  },
  union: <const S extends readonly AnswerSchemaOf<unknown>[]>(...forms: S): AnswerSchemaOf<AnswerOf<S[number]>> =>
    typed({ anyOf: forms }),
  describe: <A>(schema: AnswerSchemaOf<A>, description: string): AnswerSchemaOf<A> => ({ ...schema, description })
}
