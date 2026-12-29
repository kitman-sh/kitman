import {
  askingNobody,
  call,
  type CalledLoop,
  changeRequest,
  ChangeRequestResult,
  defineLoop,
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
  })
})

export const SettleBranchOutput = Schema.Struct({
  status: Schema.Literals(['landed', 'nothing', 'conflict', 'needs_you']).annotate({
    description:
      'landed: the settled merge is in the branch; nothing: the branch had everything; conflict: the agent could not settle some files, and nothing was opened; needs_you: the ChangeRequest with the settled merge did not land.'
  }),
  reason: Schema.String.annotate({ description: 'Why it ended as it did, in a line.' }),
  base: Schema.optional(Schema.String).annotate({ description: 'The commit of `base` it merged.' }),
  files: Schema.optional(Schema.Array(Schema.String)).annotate({
    description: 'The files the agent could not settle, on conflict.'
  }),
  changeRequest: Schema.optional(ChangeRequestResult).annotate({ description: 'The ChangeRequest into the branch.' })
})

type Output = typeof SettleBranchOutput.Type

const landedBy = (name: string, landing: typeof conductor.input.Type) =>
  call(name, conductor, landing).pipe(
    Effect.map(({ status, reason }) => ({
      merged: status === 'merged',
      reason: `Conductor ended ${status}: ${reason}`
    })),
    Effect.catchTag('StepFailed', ({ reason }) =>
      Effect.succeed({ merged: false, reason: `Conductor failed: ${reason}` })
    )
  )

/**
 * Settles the conflicts between a branch others work from and the branch it is made from, away from both: on a branch of
 * its own an agent settles them, the repository's checks run on the result, and a ChangeRequest that Conductor reviews
 * and merges lands it. It asks nobody: `sync-branch` calls it, and asks once when it cannot.
 */
const settleBranch = defineLoop({
  id: 'settle-branch',
  version: '1.0.0',
  intent: {
    goal: 'Settle the conflicts between a branch and the branch it is made from, and land the checked result, or say why it did not.',
    doneWhen: [
      "The Output's `status` is one of `landed`, `nothing`, `conflict` and `needs_you`, and its `reason` says why the Run ended there."
    ]
  },
  title: 'Settle branch',
  description: 'Settles what conflicts between a branch and the branch it is made from, and lands it checked.',
  input: SettleBranchInput,
  output: SettleBranchOutput,
  agents: { implementer: 'implementer' },
  checkout: 'write',
  capabilities: ['agent_work', 'verify', 'change_request', 'call'],
  calls: (): readonly CalledLoop[] => [conductor],
  run: ({ branch, base }) =>
    Effect.gen(function* () {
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
          'Merge it with a merge commit: a squash makes the same conflicts come back at the next sync.',
          '## Evidence',
          evidenceTable(head)
        ].join('\n\n')
      })

      const notRun = testsNotRunReasons(head)

      const landing = yield* landedBy('conductor', {
        changeRequestId: opened.id,
        branch,
        merge: true,
        unattended: true,
        offersBackports: false,
        releaseTrigger: 'manual',
        ...(notRun.length === 0 ? undefined : { notRun })
      })

      return {
        status: landing.merged ? 'landed' : 'needs_you',
        reason: landing.merged
          ? `${opened.url} took ${base} into ${branch}`
          : `${opened.url} takes ${base} into ${branch}, but it did not merge: ${landing.reason}`,
        ...(synced.base === undefined ? undefined : { base: synced.base }),
        changeRequest: opened
      } satisfies Output
    })
})

export default settleBranch
