import * as Schema from 'effect/Schema'
import { LoopInputField, loopInputFields } from './loop-input-fields'
import { InputLayerProjectValue } from './mission-persisted-values'
import { kitmanSuppliedInputFields } from './run-launch'
import type { JsonObject, JsonValue } from './runtime-type'

/** Where an Input Default is set, most specific first. */
export const InputDefaultLayers = [InputLayerProjectValue.literal, 'team', 'workspace'] as const

export type InputDefaultLayer = (typeof InputDefaultLayers)[number]

/** Where a Run's Input field took its value, most specific first. */
export const InputSourceLayers = ['run', ...InputDefaultLayers, 'kit', 'schema'] as const

export type InputSourceLayer = (typeof InputSourceLayers)[number]

/** One Input field of a Run, and the layer its value came from; `when` names the When Clause a default was set for. */
export const InputSource = Schema.Struct({
  field: Schema.String,
  layer: Schema.Literals(InputSourceLayers),
  when: Schema.optionalKey(Schema.String)
})

export type InputSource = typeof InputSource.Type

export const inputSourceLayerWords = {
  run: 'the Run',
  [InputLayerProjectValue.literal]: 'its Mission',
  team: 'its Team',
  workspace: 'the Workspace',
  kit: "the Kit's values",
  schema: "the schema's default"
} as const satisfies Record<InputSourceLayer, string>

/** The words for where a field came from, such as `its Mission, for milestone-done`. */
export const inputSourceWords = (source: Pick<InputSource, 'layer' | 'when'>) =>
  `${inputSourceLayerWords[source.layer]}${source.when === undefined ? '' : `, for ${source.when}`}`

/** One layer's Input Default for a Loop: for every Run of it there, or, with `when`, only those that clause starts. */
export type InputDefaultSet = {
  readonly layer: InputDefaultLayer
  readonly when?: string | undefined
  readonly values: JsonObject
}

/**
 * The sets a When Clause takes once named: a layer with no set of its own under `when` takes the one it keeps under the
 * clause's former name.
 */
export const withFormerWhenClause = <Set extends Pick<InputDefaultSet, 'layer' | 'when'>>(
  sets: readonly Set[],
  when: string | undefined,
  formerly: string | undefined
): readonly Set[] =>
  when === undefined || formerly === undefined
    ? sets
    : sets.flatMap(set =>
        set.when !== formerly
          ? [set]
          : sets.some(own => own.layer === set.layer && own.when === when)
            ? []
            : [{ ...set, when }]
      )

/** A default value a Run took, which admission checks against the Loop's Input schema. */
export type UsedInputDefault = { readonly layer: InputDefaultLayer; readonly field: string; readonly value: JsonValue }

const rank = (set: InputDefaultSet) => InputDefaultLayers.indexOf(set.layer) * 2 + (set.when === undefined ? 1 : 0)

/**
 * A Run's Input, one field at a time: its own, then the Project's default for its When Clause and for the Loop, the
 * Team's, the Workspace's, the Kit's `values`; a field none sets is named as the schema's default when it has one. A
 * field Kitman sets at admission takes none of them.
 */
export const resolveInputDefaults = (input: {
  readonly schema: JsonObject
  readonly own: JsonObject
  /** The When Clause that started the Run; a default for another reaches nothing. */
  readonly when?: string | undefined
  readonly defaults: readonly InputDefaultSet[]
  readonly kitValues?: JsonObject | undefined
}) => {
  const declared = loopInputFields(input.schema)

  const layers = input.defaults
    .filter(set => set.when === undefined || set.when === input.when)
    .toSorted((left, right) => rank(left) - rank(right))

  const fields = [
    ...new Set([
      ...declared.map(field => field.name),
      ...Object.keys(input.own),
      ...layers.flatMap(set => Object.keys(set.values)),
      ...Object.keys(input.kitValues ?? {})
    ])
  ].filter(field => !kitmanSuppliedInputFields.includes(field))

  const resolved: Record<string, JsonValue> = {}
  const sources: InputSource[] = []
  const used: UsedInputDefault[] = []

  for (const field of fields) {
    const own = input.own[field]

    if (own !== undefined) {
      resolved[field] = own
      sources.push({ field, layer: 'run' })
      continue
    }

    const set = layers.find(candidate => candidate.values[field] !== undefined)
    const value = set?.values[field]

    if (set !== undefined && value !== undefined) {
      resolved[field] = value
      sources.push({ field, layer: set.layer, ...(set.when === undefined ? undefined : { when: set.when }) })
      used.push({ layer: set.layer, field, value })
      continue
    }

    const kit = input.kitValues?.[field]

    if (kit !== undefined) {
      resolved[field] = kit
      sources.push({ field, layer: 'kit' })
      continue
    }

    if (declared.some(candidate => candidate.name === field && candidate.default !== undefined))
      sources.push({ field, layer: 'schema' })
  }

  return { input: resolved, sources, used }
}

/** A value a layer inherits for one field from the layers below it. */
export const InheritedInputValue = Schema.Struct({
  field: Schema.String,
  value: Schema.Json,
  layer: Schema.Literals(InputSourceLayers),
  when: Schema.optionalKey(Schema.String)
})

/** One layer's Input Default for the Loop, or, with `when`, for one of its When Clauses, and what it inherits. */
export const LoopInputDefaultEntry = Schema.Struct({
  when: Schema.optionalKey(Schema.String),
  /** This layer's own values. */
  values: Schema.Record(Schema.String, Schema.Json),
  /** Whether this layer turned the When Clause off. */
  off: Schema.Boolean,
  /** Whether the declared When Clause starts Runs here, and, when not, why: this layer, a lower one, or the Team's switch. */
  starts: Schema.optionalKey(Schema.Struct({ on: Schema.Boolean, why: Schema.optionalKey(Schema.String) })),
  /** Why the Loop's current Input schema refuses a value; a Run that would take it starts nothing. */
  problems: Schema.Array(Schema.Struct({ field: Schema.String, problem: Schema.String })),
  inherited: Schema.Array(InheritedInputValue)
})

export type LoopInputDefaultEntry = typeof LoopInputDefaultEntry.Type

/** A layer's Input Defaults for one Loop: its Input fields, its When Clauses, and an entry for each. */
export const LoopInputDefaults = Schema.Struct({
  loop: Schema.String,
  layer: Schema.Literals(InputDefaultLayers),
  teamId: Schema.optionalKey(Schema.String),
  missionId: Schema.optionalKey(Schema.String),
  /** Whether the Loop resolves here; with none, fields and When Clauses are empty. */
  resolved: Schema.Boolean,
  /** The Loop Input's JSON Schema the defaults are checked against, from which a form is drawn. */
  inputSchema: Schema.Record(Schema.String, Schema.Json),
  fields: Schema.Array(LoopInputField),
  when: Schema.Array(
    Schema.Struct({ name: Schema.String, event: Schema.String, description: Schema.optionalKey(Schema.String) })
  ),
  /** The Loop-wide entry first, then each When Clause's. */
  defaults: Schema.Array(LoopInputDefaultEntry)
})

export type LoopInputDefaults = typeof LoopInputDefaults.Type

/**
 * A change to a layer's Input Default for the Loop or one When Clause: `values` sets those fields, `unset` removes
 * these, and `off` turns that clause off or back on; the rest stays as it was.
 */
export const LoopInputDefaultUpdate = Schema.Struct({
  teamId: Schema.optionalKey(Schema.String),
  missionId: Schema.optionalKey(Schema.String),
  when: Schema.optionalKey(Schema.String),
  values: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  unset: Schema.optionalKey(Schema.Array(Schema.String)),
  off: Schema.optionalKey(Schema.Boolean)
})

export type LoopInputDefaultUpdate = typeof LoopInputDefaultUpdate.Type
