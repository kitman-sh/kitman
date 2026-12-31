import { ask, call, ChangeRequestResult, MergedFinding, note, step, taskCriteria } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import * as SchemaTransformation from 'effect/SchemaTransformation'
import * as Struct from 'effect/Struct'
import { BuildInput, BuildOutput, Built, isNothingToDo, MinorsTask, NothingToDo } from './build-schemas'
import { rebuildRefusal } from './convergence'
import { sameCriteria } from './current-criteria'
import { decisionTable } from './decision-table'
import { ownDeliveryTarget } from './delivery'
import { OutOfScopeFinding } from './out-of-scope'
import { ReviewedScope } from './reviewed-scope'

const takenOverOption = {
  id: 'taken_over',
  label: 'Taken over',
  consequence: 'A person fixes, rebuts or steers it from here.'
} as const

const buildAgainOption = {
  id: 'build_again',
  label: 'Build again',
  action: 'Build again',
  consequence: 'Starts one more Build on this branch, with each of these as a constraint.'
} as const

const markBlockedOption = {
  id: 'mark_blocked',
  label: 'Mark blocked',
  action: 'Mark blocked',
  consequence: 'Fails this Build, recording these as a blocker on its Task, and tells its owner.'
} as const

const standingConstraint = (item: string) => `Settle what an earlier Build left standing: ${item}`

/**
 * A list the journal holds null for: what stands before a rebuild beside what stands after it can pass the 256 KiB of one
 * entry.
 */
const unjournaled = <Item extends Schema.Codec<unknown, unknown>>(item: Item, description: string) => {
  const list = Schema.Array(item)

  return Schema.declare(Schema.is(list), {
    toCodecJson: () =>
      Schema.link<typeof list.Type>()(
        Schema.NullOr(list).annotate({ description: `${description} The journal holds null for it.` }),
        SchemaTransformation.transform({
          decode: (held: typeof list.Type | null) => held ?? [],
          encode: (): typeof list.Type | null => null
        })
      )
  })
}

/** A person takes the ChangeRequest from here. */
export class TakenOver extends Schema.TaggedClass<TakenOver>()('TakenOver', {}) {}

/**
 * Another Build ran on the ChangeRequest; `built` is what it made. `rejudged` when it ran because a person edited the
 * Task's acceptance criteria while the Question waited, so it judged them afresh, given nothing that stood before.
 */
export class Rebuilt extends Schema.TaggedClass<Rebuilt>()('Rebuilt', {
  built: Built,
  rejudged: Schema.optionalKey(Schema.Boolean)
}) {}

/** A rebuild left the branch at its target, so the ChangeRequest has no change left to land; `built` is what it found. */
export class RebuildUnchanged extends Schema.TaggedClass<RebuildUnchanged>()('RebuildUnchanged', {
  built: NothingToDo
}) {}

/** Build was marked blocked on findings that still stand, so the Task waits on its owner. */
export class BuildBlocked extends Schema.TaggedError<BuildBlocked>()('BuildBlocked', {
  message: Schema.String
}) {}

/**
 * Asks what to do about what a Build left standing on its open ChangeRequest: leave it to a person, build again on the
 * same branch, or mark the Build blocked, which records what stands as a blocker on its Task. Full auto builds again
 * while it may, then marks it blocked rather than wait on a Question nobody answers. The calling Loop lists Build in
 * `calls`.
 */
export const standing = step('standing', {
  payload: {
    changeRequest: ChangeRequestResult.annotate({ description: 'The open ChangeRequest.' }),
    unsettled: unjournaled(Schema.String, 'What still stands on it, one line each.'),
    revision: Schema.String.annotate({
      description: "The head the last review read, whose fix a rebuild's first review reviews."
    }),
    findings: Schema.optional(unjournaled(MergedFinding, "That review's open findings, which a rebuild fixes.")),
    outOfScopeFindings: Schema.optional(
      unjournaled(OutOfScopeFinding, "That review's findings kept apart as out of scope.")
    ),
    scope: Schema.optional(ReviewedScope).annotate({
      description: "That review's scope judgement, which a rebuild's first review judges again."
    }),
    blockingCounts: Schema.optional(Schema.Array(Schema.Int)).annotate({
      description: "Each Review round's blocking count, first to last: none builds again when they are not converging."
    }),
    criteria: Schema.optional(Schema.Array(Schema.String)).annotate({
      description:
        "The Task's acceptance criteria the last review judged; left out for a Build without a Task. When the Task has others once the Question is answered, what stands is judged again, not acted on."
    }),
    minorsTask: Schema.optional(MinorsTask).annotate({
      description: 'The follow-up Task the Build filed its minor findings in, which a rebuild names in its report.'
    }),
    again: Schema.Boolean.annotate({
      description:
        'Whether it may build again, unless its Review rounds were not converging; when not, it may be marked blocked instead.'
    }),
    build: Schema.Struct(
      Struct.pick(BuildInput.fields, ['words', 'taskId', 'repoBindingId', 'outcome', 'maxRounds', 'deliversTo'])
    ).annotate({ description: "The Build's own Input, which a rebuild is given too." })
  },
  success: Schema.Union([TakenOver, Rebuilt, RebuildUnchanged]),
  error: BuildBlocked,
  run: ({
    changeRequest,
    unsettled,
    revision,
    findings,
    outOfScopeFindings,
    scope,
    blockingCounts = [],
    criteria,
    minorsTask,
    build,
    ...given
  }) =>
    Effect.gen(function* () {
      const refusal = rebuildRefusal(blockingCounts)
      const again = given.again && refusal === undefined
      const refused = refusal === undefined ? [] : [`Another Build is not offered: ${refusal}.`]

      const answer = yield* ask('unsettled', {
        question: [
          `The ChangeRequest ${changeRequest.url} is open, but these still stand: ${unsettled.join('; ')}. Build will not land it.`,
          ...refused
        ].join(' '),
        body: [
          decisionTable(
            ['#', 'Still standing'],
            unsettled.map((item, index) => [String(index + 1), item])
          )
        ],
        options: [takenOverOption, again ? buildAgainOption : markBlockedOption],
        recommendation: {
          option: 'taken_over',
          why: 'Build stopped with these unsettled, so the next step is a person’s.'
        },
        // Waits: an unattended Run would take it at once even in a gated Team, and finish as partial.
        unanswered: { waits: true },
        unattendedAuto: again ? 'build_again' : 'mark_blocked'
      })

      if (answer === 'taken_over') return new TakenOver()

      const rebuilding = {
        ...(build.words === undefined ? undefined : { words: build.words }),
        ...(build.taskId === undefined ? undefined : { taskId: build.taskId }),
        ...(build.repoBindingId === undefined ? undefined : { repoBindingId: build.repoBindingId }),
        ...(build.outcome === undefined ? undefined : { outcome: build.outcome }),
        ...(build.maxRounds === undefined ? undefined : { maxRounds: build.maxRounds }),
        changeRequestId: changeRequest.id,
        land: false,
        ...(minorsTask === undefined ? undefined : { minorsTask }),
        ...ownDeliveryTarget(build)
      }

      // The Question can wait for hours: what stood was judged on criteria the Task may no longer have.
      const now = criteria === undefined ? undefined : (yield* taskCriteria('criteria')).acceptanceCriteria

      if (criteria !== undefined && now !== undefined && !sameCriteria(criteria, now)) {
        const rejudged = yield* call('rejudge', { id: 'build', input: BuildInput, output: BuildOutput }, rebuilding)

        if (isNothingToDo(rejudged)) return new RebuildUnchanged({ built: { ...rejudged, changeRequest } })

        return new Rebuilt({ built: Struct.omit(rejudged, ['changeRequest', 'landed', 'next']), rejudged: true })
      }

      switch (answer) {
        case 'mark_blocked': {
          if (build.taskId !== undefined)
            yield* note('blocked', {
              kind: 'blocker',
              text: [
                `Build stopped without landing ${changeRequest.url}, marked blocked on what still stands:`,
                '',
                ...unsettled.map(item => `- ${item}`),
                ...(refused.length === 0 ? [] : ['', ...refused])
              ].join('\n')
            })

          return yield* new BuildBlocked({
            message: `The ChangeRequest ${changeRequest.url} is open, and Build was marked blocked on what still stands: ${unsettled.join('; ')}`
          })
        }

        case 'build_again': {
          const rebuilt = yield* call(
            'rebuild',
            { id: 'build', input: BuildInput, output: BuildOutput },
            {
              ...rebuilding,
              // Its first review reviews the fix of what the last review read.
              reviewed: revision,
              ...(findings === undefined ? undefined : { earlier: findings }),
              ...(outOfScopeFindings === undefined || outOfScopeFindings.length === 0
                ? undefined
                : { outOfScopeFindings }),
              ...(scope === undefined ? undefined : { scope }),
              ...(criteria === undefined ? undefined : { judgedCriteria: criteria })
            },
            { constraints: unsettled.map(standingConstraint) }
          )

          if (isNothingToDo(rebuilt)) return new RebuildUnchanged({ built: { ...rebuilt, changeRequest } })

          return new Rebuilt({ built: Struct.omit(rebuilt, ['changeRequest', 'landed', 'next']) })
        }
      }
    })
})
