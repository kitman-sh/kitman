import * as Schema from 'effect/Schema'
import { launchInputSchema } from './run-launch'
import type { JsonObject, JsonValue } from './runtime-type'
import * as RuntimeType from './runtime-type'

/** One field of a Loop's Input or Output, as its JSON Schema describes it. */
export const LoopInputField = Schema.Struct({
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
  /** The field's type in words, such as `string`, `string[]` or `"merge" | "manual"`. */
  type: Schema.String,
  required: Schema.Boolean,
  default: Schema.optionalKey(Schema.Json)
})

export type LoopInputField = typeof LoopInputField.Type

const definitionsOf = (schema: JsonObject) => {
  const defs = schema.$defs ?? schema.definitions

  return RuntimeType.isJsonObject(defs) ? defs : {}
}

const resolved = (schema: JsonValue | undefined, defs: JsonObject): JsonObject => {
  if (!RuntimeType.isJsonObject(schema)) return {}
  const ref = schema.$ref

  if (!RuntimeType.isString(ref) || !ref.startsWith('#/$defs/')) return schema
  const target = defs[ref.slice('#/$defs/'.length)]

  return RuntimeType.isJsonObject(target) ? { ...target, ...schema, $ref: null } : schema
}

const isNull = (schema: JsonObject) => schema.type === 'null'

const typeOf = (property: JsonValue | undefined, defs: JsonObject): string => {
  const schema = resolved(property, defs)
  const members = Array.isArray(schema.anyOf) ? schema.anyOf : undefined

  if (members !== undefined) {
    const types = members.map(member => resolved(member, defs)).filter(member => !isNull(member))

    return [...new Set(types.map(member => typeOf(member, defs)))].join(' | ') || 'null'
  }

  if (Array.isArray(schema.enum)) return schema.enum.map(value => JSON.stringify(value)).join(' | ')

  if (schema.type === 'array') return `${typeOf(schema.items, defs)}[]`

  if (RuntimeType.isString(schema.type)) return schema.type

  return 'any'
}

const descriptionOf = (property: JsonObject, defs: JsonObject): string | undefined => {
  if (RuntimeType.isString(property.description)) return property.description
  const annotations = Array.isArray(property.allOf) ? property.allOf : []

  for (const annotation of annotations) {
    const found = RuntimeType.isJsonObject(annotation) ? descriptionOf(resolved(annotation, defs), defs) : undefined

    if (found !== undefined) return found
  }

  return undefined
}

/** The top-level fields of a Loop Input or Output JSON Schema, in declaration order. */
export const loopInputFields = (schema: JsonObject): readonly LoopInputField[] => {
  const defs = definitionsOf(schema)
  const { properties, required } = launchInputSchema(schema)

  return Object.entries(properties).map(([name, property]) => {
    const field = resolved(property, defs)
    const description = descriptionOf(field, defs)

    return {
      name,
      ...(description === undefined ? undefined : { description }),
      type: typeOf(field, defs),
      required: required.includes(name),
      ...(field.default === undefined ? undefined : { default: field.default })
    }
  })
}
