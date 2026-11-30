import { runActorId, type ActorType } from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { changeRequestReviews, changeRequests, events, runs } from '@kitman/db'
import { and, desc, eq, isNotNull, isNull, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { kitmanApprovalDeduplication, kitmanApprovalIngress } from './kitman-approval'
import type { Transaction } from './program-journal'

/** What Kitman reads of a repository's commits, from its forge, when an Event asks it whether a head is approved. */
export type RevisionHistory = {
  /** The commit `branch` points at; null when there is no such branch. */
  readonly branchHead: (branch: string) => Effect.Effect<string | null, Error>
  /** Whether `ancestor` is `revision` or one of its ancestors. */
  readonly contains: (revision: string, ancestor: string) => Effect.Effect<boolean, Error>
  /** The parents of the commit `revision`, the first parent first. */
  readonly parents: (revision: string) => Effect.Effect<readonly string[], Error>
}

/** The approval Kitman recorded of a ChangeRequest's revision because that revision is approved already. */
export type InheritedApproval = {
  readonly reviewId: string
  readonly workspaceId: string
  readonly teamId: string | null
  readonly changeRequestId: string
  /** The revision it approves: the ChangeRequest's head, unless `head` is false. */
  readonly revision: string
  /** It approves the head; otherwise it approves the last approved revision under it, for a Review of what changed since. */
  readonly head: boolean
  readonly reviewerActorType: ActorType
  readonly reviewerActorId: string
  /** The approval whose reviewer it keeps. */
  readonly carries: string
}

export type Review = typeof changeRequestReviews.$inferSelect

type ChangeRequestRow = typeof changeRequests.$inferSelect

/** An approval Kitman can carry; a person's forge approval names no reviewer. */
export const isKitmanApproval = (review: Review) =>
  review.outcome === 'approved' && review.reviewerActorType !== null && review.reviewerActorId !== null

/** The approval among one head's reviews, newest first, that no later request for changes superseded. */
export const standingApproval = (onHead: readonly Review[]) => {
  const approval = onHead.find(isKitmanApproval)

  if (approval === undefined || approval.reviewerActorType === null || approval.reviewerActorId === null)
    return undefined

  if (onHead.some(review => review.outcome === 'changes_requested' && review.createdAt > approval.createdAt))
    return undefined

  return { ...approval, reviewerActorType: approval.reviewerActorType, reviewerActorId: approval.reviewerActorId }
}

/**
 * The parents of a merge commit as Kitman keeps them: the commit it merged onto, and `head`, the ChangeRequest's head
 * that merged. None for a squash, a rebase or a fast-forward, whose revision does not join `head` to its target.
 */
export const mergeParents = (parents: readonly string[] | undefined, head: string | undefined) => {
  const [onto, merged] = parents ?? []

  return parents?.length === 2 &&
    onto !== undefined &&
    head !== undefined &&
    merged?.toLowerCase() === head.toLowerCase()
    ? { mergedOnto: onto.toLowerCase(), mergedHead: merged.toLowerCase() }
    : undefined
}

/** How many commits down a branch's first parents Kitman walks for an approved revision. */
const walkLimit = 200

/**
 * How many breaks, each a run of commits that carry nothing, a walk for the last approved revision under a head
 * passes.
 */
const breakLimit = 3

/** How many commits that carry nothing a walk crosses, as each costs forge reads. */
const crossLimit = 8

/** The ChangeRequest an approved revision is recorded on, and the branch it delivers to. */
type Delivery = Pick<ChangeRequestRow, 'workspaceId' | 'repoBindingId' | 'targetBranch'>

/**
 * The standing Kitman approval of `revision` on a ChangeRequest of the repository into the same branch, which reviewed
 * it against that branch, and whether, with none standing, someone requested changes on it there.
 */
const reviewAt = (db: Transaction, delivery: Delivery, revision: string, ignored: string) =>
  Effect.map(
    db
      .select({ review: changeRequestReviews })
      .from(changeRequestReviews)
      .innerJoin(changeRequests, eq(changeRequests.id, changeRequestReviews.changeRequestId))
      .where(
        and(
          eq(changeRequestReviews.workspaceId, delivery.workspaceId),
          eq(changeRequestReviews.headCommitSha, revision),
          eq(changeRequests.workspaceId, delivery.workspaceId),
          eq(changeRequests.repoBindingId, delivery.repoBindingId),
          eq(changeRequests.targetBranch, delivery.targetBranch)
        )
      )
      .orderBy(desc(changeRequestReviews.createdAt), desc(changeRequestReviews.id)),
    rows => {
      const reviews = rows.map(row => row.review).filter(review => review.id !== ignored)
      const standing = standingApproval(reviews)

      return {
        standing,
        rejected: standing === undefined && reviews.some(review => review.outcome === 'changes_requested')
      }
    }
  )

/** The repository's merged ChangeRequests that merged as `revision`, or whose head that merged is `revision`. */
const mergesAt = (db: Transaction, delivery: Delivery, revision: string) =>
  db
    .select()
    .from(changeRequests)
    .where(
      and(
        eq(changeRequests.workspaceId, delivery.workspaceId),
        eq(changeRequests.repoBindingId, delivery.repoBindingId),
        eq(changeRequests.status, 'merged'),
        or(eq(changeRequests.mergeRevision, revision), eq(changeRequests.mergedHead, revision))
      )
    )
    .limit(20)

/**
 * The parents of `merge`'s merge revision, read from the forge and kept the first time a walk needs them, so a merge
 * whose parents no Event recorded, or whose read timed out, still carries.
 */
const parentsOf = (db: Transaction, merge: ChangeRequestRow, history: RevisionHistory) =>
  Effect.gen(function* () {
    if (merge.mergedOnto !== null && merge.mergedHead !== null)
      return { mergedOnto: merge.mergedOnto, mergedHead: merge.mergedHead }
    const revision = merge.mergeRevision

    if (revision === null) return undefined
    const parents = yield* history.parents(revision).pipe(Effect.orElseSucceed(() => undefined))
    const read = mergeParents(parents, merge.providerMetadataJson.headCommitSha)

    if (read === undefined) return undefined

    yield* db
      .update(changeRequests)
      .set({
        mergedOnto: sql<string>`coalesce(${changeRequests.mergedOnto}, ${read.mergedOnto})`,
        mergedHead: sql<string>`coalesce(${changeRequests.mergedHead}, ${read.mergedHead})`
      })
      .where(eq(changeRequests.id, merge.id))

    return read
  })

/** The standing approval of the head `merge` merged at, on that ChangeRequest alone. */
const approvalMerged = (db: Transaction, merge: ChangeRequestRow, mergedHead: string) =>
  Effect.map(
    db
      .select()
      .from(changeRequestReviews)
      .where(
        and(eq(changeRequestReviews.changeRequestId, merge.id), eq(changeRequestReviews.headCommitSha, mergedHead))
      )
      .orderBy(desc(changeRequestReviews.createdAt), desc(changeRequestReviews.id)),
    standingApproval
  )

type Walked = {
  /** The approvals the head carries, from the head down, when it is an approved revision. */
  readonly approved?: readonly Review[]
  /** The last approved revision under a head that is none, and the approvals it carries. */
  readonly since?: { readonly revision: string; readonly carried: readonly Review[] }
}

/**
 * Walks the first parents down from `head`. A revision with a standing approval into the branch the ChangeRequest
 * delivers to ends the walk approved; so does one already in that branch, as a revision delivered there or the merge
 * or head of a ChangeRequest merged there. The merge revision of a ChangeRequest approved at the head that merged
 * carries that approval down to the commit it merged onto. Anything else breaks the run of approvals: a push, a
 * squash, a rebase, a merge of an unapproved head, or a revision someone requested changes on. The head is approved
 * when nothing broke; otherwise, with `since`, the walk goes on to the last approved revision under the lowest break,
 * passing `breakLimit` breaks and `crossLimit` commits that carry nothing at most.
 */
const walk = (
  db: Transaction,
  delivery: Delivery,
  head: string,
  history: RevisionHistory,
  options: { readonly since: boolean; readonly ignored: string }
) =>
  Effect.gen(function* () {
    let targetHead: string | null | undefined

    const delivered = (revision: string) =>
      Effect.gen(function* () {
        targetHead ??= (yield* history.branchHead(delivery.targetBranch))?.toLowerCase() ?? null

        return targetHead !== null && (yield* history.contains(targetHead, revision))
      })

    let carried: Review[] = []
    let top = head
    let broken = false
    let breaks = 0
    let breaking = false
    let crossed = 0

    const ended = (approved: boolean): Walked => {
      if (!approved || carried.length === 0) return {}

      return broken ? { since: { revision: top, carried } } : { approved: carried }
    }

    let at: string | undefined = head

    for (let step = 0; step < walkLimit && at !== undefined; step++) {
      const revision: string = at
      const merges = yield* mergesAt(db, delivery, revision)

      if (step > 0 && merges.some(merge => merge.targetBranch === delivery.targetBranch))
        return ended(yield* delivered(revision))
      const { standing, rejected } = yield* reviewAt(db, delivery, revision, options.ignored)

      if (standing !== undefined) {
        carried.push(standing)

        return ended(true)
      }

      let parents: { readonly mergedOnto: string; readonly mergedHead: string } | undefined
      let approval: Review | undefined

      // A fast-forward can record the same revision for another ChangeRequest; the one whose head it joins carries.
      for (const merge of merges) {
        if (merge.mergeRevision !== revision) continue
        const joined = yield* parentsOf(db, merge, history)

        if (joined === undefined) continue
        parents = joined
        approval = rejected ? undefined : yield* approvalMerged(db, merge, joined.mergedHead)

        if (approval !== undefined || rejected) break
      }

      if (approval !== undefined && parents !== undefined) {
        carried.push(approval)
        breaking = false
        at = parents.mergedOnto
        continue
      }

      if (step > 0 && (yield* delivered(revision))) return ended(true)

      if (!breaking) {
        if (!options.since || breaks === breakLimit) return {}
        breaks++
        breaking = true
      }

      if (crossed === crossLimit) return {}
      crossed++

      broken = true
      carried = []
      at = parents?.mergedOnto ?? (yield* history.parents(revision))[0]?.toLowerCase()
      top = at ?? head
    }

    return ended(at !== undefined && (yield* delivered(at)))
  })

/**
 * Whether `review` approves independently of whoever wrote `changeRequest`: a person's who did not open it, or a Run's
 * that neither opened it nor pushed to its branch.
 */
const independent = (db: Transaction, changeRequest: ChangeRequestRow, review: Review) =>
  Effect.gen(function* () {
    if (review.reviewerActorId === null) return false

    if (
      review.reviewerActorType === changeRequest.createdByActorType &&
      review.reviewerActorId === changeRequest.createdByActorId
    )
      return false

    if (review.reviewerActorType === 'human') return true

    if (review.reviewerActorType !== 'agent' || !review.reviewerActorId.startsWith(runActorId(''))) return false

    const [reviewer] = yield* db
      .select({ repoBindingId: runs.repoBindingId, branch: runs.branch })
      .from(runs)
      .where(eq(runs.id, review.reviewerActorId.slice(runActorId('').length)))
      .limit(1)

    return (
      reviewer !== undefined &&
      (reviewer.repoBindingId !== changeRequest.repoBindingId || reviewer.branch !== changeRequest.sourceBranch)
    )
  })

/**
 * Whether a ChangeRequest of the repository merged into the branch `changeRequest` delivers, so the walk may look past
 * a break.
 */
const collects = (db: Transaction, changeRequest: ChangeRequestRow) =>
  Effect.map(
    db
      .select({ id: changeRequests.id })
      .from(changeRequests)
      .where(
        and(
          eq(changeRequests.workspaceId, changeRequest.workspaceId),
          eq(changeRequests.repoBindingId, changeRequest.repoBindingId),
          eq(changeRequests.targetBranch, changeRequest.sourceBranch),
          eq(changeRequests.status, 'merged')
        )
      )
      .limit(1),
    rows => rows.length > 0
  )

const inheritedId = (changeRequestId: string, revision: string) => `inherited:${changeRequestId}:${revision}`

/**
 * Records Kitman's approval of `revision` by the reviewer of the first approval it carries, from the head down, that is
 * independent of the ChangeRequest; nothing when none is. Recorded once per revision, so a request for changes on it
 * since supersedes it for good; while it stands, it is given again, so its Event is sent again after a failed send.
 */
const recordInherited = (
  db: Transaction,
  changeRequest: ChangeRequestRow,
  revision: string,
  head: boolean,
  carried: readonly Review[]
) =>
  Effect.gen(function* () {
    let reviewer: Review | undefined

    for (const approval of carried)
      if (reviewer === undefined && (yield* independent(db, changeRequest, approval))) reviewer = approval

    if (reviewer?.reviewerActorType === null || reviewer?.reviewerActorType === undefined) return undefined
    const reviewId = inheritedId(changeRequest.id, revision)
    const now = yield* currentDate
    const named = carried.map(approval => `approval ${approval.id} of ${approval.headCommitSha}`).join(', ')

    yield* db
      .insert(changeRequestReviews)
      .values({
        id: reviewId,
        workspaceId: changeRequest.workspaceId,
        teamId: changeRequest.teamId,
        changeRequestId: changeRequest.id,
        reviewerActorType: reviewer.reviewerActorType,
        reviewerActorId: reviewer.reviewerActorId,
        outcome: 'approved',
        headCommitSha: revision,
        summary: `${revision} is an approved revision: it carries ${named}.`.slice(0, 4_000),
        providerActionRefsJson: [],
        createdAt: now,
        updatedAt: now
      })
      .onConflictDoNothing()

    const onRevision = yield* db
      .select()
      .from(changeRequestReviews)
      .where(
        and(
          eq(changeRequestReviews.changeRequestId, changeRequest.id),
          eq(changeRequestReviews.headCommitSha, revision)
        )
      )
      .orderBy(desc(changeRequestReviews.createdAt), desc(changeRequestReviews.id))

    const recorded = standingApproval(onRevision)

    if (recorded?.id !== reviewId) return undefined

    return {
      reviewId,
      workspaceId: changeRequest.workspaceId,
      teamId: changeRequest.teamId,
      changeRequestId: changeRequest.id,
      revision,
      head,
      reviewerActorType: recorded.reviewerActorType,
      reviewerActorId: recorded.reviewerActorId,
      carries: reviewer.id
    } satisfies InheritedApproval
  })

/**
 * For an open ChangeRequest at `head` with no standing approval there but Kitman's own: records Kitman's approval of
 * `head` when it is an approved revision. When it is not, and nothing on the ChangeRequest stands approved, records the
 * approval of the last approved revision under `head`, so a Review reads only what changed since.
 */
export const inheritApproval = (
  db: Transaction,
  input: { readonly workspaceId: string; readonly changeRequestId: string; readonly head: string },
  history: RevisionHistory
) =>
  Effect.gen(function* () {
    const head = input.head.toLowerCase()

    const [changeRequest] = yield* db
      .select()
      .from(changeRequests)
      .where(and(eq(changeRequests.id, input.changeRequestId), eq(changeRequests.workspaceId, input.workspaceId)))
      .limit(1)

    if (changeRequest === undefined || changeRequest.status !== 'open') return undefined

    const reviews = yield* db
      .select()
      .from(changeRequestReviews)
      .where(eq(changeRequestReviews.changeRequestId, changeRequest.id))
      .orderBy(desc(changeRequestReviews.createdAt), desc(changeRequestReviews.id))

    const standingAt = (revision: string | null) =>
      standingApproval(reviews.filter(review => review.headCommitSha === revision))

    const atHead = standingAt(head)
    const own = inheritedId(changeRequest.id, head)

    if (atHead !== undefined && atHead.id !== own) return undefined

    const since =
      atHead === undefined &&
      !reviews.some(review => standingAt(review.headCommitSha) !== undefined) &&
      (yield* collects(db, changeRequest))

    const looked = (walkedHead: string | null) =>
      db
        .update(changeRequests)
        .set({ walkedHead, updatedAt: sql`${changeRequests.updatedAt}` })
        .where(eq(changeRequests.id, changeRequest.id))

    // Looked at before the walk, so one the timeout cuts off is left to a Review; a forge that failed is asked again.
    yield* looked(head)
    const before = changeRequest.walkedHead === head ? null : changeRequest.walkedHead

    return yield* Effect.gen(function* () {
      // Kitman's own approval of the head stands for what the walk finds, not as a part of it.
      const walked = yield* walk(db, changeRequest, head, history, { since, ignored: own })

      return walked.approved !== undefined
        ? yield* recordInherited(db, changeRequest, head, true, walked.approved)
        : walked.since !== undefined
          ? yield* recordInherited(db, changeRequest, walked.since.revision, false, walked.since.carried)
          : undefined
    }).pipe(
      Effect.tapError(() =>
        db
          .update(changeRequests)
          .set({ walkedHead: before, updatedAt: sql`${changeRequests.updatedAt}` })
          .where(and(eq(changeRequests.id, changeRequest.id), eq(changeRequests.walkedHead, head)))
      )
    )
  })

/**
 * Once Kitman records the revision `merged` merged as, has it look again at each open ChangeRequest from the branch it
 * merged into at that head's next Event, as a head above the merge may have been looked at before it was recorded.
 */
export const forgetWalked = (db: Transaction, merged: ChangeRequestRow) =>
  Effect.gen(function* () {
    if (merged.status !== 'merged' || merged.mergeRevision === null) return

    yield* db
      .update(changeRequests)
      .set({ walkedHead: null, updatedAt: sql`${changeRequests.updatedAt}` })
      .where(
        and(
          eq(changeRequests.workspaceId, merged.workspaceId),
          eq(changeRequests.repoBindingId, merged.repoBindingId),
          eq(changeRequests.sourceBranch, merged.targetBranch),
          eq(changeRequests.status, 'open'),
          isNotNull(changeRequests.walkedHead)
        )
      )
  })

/**
 * Whether Kitman's approval of `head` stands on the ChangeRequest with no `change_request.approval` Event of it,
 * as a call cut off between the two leaves it, so an Event of that head again finds the approval and sends it.
 */
export const unannounced = (
  db: Transaction,
  input: { readonly workspaceId: string; readonly changeRequestId: string; readonly head: string }
) =>
  Effect.gen(function* () {
    const head = input.head.toLowerCase()
    const reviewId = inheritedId(input.changeRequestId, head)

    const onHead = yield* db
      .select()
      .from(changeRequestReviews)
      .where(
        and(
          eq(changeRequestReviews.workspaceId, input.workspaceId),
          eq(changeRequestReviews.changeRequestId, input.changeRequestId),
          eq(changeRequestReviews.headCommitSha, head)
        )
      )
      .orderBy(desc(changeRequestReviews.createdAt), desc(changeRequestReviews.id))

    if (standingApproval(onHead)?.id !== reviewId) return false
    const { scope, keyDigest } = kitmanApprovalDeduplication(input.changeRequestId, reviewId)

    const [sent] = yield* db
      .select({ id: events.id })
      .from(events)
      .where(
        and(
          eq(events.workspaceId, input.workspaceId),
          eq(events.dedupeScope, scope),
          eq(events.dedupeKeyDigest, keyDigest)
        )
      )
      .limit(1)

    return sent === undefined
  })

/**
 * Once `changeRequestId` merged, records Kitman's approval of each open ChangeRequest from the branch it merged into
 * whose head is its merge revision or above it, should that head have been observed before the merge was.
 */
export const inheritOnMerge = (
  db: Transaction,
  input: {
    readonly workspaceId: string
    readonly changeRequestId: string
    /** Only the open ChangeRequests of this Team, null for none; all of them when left out. */
    readonly teamId?: string | null
  },
  history: RevisionHistory
) =>
  Effect.gen(function* () {
    const [merged] = yield* db
      .select()
      .from(changeRequests)
      .where(and(eq(changeRequests.id, input.changeRequestId), eq(changeRequests.workspaceId, input.workspaceId)))
      .limit(1)

    if (merged?.status !== 'merged' || merged.mergeRevision === null) return []
    yield* forgetWalked(db, merged)
    const head = sql<string>`lower(${changeRequests.providerMetadataJson}->>'headCommitSha')`

    const delivering = yield* db
      .select({ id: changeRequests.id, head })
      .from(changeRequests)
      .where(
        and(
          eq(changeRequests.workspaceId, merged.workspaceId),
          eq(changeRequests.repoBindingId, merged.repoBindingId),
          eq(changeRequests.sourceBranch, merged.targetBranch),
          eq(changeRequests.status, 'open'),
          input.teamId === undefined
            ? undefined
            : input.teamId === null
              ? isNull(changeRequests.teamId)
              : eq(changeRequests.teamId, input.teamId),
          isNotNull(head)
        )
      )
      .limit(20)

    const inherited: InheritedApproval[] = []

    for (const { id, head } of delivering) {
      const approval = yield* inheritApproval(
        db,
        { workspaceId: merged.workspaceId, changeRequestId: id, head },
        history
      )

      if (approval?.head === true) inherited.push(approval)
    }

    return inherited
  })

/** The `change_request.approval` Event of an inherited approval of a head, as Kitman's own approvals send it. */
export const inheritedApprovalEvent = (inherited: InheritedApproval, now: Date) => {
  const scope = {
    workspaceId: inherited.workspaceId,
    ...(inherited.teamId === null ? undefined : { teamId: inherited.teamId }),
    actor: { actorType: inherited.reviewerActorType, actorId: inherited.reviewerActorId }
  } as const

  return {
    ingress: kitmanApprovalIngress({
      ...scope,
      changeRequestId: inherited.changeRequestId,
      reviewId: inherited.reviewId,
      head: inherited.revision,
      carries: inherited.carries,
      now
    }),
    authorization: { ...scope, canWrite: true }
  }
}
