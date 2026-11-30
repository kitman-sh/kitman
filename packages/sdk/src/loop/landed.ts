import * as Effect from 'effect/Effect'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import * as SchemaTransformation from 'effect/SchemaTransformation'
import { mergeChangeRequest, pipelineStatus, PipelineStatus } from './activities'
import { claim, mergeTurnResource } from './claims'
import type { LoopServices } from './define'
import { green, PipelineCanceled, PipelineFailed, PipelineNotRun } from './green'
import { CaughtUp, Conflict, level } from './level'
import { StepError, step } from './step'
import { waitFor } from './steps'

/** The ChangeRequest merged at `head`, the head it checked; `revision` is the commit the merge left on the target. */
export class Merged extends Schema.TaggedClass<Merged>()('Merged', {
  revision: Schema.String,
  head: Schema.String
}) {}

/** The approval asked for at `head` failed. */
export class Unapproved extends Schema.TaggedError<Unapproved>()('Unapproved', {
  head: Schema.String,
  why: Schema.String
}) {}

/**
 * Nothing merged. `turn`: the turn was left to another Run, or the ChangeRequest merges elsewhere than the `target` or
 * `repository` named. `pending`: the pipeline had no result at the head. `not_ready`: the forge holds the merge back,
 * as for approvals or discussions. `moved`: the head moved past the one it checked, or merged at another. `behind`: the
 * forge refused the merge as behind or conflicting, and `catchUp` was false. `up_to_date`: the forge refused the merge,
 * but the target had nothing to take in. `not_shown`: the forge kept showing a head the catch-up did not push.
 */
export class MergeRefused extends Schema.TaggedError<MergeRefused>()('MergeRefused', {
  reason: Schema.String,
  cause: Schema.Literals(['turn', 'pending', 'not_ready', 'moved', 'behind', 'up_to_date', 'not_shown'])
}) {}

/** What `landed` asks to approve: `head`, after the catch-up `caughtUp` when one pushed it. */
export const LandedApproval = Schema.Struct({
  changeRequestId: Schema.String,
  head: Schema.String,
  target: Schema.String,
  /** The last approved head, as the read of `head` said. */
  approved: Schema.optionalKey(Schema.String),
  /** The files `caughtUp` left to review, as `approved` takes them. */
  unreviewed: Schema.optionalKey(
    Schema.Struct({ files: Schema.Array(Schema.String), caughtUp: Schema.String, sync: Schema.String })
  ),
  caughtUp: Schema.optionalKey(CaughtUp)
})

/** An error `approve` fails with: a lent Step's, or its own, which says why when it has a `why` or a `reason`. */
type ApproveError = { readonly _tag: string; readonly why?: unknown; readonly reason?: unknown }

/** Gets a head approved, as a Kit's `approved` Step does; any error but a lent Step's leaves it unapproved. */
type Approve = (request: typeof LandedApproval.Type) => Effect.Effect<unknown, ApproveError, LoopServices>

/** A function has no JSON, so the journal and the manifest hold null for it, marked as a function. */
const Approve = Schema.declare((value): value is Approve => Predicate.isFunction(value), {
  toCodecJson: () =>
    Schema.link<Approve>()(
      Schema.Null.annotate({
        format: 'function',
        description: "Gets a head approved, as the Kit's `approved` Step does; it fails when the head is not approved."
      }),
      SchemaTransformation.transform({ decode: (): Approve => () => Effect.void, encode: () => null })
    )
})

const isStepError = Schema.is(StepError)

const whyOf = (error: ApproveError) => {
  if (Predicate.isString(error.why)) return error.why

  return Predicate.isString(error.reason) ? error.reason : error._tag
}

/** How many reads may still show a head the catch-up did not push before it gives up on the forge. */
const staleReads = 5

/**
 * Merges a ChangeRequest at a head it checked: green with `green`, then approved with `approve`. It takes the target's
 * turn for the merge; when the forge refuses it as behind or conflicting, it merges the target in with `level`, `agent`
 * settling conflicts, waits for the forge to show the head that pushed, gets that head approved and green, and merges
 * it, all on the same turn. The turn is let go when it ends.
 */
export const landed = step('landed', {
  payload: {
    changeRequestId: Schema.String.annotate({ description: 'The ChangeRequest to merge; the Run works its branch.' }),
    agent: Schema.String.annotate({ description: 'The agent role that settles conflicts merging the target in.' }),
    approve: Approve,
    target: Schema.optional(Schema.String).annotate({
      description: "The branch it merges into, which must be the read's target branch; the read's when left out."
    }),
    repository: Schema.optional(Schema.String).annotate({
      description: "The ChangeRequest's RepoBinding, for the turn, which must be the read's; the read's when left out."
    }),
    read: Schema.optional(PipelineStatus).annotate({
      description: 'A `pipelineStatus` read the caller already made, which it starts from instead of reading again.'
    }),
    catchUp: Schema.optional(Schema.Boolean).annotate({
      description: 'False to fail `MergeRefused` as `behind` when the merge is refused as behind, merging nothing in.'
    })
  },
  success: Merged,
  error: Schema.Union([PipelineFailed, PipelineCanceled, PipelineNotRun, Unapproved, Conflict, MergeRefused]),
  run: ({ changeRequestId, agent, approve, target: named, repository: boundTo, read, catchUp = true }) =>
    Effect.gen(function* () {
      const approving = (request: typeof LandedApproval.Type) =>
        approve(request).pipe(
          Effect.asVoid,
          Effect.mapError((error): Unapproved | StepError =>
            isStepError(error) ? error : new Unapproved({ head: request.head, why: whyOf(error) })
          )
        )

      const greenRead = (from: PipelineStatus) =>
        Effect.flatMap(green({ changeRequestId, read: from }), result =>
          Predicate.isTagged(result, 'Green')
            ? Effect.succeed(result.pipeline)
            : Effect.fail(
                new MergeRefused({ reason: `The pipeline at ${result.head} has no result yet`, cause: 'pending' })
              )
        )

      const first = read ?? (yield* pipelineStatus('pipeline', { changeRequestId }))
      const { target, repository } = yield* destinationOf(changeRequestId, first, named, boundTo)
      const checked = yield* greenRead(first)
      let head = checked.head

      yield* approving({
        changeRequestId,
        head,
        target,
        ...(checked.approved === undefined ? undefined : { approved: checked.approved })
      })

      yield* claim('turn', { resource: mergeTurnResource(repository, target), changeRequestId }).pipe(
        Effect.catchTag('StepFailed', error => Effect.fail(new MergeRefused({ reason: error.reason, cause: 'turn' })))
      )

      for (let round = 1; ; round++) {
        const merged = yield* mergeChangeRequest(round === 1 ? 'merge' : `merge:${round}`, { changeRequestId, head })

        if (merged.status === 'merged') return new Merged({ revision: merged.revision, head })

        if (merged.status === 'moved')
          return yield* new MergeRefused({
            reason: `The head moved to ${merged.head} from ${head}, which it checked`,
            cause: 'moved'
          })

        if (merged.reason === 'not_ready')
          return yield* new MergeRefused({ reason: 'The forge holds the merge back', cause: 'not_ready' })

        if (!catchUp)
          return yield* new MergeRefused({
            reason: `The forge refused the merge of ${head} as behind ${target} or conflicting`,
            cause: 'behind'
          })

        const synced = yield* level({ changeRequestId, head, agent, target })

        if (Predicate.isTagged(synced, 'Level'))
          return yield* new MergeRefused({
            reason: `The forge refused the merge, but ${target} had nothing to merge in`,
            cause: 'up_to_date'
          })

        const showed = yield* showing(round, changeRequestId, { from: head, head: synced.head })

        if ('stale' in showed)
          return yield* new MergeRefused({
            reason:
              synced.head === undefined
                ? `The forge still shows ${showed.stale}, the head from before the catch-up`
                : `The forge still shows ${showed.stale}, not ${synced.head} that the catch-up pushed`,
            cause: 'not_shown'
          })

        const shown = showed.read

        head = shown.head

        yield* approving({
          changeRequestId,
          head,
          target,
          ...(shown.approved === undefined ? undefined : { approved: shown.approved }),
          ...(synced.unreviewed.length === 0 || synced.head === undefined
            ? undefined
            : { unreviewed: { files: synced.unreviewed, caughtUp: synced.head, sync: synced.sync } }),
          caughtUp: synced
        })

        const passed = yield* greenRead(shown)

        if (passed.head !== head)
          return yield* new MergeRefused({
            reason: `The head moved to ${passed.head} from ${head}, which it checked`,
            cause: 'moved'
          })
      }
    })
})

/**
 * Where the ChangeRequest merges, as `read` says: its target branch and RepoBinding, which a `target` or `repository`
 * the caller names must agree with. A read from a Kitman that did not say leaves it to the names.
 */
const destinationOf = (
  changeRequestId: string,
  read: PipelineStatus,
  target: string | undefined,
  repository: string | undefined
) => {
  const disagree = (what: string, named: string | undefined, actual: string | undefined) =>
    named !== undefined && actual !== undefined && named !== actual
      ? `ChangeRequest ${changeRequestId} merges into ${what} ${actual}, not ${named}`
      : undefined

  const disagreement =
    disagree('branch', target, read.targetBranch) ?? disagree('RepoBinding', repository, read.repository)

  if (disagreement !== undefined) return Effect.fail(new MergeRefused({ reason: disagreement, cause: 'turn' }))
  const bound = read.repository ?? repository

  return Effect.succeed({
    target: read.targetBranch ?? target ?? 'HEAD',
    ...(bound === undefined ? undefined : { repository: bound })
  })
}

/**
 * Reads the ChangeRequest once the forge shows the head a catch-up pushed from `from`: `head` when the Runner reported
 * it, else any other. Gives the read, or the head it still showed after the reads it allows.
 */
const showing = (
  round: number,
  changeRequestId: string,
  pushed: { readonly from: string; readonly head: string | undefined }
) =>
  Effect.gen(function* () {
    const suffix = round === 1 ? '' : `:${round}`
    const { head } = pushed
    const shows = (read: PipelineStatus) => (head === undefined ? read.head !== pushed.from : read.head === head)
    const filter = head === undefined ? { changeRequestId } : { changeRequestId, head }

    if (head !== undefined)
      yield* waitFor(`pushed${suffix}`, { event: 'change_request.mergeable', filter, timeout: '5 minutes' }).pipe(
        Effect.catchTag('WaitTimedOut', () => Effect.void)
      )

    let shown = yield* pipelineStatus(`shown${suffix}:1`, { changeRequestId })

    for (let look = 1; !shows(shown); look++) {
      if (look > staleReads) return { stale: shown.head }

      // Only an Event since this read settles it, so the one that ended the last wait does not end this one at once.
      yield* waitFor(`pushed-again${suffix}:${look}`, {
        event: 'change_request.mergeable',
        filter,
        timeout: '1 minute',
        ...(shown.readAt === undefined ? undefined : { since: shown.readAt })
      }).pipe(Effect.catchTag('WaitTimedOut', () => Effect.void))

      shown = yield* pipelineStatus(`shown${suffix}:${look + 1}`, { changeRequestId })
    }

    return { read: shown }
  })
