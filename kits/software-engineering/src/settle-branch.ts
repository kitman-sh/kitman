import {
  askingNobody,
  call,
  type CalledLoop,
  changeRequest,
  ChangeRequestResult,
  defineLoop,
  mergeChangeRequest,
  mergeQueue,
  pipelineStatus,
  runContext,
  syncBase,
  testsNotRunReasons,
  verify
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { evidenceTable } from './change-request-body'
import conductor from './conductor'

export const SettleBranchInput = Schema.Struct({
  branch: Schema.String.annotate({
    description: 'The branch to bring up to date: the Run starts from it, and its ChangeRequest merges into it.'
  }),
  base: Schema.String.annotate({ description: 'The branch to merge into it, such as the default branch.' }),
  repoBindingId: Schema.optional(Schema.String).annotate({
    description: "The repository both are in; the Team's default repository when left out."
  }),
  settlesBranch: Schema.optional(Schema.Boolean).annotate({
    description:
      'Marks the Loop that settles a branch: Kitman starts the Run from the branch as it is, rather than have it wait until the branch is up to date.'
  })
})

export const SettleBranchOutput = Schema.Struct({
  status: Schema.Literals(['landed', 'approved', 'nothing', 'conflict', 'needs_you']).annotate({
    description:
      'landed: the settled merge is in the branch; approved: its ChangeRequest is approved and green, but the forge would not merge it, as where it only squashes; nothing: the branch had everything; conflict: the agent could not settle some files, and nothing was opened; needs_you: the ChangeRequest with the settled merge was not approved, or did not land.'
  }),
  reason: Schema.String.annotate({ description: 'Why it ended as it did, in a line.' }),
  base: Schema.optional(Schema.String).annotate({ description: 'The commit of `base` it merged.' }),
  files: Schema.optional(Schema.Array(Schema.String)).annotate({
    description: 'The files the agent could not settle, on conflict.'
  }),
  changeRequest: Schema.optional(ChangeRequestResult).annotate({ description: 'The ChangeRequest into the branch.' }),
  settledOn: Schema.optional(Schema.String).annotate({
    description: 'The branch that holds the settled merge, when it landed or was approved.'
  })
})

type Output = typeof SettleBranchOutput.Type

/** Times it has Conductor bring the ChangeRequest to approved and green for a merge the forge then refuses. */
const landingRounds = 5

/**
 * Has Conductor bring the ChangeRequest to approved and green, asking nobody, then merges the head it approved. A merge
 * the forge refuses for now goes back to Conductor, which catches the head up or answers what holds it back. One held
 * back again at the same head is held back for good, as where the forge takes no merge commits. Only Conductor lands
 * through the forge's own merge queue.
 */
const landedBy = (landing: typeof conductor.input.Type) =>
  Effect.gen(function* () {
    const { changeRequestId } = landing
    const queue = yield* mergeQueue('queue', { changeRequestId })

    if (queue.available) {
      const { status, reason } = yield* call('conductor:queue', conductor, landing)

      return status === 'merged'
        ? { status: 'landed' as const, reason }
        : { status: 'needs_you' as const, reason: `Conductor ended ${status}: ${reason}` }
    }

    let before: { readonly head: string; readonly heldBack: boolean } | undefined

    for (let round = 1; ; round++) {
      const { status, reason } = yield* call(`conductor:${round}`, conductor, { ...landing, hold: true })

      if (status === 'merged') return { status: 'landed' as const, reason }

      if (status !== 'ready') return { status: 'needs_you' as const, reason: `Conductor ended ${status}: ${reason}` }

      const { head, approved } = yield* pipelineStatus(`ready:${round}`, { changeRequestId })

      const pushedSince = approved !== undefined && approved !== head && before?.head !== head

      const merge = pushedSince
        ? { status: 'moved' as const }
        : yield* mergeChangeRequest(`merge:${round}`, { changeRequestId, head }).pipe(
            Effect.catchTag('StepFailed', refused =>
              Effect.succeed({ status: 'refused' as const, reason: refused.reason })
            )
          )

      if (merge.status === 'merged') return { status: 'landed' as const, reason }

      const heldBack =
        merge.status === 'refused' || (merge.status === 'conflict' && (merge.reason ?? 'not_ready') === 'not_ready')

      const spent = round === landingRounds

      if (merge.status === 'moved' && spent)
        return { status: 'needs_you' as const, reason: 'its branch moved each time it was approved' }

      if (merge.status !== 'moved' && (spent || (heldBack && before?.heldBack === true && before.head === head)))
        return {
          status: 'approved' as const,
          reason: `the forge refused the merge${merge.reason === undefined ? '' : `: ${merge.reason}`}`
        }

      before = { head, heldBack }
    }
  }).pipe(
    Effect.catchTags({
      StepFailed: ({ reason }) => Effect.succeed({ status: 'needs_you' as const, reason }),
      ChildFailed: ({ reason }) =>
        Effect.succeed({ status: 'needs_you' as const, reason: `Conductor failed: ${reason}` })
    })
  )

/**
 * Settles the conflicts between a branch others work from and the branch it is made from, away from both: on a branch of
 * its own an agent settles them, the repository's checks run on the result, and a ChangeRequest that Conductor has
 * reviewed lands it. It asks nobody: `sync-branch` calls it, and asks once when it cannot.
 */
const settleBranch = defineLoop({
  id: 'settle-branch',
  version: '1.0.0',
  intent: {
    goal: 'Settle the conflicts between a branch and the branch it is made from, and land the checked result, or say why it did not.',
    doneWhen: [
      "The Output's `status` is one of `landed`, `approved`, `nothing`, `conflict` and `needs_you`, and its `reason` says why the Run ended there."
    ]
  },
  title: 'Settle branch',
  description: 'Settles what conflicts between a branch and the branch it is made from, and lands it checked.',
  input: SettleBranchInput,
  output: SettleBranchOutput,
  agents: { implementer: 'implementer' },
  checkout: 'write',
  capabilities: ['agent_work', 'verify', 'change_request', 'read_change_request', 'merge_change_request', 'call'],
  calls: (): readonly CalledLoop[] => [conductor],
  run: ({ branch, base }) =>
    Effect.gen(function* () {
      const { branch: settledOn } = yield* runContext
      const synced = yield* askingNobody(syncBase('sync', { agent: 'implementer', target: base }))

      if (synced.status === 'up_to_date')
        return {
          status: 'nothing',
          reason: `${branch} already has everything on ${base}`,
          ...(synced.base === undefined ? undefined : { base: synced.base })
        } satisfies Output

      if (synced.status === 'conflict')
        return {
          status: 'conflict',
          reason: `${base} conflicts with ${branch} in ${synced.files.join(', ')}: ${synced.reason}`,
          files: synced.files
        } satisfies Output

      const head = yield* verify('verify', {})

      const opened = yield* changeRequest('change-request', {
        title: `Merge ${base} into ${branch}`.slice(0, 240),
        body: [
          `Takes the recent work on \`${base}\` into \`${branch}\`, which work starts from.`,
          synced.settled.length === 0
            ? 'It merged cleanly.'
            : `An agent settled its conflicts in ${synced.settled.map(file => `\`${file}\``).join(', ')}.`,
          'Merged by hand, it needs a merge commit: a squash makes the same conflicts come back.',
          '## Evidence',
          evidenceTable(head)
        ].join('\n\n')
      })

      const notRun = testsNotRunReasons(head)

      const landing = yield* landedBy({
        changeRequestId: opened.id,
        branch,
        merge: true,
        unattended: true,
        offersBackports: false,
        releaseTrigger: 'manual',
        ...(notRun.length === 0 ? undefined : { notRun })
      })

      return {
        status: landing.status,
        reason:
          landing.status === 'landed'
            ? `${opened.url} took ${base} into ${branch}`
            : `${opened.url} takes ${base} into ${branch}, but it did not merge: ${landing.reason}`,
        ...(synced.base === undefined ? undefined : { base: synced.base }),
        changeRequest: opened,
        ...(landing.status === 'needs_you' || settledOn === undefined ? undefined : { settledOn })
      } satisfies Output
    })
})

export default settleBranch
