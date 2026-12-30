import * as Schema from 'effect/Schema'
import { CatchUp } from '@kitman/core/work-unit'
import { agentWorkAs, syncDeferred } from './steps'

const UpToDate = Schema.Struct({ status: Schema.Literal('up_to_date') })

const Conflict = Schema.Struct({
  status: Schema.Literal('conflict'),
  /** The files it could not settle; the merge was aborted, so the branch is as it was. */
  files: Schema.NonEmptyArray(Schema.String),
  reason: Schema.String
})

const merged = {
  status: Schema.Literal('merged'),
  /** The files whose conflicts the agent settled; empty for a clean merge. */
  settled: Schema.Array(Schema.String)
}

/** What the agent answers. */
const SyncAnswer = Schema.Union([UpToDate, Schema.Struct(merged), Conflict])

const reported = {
  /** The target's commit the Runner merged in, or tried to: the base a review of the branch diffs against. */
  base: Schema.optionalKey(Schema.String),
  /** The commit the Runner left the branch at. */
  head: Schema.optionalKey(Schema.String)
}

/**
 * What a base sync did: nothing to take, a merge that went in, or the files it could not settle. A merge carries the
 * Runner's `catchUp` report of what it did to the branch's own change, when the Runner made one; each carries `base`,
 * the commit the Runner read the target branch at, and `head`, the branch's own after it, when the Runner reports them.
 */
export const BaseSync = Schema.Union([
  Schema.Struct({ ...UpToDate.fields, ...reported }),
  Schema.Struct({ ...merged, catchUp: Schema.optionalKey(CatchUp), ...reported }),
  Schema.Struct({ ...Conflict.fields, ...reported })
])

export type BaseSync = typeof BaseSync.Type

/** What a sync that settles nothing did: `unsettled` says what an agent would have to settle, the branch as it was. */
export const CleanBaseSync = Schema.Union([
  Schema.Struct({ ...UpToDate.fields, ...reported }),
  Schema.Struct({ ...merged, catchUp: Schema.optionalKey(CatchUp), ...reported }),
  Schema.Struct({
    status: Schema.Literal('unsettled'),
    /** The files that conflict; empty when the merge was clean and the repository's `after-merge` command failed. */
    files: Schema.Array(Schema.String),
    reason: Schema.String,
    ...reported
  })
])

export type CleanBaseSync = typeof CleanBaseSync.Type

const afterMerge =
  "One thing comes before any answer of merged, a clean merge included, and stopping above means stopping after it: before you answer merged, run the `after-merge` command the note names, if it names one, and otherwise what the repository's agent instructions (`AGENTS.md` or `CLAUDE.md`, already in your context) name for after merging the target branch, and read the section that line links when it names no command. Regenerate this branch's database migrations on top of the target's when it adds one, and regenerate each generated file whose source the merge changed, such as API contracts, with the command those instructions name. Do not search the repository for these steps: when the instructions name none, there are none. Leave what that changes in the workspace: Kitman commits it."

const prompt = (target: string) =>
  [
    `Kitman merged \`origin/${target}\` into this branch before you started, outside your sandbox, and says what came of it in a note after this brief. Do not fetch, as this workspace has no credential for the forge, and do not run git commands that write, such as \`git add\`, \`git commit\` or \`git merge --abort\`: Kitman finishes the merge itself from your answer.`,
    "Kitman starts you only when the merge conflicts, or when it merged cleanly and the repository's approved `after-merge` command, which Kitman runs after a clean merge, failed. If it was already up to date, change nothing and answer up_to_date. If it merged cleanly, do what the note says the command could not, answer merged with no settled files and stop: do not review or test anything else.",
    "If it conflicts, settle each file the note names so both sides' intent survives: leave no conflict marker, and for a file one side deleted or git could not mark, leave it as the version you want or delete it. Run the tests of the files you touched, and answer merged with those files under settled. Kitman then commits the files as you left them.",
    'If you cannot settle a file, answer conflict with the files and why: Kitman then aborts the whole merge.',
    "Never rebase, reset or force-push: this branch's history only grows."
  ]
    .concat(afterMerge)
    .join('\n\n')

const leavingPrompt = (target: string) =>
  `Kitman tried to merge \`origin/${target}\` into this branch and says what came of it in a note after this brief. Settle nothing and change no file. Answer unsettled, with the files the note names and why, and stop: Kitman then drops the merge, and another Run settles it.`

/**
 * Merges the target branch's head into the Run's branch as `syncBase` does, but only when nothing has to be settled: it
 * starts no agent, and an `unsettled` merge, one that conflicts or whose `after-merge` command failed, is dropped and
 * pushes nothing. For a Run on a branch others work from, whose conflicts are settled elsewhere and checked first.
 */
export const syncBaseCleanly = (name: string, options: { readonly agent: string; readonly target?: string }) =>
  agentWorkAs(syncDeferred, name, {
    agent: options.agent,
    // Read only by the agent a Runner from before `leavesConflicts` starts.
    prompt: leavingPrompt(options.target ?? 'HEAD'),
    output: CleanBaseSync,
    mergeTarget: options.target ?? 'HEAD',
    leavesConflicts: true
  })

/**
 * Merges the target branch's head into the Run's branch, so a review sees what will merge and a conflict is met while
 * it is small. The Runner merges outside the agent's sandbox, which cannot write the git directory. After a clean merge
 * it runs the repository's command `after-merge`, when it has one, with the target commit it merged as its
 * argument, and pushes what that changed after the merge. `agent` starts, in one short Step, only to settle a conflict or
 * to do what a failed `after-merge` could not; it is handed no steers or Corrections, which wait for the next Step that
 * works on the change. The Runner commits the merge only on `merged`, so `conflict` comes back with the branch unchanged.
 * `target` is the branch to merge in; the default branch when left out.
 */
export const syncBase = (name: string, options: { readonly agent: string; readonly target?: string }) =>
  agentWorkAs(syncDeferred, name, {
    agent: options.agent,
    prompt: prompt(options.target ?? 'HEAD'),
    output: BaseSync,
    answer: SyncAnswer,
    mergeTarget: options.target ?? 'HEAD'
  })
