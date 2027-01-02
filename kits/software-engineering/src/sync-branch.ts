import {
  ask,
  call,
  type CalledLoop,
  type ChildFailed,
  defineLoop,
  runContext,
  type StepFailed,
  syncBaseCleanly
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { decisionTable } from './decision-table'
import settleBranch from './settle-branch'

export const SyncBranchInput = Schema.Struct({
  branch: Schema.String.annotate({
    description: "The Mission's, Milestone's or epic's own branch to bring up to date, which the Run works on."
  }),
  repoBindingId: Schema.optional(Schema.String).annotate({
    description: "The repository it is in; the Team's default repository when left out."
  }),
  base: Schema.optional(Schema.String).annotate({
    description: 'Set by Kitman: the branch it is made from, which the Run merges into it.'
  }),
  lead: Schema.optional(Schema.String).annotate({
    description: "Set by Kitman: the Mission's lead, whom the Run asks about a conflict it cannot settle."
  }),
  syncsBranch: Schema.optional(Schema.Boolean).annotate({
    description:
      'Marks the Loop that works on the branch itself: Kitman puts the Run there beside any other, never force-pushing it.'
  })
})

export const SyncBranchOutput = Schema.Struct({
  status: Schema.Literals(['synced', 'left']).annotate({
    description:
      'synced: the branch has the recent work of the branch it is made from; left: a person was left what Kitman could not settle, and work that starts from the branch waits for them.'
  }),
  reason: Schema.String.annotate({ description: 'Why it ended as it did, in a line.' }),
  base: Schema.optional(Schema.String).annotate({ description: 'The commit it took in.' }),
  unsettled: Schema.optional(Schema.Array(Schema.String)).annotate({
    description: 'What a person was left, so the Run reads partial.'
  })
})

type Output = typeof SyncBranchOutput.Type

/** Asks the lead what to do about a branch Kitman could not sync, or whom the Run acts for when the lead cannot see it. */
const askedAbout = (attempt: number, branch: string, base: string, reason: string, lead: string | undefined) => {
  const question = {
    question: `Kitman could not take ${base} into ${branch}: ${reason}. Work that starts from ${branch} waits until it has the recent work of ${base}. Merge ${base} into it by hand, or fix what is named, and try again.`,
    body: [
      decisionTable(
        ['Field', 'Value'],
        [
          ['Branch', branch],
          ['Base', base],
          ['Reason', reason]
        ]
      )
    ],
    options: [
      {
        id: 'try_again',
        label: 'Try again',
        action: 'Sync again',
        consequence: 'Kitman reads both branches afresh, as after you merged them by hand, and syncs what is left.'
      },
      {
        id: 'leave_it',
        label: 'Leave it to me',
        consequence: 'Kitman stops and does not ask again. Work that starts from the branch waits until you merged it.'
      }
    ],
    recommendation: {
      option: 'try_again',
      why: 'Once the conflict is merged by hand, this lets the waiting work start at once.'
    },
    // Either answer taken for a person would repeat the failure or leave work waiting with nobody told.
    humanOnly: true,
    unanswered: { waits: true }
  } as const

  const unaddressed = ask(`unsettled:${attempt}:unaddressed`, question)

  return lead === undefined
    ? unaddressed
    : ask(`unsettled:${attempt}`, { ...question, to: lead }).pipe(
        Effect.catchTag('StepFailed', refused =>
          refused.code === 'question_addressee_refused' ? unaddressed : Effect.fail(refused)
        )
      )
}

/** Merges `target` into the branch when nothing has to be settled, and pushes it. */
const taken = (name: string, target: string) =>
  syncBaseCleanly(name, { agent: 'implementer', target }).pipe(
    Effect.catchTag('StepFailed', ({ reason }) => Effect.succeed({ status: 'failed' as const, reason }))
  )

const tookIt = <Taken extends Effect.Success<ReturnType<typeof taken>>>(
  outcome: Taken
): outcome is Extract<Taken, { readonly status: 'merged' | 'up_to_date' }> =>
  outcome.status === 'merged' || outcome.status === 'up_to_date'

const unsettledFor = ({ reason }: StepFailed | ChildFailed) =>
  Effect.succeed({ status: 'failed' as const, reason, base: undefined, settledOn: undefined })

/**
 * Takes the branch a Mission's, Milestone's or epic's branch is made from into it. Kitman starts it within the hour of the
 * branch falling behind, whether or not anything works there. A clean merge is pushed to the branch with no agent and no
 * person. One that conflicts, or that the forge refuses to have pushed, goes to `settle-branch`, which settles it
 * elsewhere and lands it checked. The branch it settled on is then merged in too, so the branch has the base's commit
 * also where the forge squashes what it merges or merges no merge commit. A person is asked only when that fails.
 */
const syncBranch = defineLoop({
  id: 'sync-branch',
  version: '1.0.0',
  intent: {
    goal: 'Bring the branch up to date with the branch it is made from, or leave a person what could not be settled.',
    doneWhen: ["The Output's `status` is one of `synced` and `left`, and its `reason` says why the Run ended there."]
  },
  title: 'Sync branch',
  description: "Keeps a Mission's, Milestone's or epic's own branch up to date with the branch it is made from.",
  input: SyncBranchInput,
  output: SyncBranchOutput,
  agents: { implementer: 'implementer' },
  checkout: 'write',
  capabilities: ['agent_work', 'ask', 'call'],
  calls: (): readonly CalledLoop[] => [settleBranch],
  when: [{ event: 'branch.behind', input: { branch: 'branch', repoBindingId: 'repository' } }],
  run: ({ branch, base: given, lead }) =>
    Effect.gen(function* () {
      const { repository } = yield* runContext

      if (repository === undefined) return yield* Effect.die(new Error('Sync branch needs a repository to work in'))

      const base = given ?? repository.defaultBranch
      const synced = yield* taken('sync', base)

      if (tookIt(synced))
        return {
          status: 'synced',
          reason:
            synced.status === 'merged'
              ? `Merged ${base} into ${branch}`
              : `${branch} already has everything on ${base}`,
          ...(synced.base === undefined ? undefined : { base: synced.base })
        } satisfies Output

      for (let attempt = 1; ; attempt++) {
        const settled = yield* call(`settle:${attempt}`, settleBranch, {
          branch,
          base,
          repoBindingId: repository.repoBinding.id
        }).pipe(Effect.catchTags({ StepFailed: unsettledFor, ChildFailed: unsettledFor }))

        const joined = settled.settledOn === undefined ? undefined : yield* taken(`join:${attempt}`, settled.settledOn)

        if (
          settled.status === 'landed' ||
          settled.status === 'nothing' ||
          (settled.status === 'approved' && joined !== undefined && tookIt(joined))
        )
          return {
            status: 'synced',
            reason: settled.reason,
            ...(settled.base === undefined ? undefined : { base: settled.base })
          } satisfies Output

        const reason =
          joined === undefined || tookIt(joined)
            ? settled.reason
            : `${settled.reason}; ${branch} could not take it either: ${joined.reason}`

        const left = (why: string) => ({ status: 'left', reason: why, unsettled: [why] }) satisfies Output

        const asked = yield* askedAbout(attempt, branch, base, reason, lead).pipe(
          Effect.map(answer => ({ answer, unasked: undefined })),
          Effect.catchTag('StepFailed', refused =>
            Effect.succeed({ answer: 'leave_it' as const, unasked: refused.reason })
          )
        )

        switch (asked.answer) {
          case 'leave_it':
            return left(asked.unasked === undefined ? reason : `${reason}; Kitman could ask nobody: ${asked.unasked}`)
          case 'try_again':
            break
        }
      }
    })
})

export default syncBranch
