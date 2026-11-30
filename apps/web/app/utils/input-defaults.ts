import { Atom } from '@effect/atom-vue'
import type { LoopInputDefaultEntry, LoopInputDefaults, LoopInputDefaultUpdate } from '@kitman/core'
import { inputSourceWords } from '@kitman/core/browser'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Reactivity from 'effect/reactivity/Reactivity'
import { kitmanRuntime, withApi } from './kitman-atoms'
import { projectsKey } from './projects'
import { launchFormFields, launchFormInput, type LaunchFormField } from './run-launch-form'

/** Which layer's Input Defaults: the Workspace's, a Team's or a Project's. */
export type InputDefaultLayerScope = {
  readonly workspaceId: string
  readonly teamId?: string | undefined
  readonly projectId?: string | undefined
}

const scopeOptions = (scope: InputDefaultLayerScope) => ({
  ...(scope.teamId === undefined ? undefined : { teamId: scope.teamId }),
  ...(scope.projectId === undefined ? undefined : { projectId: scope.projectId })
})

/** The key `inputDefaultsAtom` reads a layer's Input Defaults for a Loop by. */
export const inputDefaultsKey = (scope: InputDefaultLayerScope, loopId: string) =>
  [scope.workspaceId, scope.teamId ?? '', scope.projectId ?? '', loopId].map(encodeURIComponent).join('/')

/** A layer's Input Defaults for a Loop, by `inputDefaultsKey`. */
export const inputDefaultsAtom = Atom.family((key: string) => {
  const [workspaceId = '', teamId = '', projectId = '', loopId = ''] = key.split('/').map(decodeURIComponent)

  return kitmanRuntime.atom(
    withApi(api =>
      api.getLoopInputDefaults(workspaceId, loopId, {
        ...(teamId === '' ? undefined : { teamId }),
        ...(projectId === '' ? undefined : { projectId })
      })
    )
  )
})

/** Changes, or with `clear` clears, a layer's Input Default for a Loop or one of its When Clauses. */
export const setInputDefaultsAtom = kitmanRuntime.fn(
  (
    input: InputDefaultLayerScope & { readonly loopId: string } & (
        | { readonly change: Omit<LoopInputDefaultUpdate, 'teamId' | 'projectId'> }
        | { readonly clear: { readonly when?: string | undefined } }
      )
  ) =>
    withApi(api =>
      'clear' in input
        ? api.clearLoopInputDefaults(input.workspaceId, input.loopId, {
            ...scopeOptions(input),
            ...(input.clear.when === undefined ? undefined : { when: input.clear.when })
          })
        : api.setLoopInputDefaults(input.workspaceId, input.loopId, { ...scopeOptions(input), ...input.change })
    ).pipe(Reactivity.mutation([projectsKey(input.workspaceId)]))
)

/** A form field for one Input field of an entry, with what it inherits and why its own value is refused. */
export type InputDefaultFormField = LaunchFormField & {
  readonly inherited?: string
  readonly problem?: string
}

const shownValue = (value: JsonValue) => (RuntimeType.isString(value) ? value : encodeJsonStringSync(value))

/** The entry's form: each Input field with its description, this layer's value, and the value it inherits and from where. */
export const inputDefaultFormFields = (
  settings: Pick<LoopInputDefaults, 'inputSchema' | 'layer'>,
  entry: LoopInputDefaultEntry
): InputDefaultFormField[] =>
  launchFormFields(settings.inputSchema, entry.values).map(field => {
    const inherited = entry.inherited.find(value => value.field === field.name)
    const problem = entry.problems.find(candidate => candidate.field === field.name)

    return {
      ...field,
      required: false,
      ...(inherited === undefined
        ? undefined
        : {
            inherited: `Inherits ${shownValue(inherited.value)} from ${inherited.layer === settings.layer ? "this layer's default for every Run" : inputSourceWords(inherited)}`
          }),
      ...(problem === undefined ? undefined : { problem: problem.problem })
    }
  })

/** What saving the form changes: the fields it fills, and those this layer set that it left empty. */
export const inputDefaultFormChange = (
  entry: LoopInputDefaultEntry,
  fields: readonly InputDefaultFormField[]
):
  | { readonly ok: true; readonly values: JsonObject; readonly unset: readonly string[] }
  | { readonly ok: false; readonly field: string } => {
  const filled = launchFormInput(fields)

  if (!filled.ok) return filled

  return {
    ok: true,
    values: filled.input,
    unset: Object.keys(entry.values).filter(field => filled.input[field] === undefined)
  }
}

/** Each entry a layer can set: one for every Run of the Loop, and one for each When Clause, marked when invalid. */
export const inputDefaultEntryItems = (settings: LoopInputDefaults) =>
  settings.defaults.map((entry, index) => ({
    label: `${entry.when === undefined ? 'Every Run' : `When ${entry.when} starts it`}${entry.off ? ' (off here)' : ''}${entry.problems.length > 0 ? ' (invalid)' : ''}`,
    value: String(index)
  }))

/** Whether the entry's When Clause starts Runs here, in words, with what stops it. */
export const inputDefaultStartsWords = (entry: LoopInputDefaultEntry) =>
  entry.when === undefined || entry.starts === undefined
    ? undefined
    : entry.starts.on
      ? `${entry.when} starts Runs here`
      : `${entry.when} starts no Runs here: ${entry.starts.why ?? 'it is off'}`

/** Why the current Input schema refuses this layer's defaults, in words; a Run that would take one starts nothing. */
export const inputDefaultProblemWords = (entry: LoopInputDefaultEntry) =>
  entry.problems.map(problem => (problem.field === '' ? problem.problem : `${problem.field}: ${problem.problem}`))
