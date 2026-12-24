import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import type { CatchUp } from '@kitman/core/work-unit'
import { approveChangeRequest } from './activities'
import { step } from './step'
import { scopedName, StepScope } from './steps'
import { syncBase } from './sync'

/** The ChangeRequest had nothing of its target to take in. */
export class Level extends Schema.TaggedClass<Level>()('Level', {
  /** The head it was read at, which is still its head. */
  head: Schema.String
}) {}

/** The target merged in; what is left to approve the head it pushed. */
export class CaughtUp extends Schema.TaggedClass<CaughtUp>()('CaughtUp', {
  /** The head the merge pushed; left out when the Runner did not report what it did to the branch. */
  head: Schema.optionalKey(Schema.String),
  /** The head before the merge, when the Runner reported it. */
  from: Schema.optionalKey(Schema.String),
  /** The approval of `from` was carried to `head`. */
  carried: Schema.Boolean,
  /** The Kitman review that carried the approval to `head`, when `carried`. */
  approval: Schema.optionalKey(Schema.String),
  /**
   * The files a review must read before `head` is approved: those the merge settled or rewrote, and those an earlier
   * catch-up left. Empty and not `carried`: only a review of what changed since the last approved head approves it.
   */
  unreviewed: Schema.Array(Schema.String),
  /** Why the approval was not carried, when it was not and no files are named. */
  why: Schema.optionalKey(Schema.String),
  /** The base sync Step, which an approval of `head` after a review of `unreviewed` names as the one it `carries`. */
  sync: Schema.String
}) {}

/** The target could not be merged in: the merge was aborted, so the branch is as it was. */
export class Conflict extends Schema.TaggedError<Conflict>()('Conflict', {
  files: Schema.NonEmptyArray(Schema.String),
  reason: Schema.String
}) {}

/**
 * What a catch-up merge leaves to approve: nothing new, so the approval carries; only the files it settled or changed
 * after the merge, to review; or a change to the branch's own diff elsewhere, which only a fresh approval covers.
 */
const verdictOf = (
  catchUp: CatchUp
):
  | { readonly kind: 'carry' }
  | { readonly kind: 'review'; readonly files: readonly string[] }
  | { readonly kind: 'changed'; readonly why: string } => {
  if (catchUp.truncated) return { kind: 'changed', why: 'it changed more files than the Runner compares' }
  const files = [...new Set([...catchUp.conflicted, ...catchUp.rewritten])]
  const elsewhere = catchUp.changed.filter(file => !files.includes(file))

  if (elsewhere.length > 0) return { kind: 'changed', why: `the branch's own diff changed in ${elsewhere.join(', ')}` }

  return files.length === 0 ? { kind: 'carry' } : { kind: 'review', files }
}

/**
 * Brings a ChangeRequest level with its target: merges the target in with `syncBase`, `agent` settling any conflict,
 * and carries the approval to the head it pushed when the merge left the branch's own change as it was.
 */
export const level = step('level', {
  payload: {
    changeRequestId: Schema.String.annotate({
      description: 'The ChangeRequest to bring level; the Run works its branch.'
    }),
    head: Schema.String.annotate({ description: "The ChangeRequest's head as last read." }),
    agent: Schema.String.annotate({ description: 'The agent role that settles conflicts.' }),
    target: Schema.optional(Schema.String).annotate({
      description: 'The branch to merge in; the default branch when left out.'
    }),
    unreviewed: Schema.optional(Schema.Array(Schema.String)).annotate({
      description:
        'Files an earlier catch-up left to review: the head they are in was never approved, so no approval is carried.'
    })
  },
  success: Schema.Union([Level, CaughtUp]),
  error: Conflict,
  run: ({ changeRequestId, head, agent, target = 'HEAD', unreviewed = [] }) =>
    Effect.gen(function* () {
      const sync = scopedName(yield* StepScope, 'sync')
      const synced = yield* syncBase('sync', { agent, target })

      if (synced.status === 'conflict') return yield* new Conflict({ files: synced.files, reason: synced.reason })

      if (synced.status === 'up_to_date') return new Level({ head })
      const caught = synced.catchUp

      if (caught === undefined)
        return new CaughtUp({
          carried: false,
          unreviewed: [],
          why: `merging ${target} in changed it: its Runner did not report what it did to the branch`,
          sync
        })

      const verdict = verdictOf(caught)
      const pushed = { head: caught.head, from: caught.from, sync }

      if (verdict.kind === 'changed')
        return new CaughtUp({
          ...pushed,
          carried: false,
          unreviewed: [],
          why: `merging ${target} in changed it: ${verdict.why}`
        })

      const files = [...new Set([...unreviewed, ...(verdict.kind === 'review' ? verdict.files : [])])]

      if (files.length > 0) return new CaughtUp({ ...pushed, carried: false, unreviewed: files })

      const carried = yield* approveChangeRequest('carry', {
        changeRequestId,
        head: caught.head,
        summary: `Merging ${target} in left the branch's own diff as it was approved.`,
        carries: 'sync'
      }).pipe(
        Effect.catchTag('StepFailed', error => Effect.succeed({ approved: false as const, reason: error.reason }))
      )

      return carried.approved
        ? new CaughtUp({ ...pushed, carried: true, approval: carried.reviewId, unreviewed: [] })
        : new CaughtUp({
            ...pushed,
            carried: false,
            unreviewed: [],
            why: `the approval was not carried: ${carried.reason}`
          })
    })
})
