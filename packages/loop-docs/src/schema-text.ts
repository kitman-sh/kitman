import * as Schema from 'effect/Schema'

/** The parts of a JSON Schema the pages read; a manifest's schemas are decoded into it once. */
export interface Node {
  readonly $ref?: string | undefined
  readonly enum?: readonly Schema.Json[] | undefined
  readonly const?: Schema.Json | undefined
  readonly anyOf?: readonly Node[] | undefined
  readonly oneOf?: readonly Node[] | undefined
  readonly type?: string | undefined
  readonly items?: Node | undefined
  readonly properties?: { readonly [field: string]: Node } | undefined
  readonly required?: readonly string[] | undefined
  readonly additionalProperties?: boolean | Node | undefined
  readonly description?: string | undefined
  readonly format?: string | undefined
  readonly not?: Node | undefined
  readonly $defs?: { readonly [name: string]: Node } | undefined
}

export const Node: Schema.Codec<Node> = Schema.Struct({
  $ref: Schema.optional(Schema.String),
  enum: Schema.optional(Schema.Array(Schema.Json)),
  const: Schema.optional(Schema.Json),
  anyOf: Schema.optional(Schema.Array(Schema.suspend(() => Node))),
  oneOf: Schema.optional(Schema.Array(Schema.suspend(() => Node))),
  type: Schema.optional(Schema.String),
  items: Schema.optional(Schema.suspend(() => Node)),
  properties: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.suspend(() => Node)
    )
  ),
  required: Schema.optional(Schema.Array(Schema.String)),
  additionalProperties: Schema.optional(Schema.Union([Schema.Boolean, Schema.suspend(() => Node)])),
  description: Schema.optional(Schema.String),
  format: Schema.optional(Schema.String),
  not: Schema.optional(Schema.suspend(() => Node)),
  $defs: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.suspend(() => Node)
    )
  )
})

export const decodeNode = Schema.decodeUnknownSync(Node)

export type Definitions = NonNullable<Node['$defs']>

export type Field = { readonly name: string; readonly required: boolean; readonly schema: Node }

export const definitionOf = (node: Node, defs: Definitions) =>
  node.$ref === undefined ? undefined : defs[node.$ref.split('/').at(-1) ?? '']

/** The tag a tagged struct's `_tag` holds, or none. */
export const tagOf = (node: Node) => {
  const values = node.properties?._tag?.enum

  return values?.length === 1 && Schema.is(Schema.String)(values[0]) ? values[0] : undefined
}

export const fieldsOf = (node: Node): readonly Field[] => {
  const required = new Set(node.required ?? [])

  return Object.entries(node.properties ?? {}).flatMap(([name, schema]) =>
    name === '_tag' ? [] : [{ name, required: required.has(name), schema }]
  )
}

const literal = (value: Schema.Json) => JSON.stringify(value).replaceAll('"', "'")

const objectText = (node: Node, defs: Definitions, nested: boolean) => {
  const fields = fieldsOf(node)

  if (fields.length === 0) return node.additionalProperties === undefined ? '{}' : 'Record<string, …>'

  if (nested) return `{ ${fields.map(field => `${field.name}${field.required ? '' : '?'}`).join(', ')} }`

  return `{ ${fields.map(field => `${field.name}${field.required ? '' : '?'}: ${typeText(field.schema, defs, true)}`).join('; ')} }`
}

/** A JSON Schema as a short TypeScript type; an object inside another lists only its field names. */
export const typeText = (node: Node, defs: Definitions, nested = false): string => {
  const definition = definitionOf(node, defs)

  if (definition !== undefined) return tagOf(definition) ?? typeText(definition, defs, nested)

  if (node.enum !== undefined) return node.enum.map(literal).join(' | ')

  if (node.const !== undefined) return literal(node.const)
  const union = node.anyOf ?? node.oneOf ?? []

  if (union.length > 0) return [...new Set(union.map(member => typeText(member, defs, nested)))].join(' | ')

  switch (node.type) {
    case 'string':
    case 'boolean':
    case 'null':
      return node.format === 'function' ? 'function' : node.type
    case 'number':
    case 'integer':
      return 'number'
    case 'array': {
      const item = node.items === undefined ? 'unknown' : typeText(node.items, defs, true)

      return item.includes(' ') ? `(${item})[]` : `${item}[]`
    }

    case 'object':
      return objectText(node, defs, nested)
    default:
      return 'Json'
  }
}

/** An optional field's type without the `null` its JSON Schema allows for leaving it out. */
export const fieldType = (field: Field, defs: Definitions) => {
  const type = typeText(field.schema, defs, true)

  return field.required ? type : type.replace(/ \| null$/u, '')
}

export const descriptionOf = (node: Node, defs: Definitions): string => {
  if (node.description !== undefined) return node.description
  const definition = definitionOf(node, defs)

  return definition === undefined ? '' : descriptionOf(definition, defs)
}

export const cell = (text: string) => text.replaceAll('|', '\\|').replaceAll('\n', ' ')

export const code = (text: string) => `\`${cell(text)}\``
