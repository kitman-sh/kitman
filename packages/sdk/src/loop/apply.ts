import * as Schema from 'effect/Schema'
import { agentDeferredNamed, agentWorkAs } from './steps'

const Conflict = Schema.Struct({
  status: Schema.Literal('conflict'),
  /** The files it could not settle; the change was dropped, so the branch is as it was. */
  files: Schema.NonEmptyArray(Schema.String),
  reason: Schema.String
})

const settled = {
  /** The files whose conflicts the agent settled; empty for a clean apply. */
  settled: Schema.Array(Schema.String)
}

/** What the agent answers, once the change conflicts. */
const ApplyAnswer = Schema.Union([Schema.Struct({ status: Schema.Literal('applied'), ...settled }), Conflict])

/**
 * What an `applyChange` did: the change went in as the commit `revision`, the branch already had it (for a revert,
 * never had it) and nothing was committed, or the files it could not settle, with the branch as it was.
 */
export const AppliedChange = Schema.Union([
  Schema.Struct({ status: Schema.Literal('applied'), revision: Schema.String, ...settled }),
  Schema.Struct({ status: Schema.Literal('already') }),
  Conflict
])

export type AppliedChange = typeof AppliedChange.Type

/** An `applyChange` Step's agent Step, named apart so the host hands it no steers or Corrections meant for the work. */
const applyDeferred = (step: string) => agentDeferredNamed(`apply/${step}`)

const prompt = (revert: boolean) => {
  const action = revert ? 'reverted' : 'cherry-picked'

  return [
    `Kitman ${action} a merged ChangeRequest's change onto this branch before you started, outside your sandbox, and it conflicts: the note after this brief names the files. Do not fetch, as this workspace has no credential for the forge, and do not run git commands that write, such as \`git add\`, \`git commit\` or \`git cherry-pick --abort\`: Kitman finishes it itself from your answer.`,
    revert
      ? 'Settle each file the note names so the change comes back out and what this branch did since survives: leave no conflict marker, and for a file one side deleted or git could not mark, leave it as the version you want or delete it.'
      : "Settle each file the note names so the change's intent lands on this branch's code: leave no conflict marker, and for a file one side deleted or git could not mark, leave it as the version you want or delete it.",
    'Run the tests of the files you touched, and answer applied with those files under settled. Kitman then commits the files as you left them.',
    'If you cannot settle a file, answer conflict with the files and why: Kitman then puts the branch back as it was.',
    "Never rebase, reset or force-push: this branch's history only grows."
  ].join('\n\n')
}

/**
 * Applies a merged ChangeRequest's change to the Run's branch, or with `revert` takes it back out, as one commit. The
 * Runner does it outside the agent's sandbox, which cannot write the git directory, from the revision the
 * ChangeRequest merged as: against the target's side of a merge commit, the squash commit, or the commits a rebase
 * replayed, in order. A clean apply starts no agent; on a conflict `agent` settles the files in one short Step, with no
 * steers or Corrections, and the Runner commits them. A ChangeRequest merged by fast-forward, or not yet known merged,
 * fails the Step. Needs `agent_work` and a write checkout.
 */
export const applyChange = (
  name: string,
  options: { readonly agent: string; readonly changeRequestId: string; readonly revert?: boolean }
) =>
  agentWorkAs(applyDeferred, name, {
    agent: options.agent,
    prompt: prompt(options.revert === true),
    output: AppliedChange,
    answer: ApplyAnswer,
    applyChange: {
      changeRequestId: options.changeRequestId,
      ...(options.revert === true ? { revert: true } : undefined)
    }
  })
