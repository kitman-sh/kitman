import { RelationSuggestionState, RelationSuggestionVerdict, type SimilarItem } from '@kitman/core'
import { agent, defineLoop, runContext, similar, suggestRelations, type RunContext } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

/** Input for the `dedupe` Loop. */
export const DedupeInput = Schema.Struct({
  taskId: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: 'The Task in Triage to check for possible duplicate or related Tasks.'
  }),
  teamId: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1)).annotate({
      description: "The Task's Team id, used to scope similarity search."
    })
  )
})

export type DedupeInput = typeof DedupeInput.Type

/** One recorded relation suggestion in the `dedupe` Loop output. */
export const DedupeSuggestion = Schema.Struct({
  candidateTaskId: Schema.String.annotate({ description: 'The candidate Task id.' }),
  verdict: Schema.NullOr(RelationSuggestionVerdict).annotate({
    description: 'The stored verdict (`duplicate_of`, `related`, `distinct`), or null if an earlier row was preserved.'
  }),
  reason: Schema.NullOr(Schema.String).annotate({
    description: 'The stored reason for the verdict, or null if an earlier row was preserved.'
  }),
  state: RelationSuggestionState.annotate({
    description: 'The suggestion state after upsert (`open`, `accepted`, or `dismissed`).'
  })
})

/** Output returned by the `dedupe` Loop. */
export const DedupeOutput = Schema.Struct({
  status: Schema.Literals(['suggested', 'no_candidates', 'no_team']).annotate({
    description:
      'Whether suggestions were recorded (`suggested`), none were found (`no_candidates`), or no Team was available (`no_team`).'
  }),
  taskId: Schema.String.annotate({ description: 'The Task id that was judged.' }),
  suggestions: Schema.Array(DedupeSuggestion).annotate({
    description: 'The relation suggestions recorded (or preserved) for the Task.'
  })
})

export type DedupeOutput = typeof DedupeOutput.Type

/**
 * Builds the `dedupe-judge` output schema restricting `candidateTaskId` strictly to the candidate Task ids returned
 * by `similar()`, and `verdict` to `duplicate_of | related | distinct`.
 */
export const dedupeJudgeOutputSchema = (candidates: readonly SimilarItem[]) => {
  const ids = [...new Set(candidates.map(candidate => candidate.id))]

  return Schema.Array(
    Schema.Struct({
      candidateTaskId: Schema.Literals(ids),
      verdict: RelationSuggestionVerdict,
      reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2_000))
    })
  )
}

const contextField = <K extends keyof RunContext>(context: RunContext, key: K): RunContext[K] | undefined =>
  Object.prototype.propertyIsEnumerable.call(context, key) ? context[key] : undefined

const dedupeJudgePrompt = (
  taskId: string,
  candidates: readonly SimilarItem[],
  task: { readonly key?: string | undefined; readonly title?: string | undefined } | undefined
) => {
  const header =
    task?.title === undefined
      ? `Task in Triage: \`${taskId}\``
      : `Task in Triage: \`${task.key ?? taskId}\` (\`${taskId}\`) — ${task.title}`

  return [
    'Compare the Task in Triage below against ONLY the listed candidate Tasks. Return an array of `{ candidateTaskId, verdict, reason }` where `candidateTaskId` is one of the listed candidate ids and `verdict` is `duplicate_of`, `related`, or `distinct`. Give a brief, concrete reason for each entry.',
    header,
    [
      'Candidates:',
      ...candidates.map(candidate => `- id: \`${candidate.id}\` — ${candidate.title} (${candidate.link})`)
    ].join('\n')
  ].join('\n\n')
}

/**
 * Opt-in Loop that runs when a Task is created in Triage or moves into Triage from another category.
 * Finds similar Tasks in the Task's Team, asks `dedupe-judge` (no tools, no write, no network) for verdicts,
 * and records `relation_suggestions` with `source: 'run'` without modifying any Task, relation, or state.
 */
export default defineLoop({
  id: 'dedupe',
  title: 'Dedupe',
  version: '1.0.0',
  description:
    'Judges similar Tasks for a Task entering Triage and records duplicate or related suggestions without changing any Task.',
  input: DedupeInput,
  output: DedupeOutput,
  intent: {
    goal: 'Suggest duplicate or related Tasks for a Task entering Triage without modifying any Task, relation, or state.',
    doneWhen: [
      "The Output's `status` is one of `suggested`, `no_candidates` and `no_team`.",
      'When `status` is not `suggested`, `suggestions` is empty.'
    ]
  },
  agents: { judge: 'dedupe-judge' },
  checkout: 'none',
  when: [
    {
      name: 'created-in-triage',
      event: 'task.created',
      filter: { stateCategory: 'triage' },
      input: { taskId: 'taskId', teamId: 'teamId' },
      optIn: true,
      description: 'Suggests possible duplicate or related Tasks when a new Task is created in Triage.'
    },
    {
      name: 'moved-to-triage',
      event: 'task.state_changed',
      filter: {
        stateCategory: 'triage',
        previousCategory: ['backlog', 'unstarted', 'started', 'completed', 'canceled', 'duplicate']
      },
      input: { taskId: 'taskId', teamId: 'teamId' },
      optIn: true,
      description: 'Suggests possible duplicate or related Tasks when a Task moves into Triage from another category.'
    }
  ],
  capabilities: ['agent_work'],
  run: input =>
    Effect.gen(function* () {
      const context = yield* runContext
      const teamId = input.teamId ?? contextField(context, 'team')?.id

      if (teamId === undefined) {
        return { status: 'no_team' as const, taskId: input.taskId, suggestions: [] }
      }

      const found = yield* similar('similar', {
        scope: { teamId },
        to: { kind: 'task', id: input.taskId },
        kinds: ['task']
      })

      const candidates = found.items.filter(item => item.kind === 'task' && item.id !== input.taskId)

      if (candidates.length === 0) {
        return { status: 'no_candidates' as const, taskId: input.taskId, suggestions: [] }
      }

      const task = contextField(context, 'task')

      const judgements = yield* agent('judge')('judge', {
        prompt: dedupeJudgePrompt(input.taskId, candidates, task?.id === input.taskId ? task : undefined),
        output: dedupeJudgeOutputSchema(candidates)
      })

      const recorded = yield* suggestRelations('suggest-relations', {
        taskId: input.taskId,
        suggestions: judgements
      })

      return { status: 'suggested' as const, taskId: input.taskId, suggestions: recorded.suggestions }
    })
})
