import { loops } from '@kitman-sh/software-engineering'
import * as Schema from 'effect/Schema'
import type { ShippedStep } from './shipped-steps'

/** The parts of a JSON Schema the page reads; the manifest's schemas are decoded into it once. */
interface Node {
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

const Node: Schema.Codec<Node> = Schema.Struct({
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

const decodeNode = Schema.decodeUnknownSync(Node)

type Definitions = NonNullable<Node['$defs']>

type Field = { readonly name: string; readonly required: boolean; readonly schema: Node }

const definitionOf = (node: Node, defs: Definitions) =>
  node.$ref === undefined ? undefined : defs[node.$ref.split('/').at(-1) ?? '']

/** The tag a tagged struct's `_tag` holds, or none. */
const tagOf = (node: Node) => {
  const values = node.properties?._tag?.enum

  return values?.length === 1 && Schema.is(Schema.String)(values[0]) ? values[0] : undefined
}

const fieldsOf = (node: Node): readonly Field[] => {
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
const typeText = (node: Node, defs: Definitions, nested = false): string => {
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
const fieldType = (field: Field, defs: Definitions) => {
  const type = typeText(field.schema, defs, true)

  return field.required ? type : type.replace(/ \| null$/u, '')
}

const descriptionOf = (node: Node, defs: Definitions): string => {
  if (node.description !== undefined) return node.description
  const definition = definitionOf(node, defs)

  return definition === undefined ? '' : descriptionOf(definition, defs)
}

const cell = (text: string) => text.replaceAll('|', '\\|').replaceAll('\n', ' ')

const code = (text: string) => `\`${cell(text)}\``

const payloadTable = (payload: Node) => {
  const defs = payload.$defs ?? {}
  const fields = fieldsOf(definitionOf(payload, defs) ?? payload)

  if (fields.length === 0) return ['Payload: none.']

  return [
    '| Payload field | Type | Required | Description |',
    '| --- | --- | --- | --- |',
    ...fields.map(
      field =>
        `| ${code(field.name)} | ${code(fieldType(field, defs))} | ${field.required ? 'yes' : 'no'} | ${cell(descriptionOf(field.schema, defs))} |`
    )
  ]
}

/** Each way a result or error Schema can end: a tag with the fields it carries, or a type with no tag. */
const outcomesOf = (schema: Node, kind: 'result' | 'error') => {
  const defs = schema.$defs ?? {}

  if (schema.not !== undefined) return []
  const top = definitionOf(schema, defs) ?? schema
  const members = top.anyOf ?? top.oneOf ?? [top]

  return members.map(member => {
    const resolved = definitionOf(member, defs) ?? member
    const tag = tagOf(resolved)
    const carries = fieldsOf(resolved).map(field => code(`${field.name}${field.required ? '' : '?'}`))

    return tag === undefined
      ? `| (untagged) | ${kind} | ${code(typeText(resolved, defs))} |`
      : `| ${code(tag)} | ${kind} | ${carries.join(', ')} |`
  })
}

const loopTitles = new Map(Object.values(loops).map(loop => [loop.id, loop.title]))

const whereText = (step: ShippedStep) =>
  step.exported === undefined
    ? `Not exported: another Step of [\`${step.module}\`](../../${step.module}) calls it.`
    : `\`${step.exported}\` from \`${step.from}\`, defined in [\`${step.module}\`](../../${step.module}).`

const callersText = (step: ShippedStep) =>
  step.loops.length === 0
    ? 'No shipped Loop calls it.'
    : `Called by ${step.loops.map(loop => loopTitles.get(loop) ?? loop).join(', ')}.`

const stepSection = (step: ShippedStep) => [
  `### \`${step.name}\``,
  '',
  `${whereText(step)} ${callersText(step)}`,
  '',
  ...payloadTable(decodeNode(step.payload)),
  '',
  '| Outcome | Kind | Carries |',
  '| --- | --- | --- |',
  ...outcomesOf(decodeNode(step.success), 'result'),
  ...outcomesOf(decodeNode(step.error), 'error'),
  ''
]

/** The page listing every shipped Step, as `docs/loops/steps.md` holds it. */
export const stepsPage = (steps: readonly ShippedStep[]) =>
  [
    '# Shipped Steps',
    '',
    '<!-- Generated from the Step manifests by `bun packages/loop-docs/scripts/generate-steps-page.ts`; do not edit. -->',
    '',
    "These are the Steps the SDK and the software-engineering Kit define with `step`, as their manifests declare them: each one's payload, the results it ends in and the errors it fails with. A Loop of your own calls any of them, and a fork replaces one with a Layer, as [Forking a Loop](authoring.md#forking-a-loop) shows. Besides the errors listed, each may fail with the errors of the Steps Kitman lends (`StepError`). [Authoring Loops](authoring.md) teaches how a Loop defines and calls Steps.",
    '',
    '## From `@kitman-sh/sdk/loop`',
    '',
    ...steps.filter(step => step.from === '@kitman-sh/sdk/loop').flatMap(stepSection),
    '## From `@kitman-sh/software-engineering`',
    '',
    ...steps.filter(step => step.from === '@kitman-sh/software-engineering').flatMap(stepSection)
  ].join('\n')

/** A Step as `kitman loop fork` lists it: its name, its module and, when it has one, its export. */
const forkStep = (step: ShippedStep) =>
  step.exported === undefined
    ? { name: step.name, from: step.from }
    : { name: step.name, from: step.from, exported: step.exported }

/** What `kitman loop fork` reads to list a shipped Loop's Steps and replace one: the Steps each Loop calls, in outline order. */
export const forkSteps = (byLoop: { readonly [loop: string]: readonly ShippedStep[] }) =>
  `${JSON.stringify(Object.fromEntries(Object.entries(byLoop).map(([loop, steps]) => [loop, steps.map(forkStep)])), null, 2)}\n`
