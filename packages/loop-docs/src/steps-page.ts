import { loops } from '@kitman-sh/software-engineering'
import {
  cell,
  code,
  decodeNode,
  definitionOf,
  descriptionOf,
  fieldsOf,
  fieldType,
  tagOf,
  typeText,
  type Node
} from './schema-text'
import type { ShippedStep } from './shipped-steps'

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
