import {
  applyChange,
  type CalledLoop,
  changeRequest,
  defineLoop,
  mergedChangeRequest,
  runContext,
  testsNotRunReasons,
  verify
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import { BackportInput, BackportOutput } from './backport-schemas'
import { evidenceTable } from './change-request-body'
import conductor from './conductor'
import { unlandedOutput } from './conductor-output'
import { conducted } from './landed'

type Output = BackportOutput

/**
 * Applies a merged ChangeRequest's change to another branch and lands it there. The Run starts from `branch`;
 * `applyChange` cherry-picks the change with no agent unless it conflicts, a branch that has it already ends as nothing
 * to do, and the change is verified, opened as a ChangeRequest into `branch` that names the original, and handed to
 * Conductor, which reviews and lands it like any other. Kitman links the ChangeRequest to the original's Tasks. Conductor
 * offers a Backport after each merge for every other live branch of the repository.
 */
const backport = defineLoop({
  id: 'backport',
  version: '1.2.0',
  intent: {
    goal: "Apply the merged ChangeRequest's change to the branch it was asked for and land it there, or say why it did not.",
    doneWhen: [
      "The Output's `status` is one of `not_merged`, `reverted`, `nothing_to_do`, `conflict` and `opened`, and its `reason` says why the Run ended there.",
      'When `status` is `opened`, the Output has `changeRequest` and `landed`.'
    ]
  },
  title: 'Backport',
  description: "Applies a merged ChangeRequest's change to another branch and lands it there.",
  input: BackportInput,
  output: BackportOutput,
  agents: { implementer: 'implementer' },
  checkout: 'write',
  capabilities: ['agent_work', 'read_change_request', 'verify', 'change_request', 'ask', 'call'],
  calls: (): readonly CalledLoop[] => [conductor],
  run: input =>
    Effect.gen(function* () {
      const original = yield* mergedChangeRequest('original', { changeRequestId: input.mergedChangeRequestId })
      const named = { reference: original.reference, url: original.url, title: original.title }

      if (original.status !== 'merged')
        return {
          status: 'not_merged',
          reason: `${original.reference} is ${original.status}, so it has no change to backport`,
          original: named
        } satisfies Output

      if (original.reverted !== undefined)
        return {
          status: 'reverted',
          reason: `${original.reference} was reverted out of ${original.targetBranch} at ${original.reverted.at}, so it is not backported`,
          original: named
        } satisfies Output

      const applied = yield* applyChange('apply', { agent: 'implementer', changeRequestId: original.id })

      // A Run continuing its open ChangeRequest checks out that branch, which has the change from an earlier attempt.
      if (applied.status === 'already' && (yield* runContext).continuing === undefined)
        return {
          status: 'nothing_to_do',
          reason: `${input.branch} already has the change of ${original.url}`,
          original: named
        } satisfies Output

      if (applied.status === 'conflict')
        return {
          status: 'conflict',
          reason: `The change of ${original.url} conflicts with ${input.branch} in ${applied.files.join(', ')}: ${applied.reason}`,
          original: named
        } satisfies Output

      const head = yield* verify('verify', {})

      const opened = yield* changeRequest('change-request', {
        title: `${original.title} (backport to ${input.branch})`.slice(0, 240),
        body: [
          `Backports ${original.url}, ${original.title}, merged into \`${original.targetBranch}\`, to \`${input.branch}\`.`,
          applied.status === 'already'
            ? 'An earlier attempt on this branch applied it.'
            : applied.settled.length === 0
              ? 'It applied cleanly.'
              : `An agent settled its conflicts in ${applied.settled.map(file => `\`${file}\``).join(', ')}.`,
          '## Evidence',
          evidenceTable(head)
        ].join('\n\n')
      })

      const notRun = testsNotRunReasons(head)

      const landed = yield* conducted('conductor', {
        changeRequestId: opened.id,
        branch: input.branch,
        offersBackports: false,
        ...(notRun.length === 0 ? undefined : { notRun }),
        ...(input.merge === undefined ? undefined : { merge: input.merge }),
        ...(input.hold === undefined ? undefined : { hold: input.hold })
      })

      return {
        status: 'opened',
        reason: `${opened.url} backports ${original.url} to ${input.branch}; Conductor ended ${landed.status}: ${landed.reason}`,
        original: named,
        changeRequest: opened,
        landed,
        ...unlandedOutput(landed)
      } satisfies Output
    })
})

export default backport
