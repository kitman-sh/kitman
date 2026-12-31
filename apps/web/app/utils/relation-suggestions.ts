import { Atom } from '@effect/atom-vue'
import { SimilarMaxTextLength } from '@kitman/core/browser'
import type { RelationSuggestionVerdict } from '@kitman/core'
import * as Reactivity from 'effect/reactivity/Reactivity'
import { innerFamily } from './inner-family'
import { kitmanRuntime, taggedWith, withApi } from './kitman-atoms'
import { taskKeys } from './task-atoms'

export const suggestionKeys = {
  forTask: (taskId: string) => `task:${taskId}:suggestions`
} as const

export const verdictLabels: Record<RelationSuggestionVerdict, string> = {
  duplicate_of: 'Possible duplicate',
  related: 'Related',
  distinct: 'Distinct'
}

export const verdictColors: Record<RelationSuggestionVerdict, 'warning' | 'info' | 'neutral'> = {
  duplicate_of: 'warning',
  related: 'info',
  distinct: 'neutral'
}

/** Joins title and description for `similar({ to: { text } })`, strictly bounded to `SimilarMaxTextLength`. */
export function buildCreateTaskSimilarText(title: string, description: string): string {
  const trimmedTitle = title.trim()
  const trimmedBody = description.trim()

  const joined =
    trimmedTitle.length > 0 && trimmedBody.length > 0
      ? `${trimmedTitle}\n\n${trimmedBody}`
      : trimmedTitle.length > 0
        ? trimmedTitle
        : trimmedBody

  return joined.slice(0, SimilarMaxTextLength)
}

export const taskSuggestionsAtom = Atom.family((workspaceId: string) =>
  innerFamily((taskId: string) =>
    kitmanRuntime
      .atom(withApi(api => api.listTaskRelationSuggestions(workspaceId, taskId)))
      .pipe(taggedWith([suggestionKeys.forTask(taskId), taskKeys.task(taskId), taskKeys.workspace(workspaceId)]))
  )
)

export const acceptTaskSuggestionAtom = kitmanRuntime.fn(
  (input: {
    readonly workspaceId: string
    readonly taskId: string
    readonly candidateTaskId: string
    readonly kind: 'duplicate' | 'related'
    readonly impressionId?: string | undefined
  }) =>
    withApi(api =>
      api.acceptTaskRelationSuggestion(input.workspaceId, input.taskId, input.candidateTaskId, {
        kind: input.kind,
        ...(input.impressionId === undefined ? undefined : { impressionId: input.impressionId })
      })
    ).pipe(
      Reactivity.mutation([
        suggestionKeys.forTask(input.taskId),
        taskKeys.task(input.taskId),
        taskKeys.timeline(input.taskId),
        taskKeys.task(input.candidateTaskId),
        taskKeys.timeline(input.candidateTaskId)
      ])
    )
)

export const dismissTaskSuggestionAtom = kitmanRuntime.fn(
  (input: {
    readonly workspaceId: string
    readonly taskId: string
    readonly candidateTaskId: string
    readonly impressionId?: string | undefined
  }) =>
    withApi(api =>
      api.dismissTaskRelationSuggestion(
        input.workspaceId,
        input.taskId,
        input.candidateTaskId,
        input.impressionId === undefined ? undefined : { impressionId: input.impressionId }
      )
    ).pipe(Reactivity.mutation([suggestionKeys.forTask(input.taskId)]))
)
