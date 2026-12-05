import { declaresInputField, requiresInputField } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import { ApplicationError } from './errors'
import type { Transaction } from './program-journal'
import { deliveredVisibleTask, namedChangeRequests, nonBlank } from './task-out-of-scope'

/**
 * Absent when Kitman cannot tell the Task's criteria; an empty list says the Task has none. Refuses a Run whose Loop
 * requires the list when Kitman cannot give it.
 */
export const withTaskCriteria = (
  tx: Pick<Transaction, 'select'>,
  run: {
    readonly workspaceId: string
    readonly taskId?: string | undefined
    readonly loop: string
    readonly manifest: JsonValue
  },
  input: JsonValue
) =>
  Effect.gen(function* () {
    if (!RuntimeType.isJsonObject(input)) return input

    const { taskCriteria: _, ...requested } = input
    const schema = RuntimeType.isJsonObject(run.manifest) ? run.manifest.input : undefined

    if (!RuntimeType.isJsonObject(schema) || !declaresInputField(schema, 'taskCriteria')) return requested

    const task = yield* deliveredVisibleTask(tx, run, namedChangeRequests(input))

    if (task !== undefined) return { ...requested, taskCriteria: nonBlank(task.criteria) }

    if (requiresInputField(schema, 'taskCriteria'))
      return yield* new ApplicationError(
        'loop_input_invalid',
        `Loop "${run.loop}" requires taskCriteria, which Kitman gives only for a Task of a Team visible to the Workspace, delivered by any ChangeRequest the Input names`
      )

    return requested
  })
