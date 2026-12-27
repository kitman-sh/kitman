import { Atom } from '@effect/atom-vue'
import type { ChangeRequestList, InboxFilter, InboxItem, RunActionSummary, RunnerList } from '@kitman/core'
import * as Arr from 'effect/Array'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as Reactivity from 'effect/reactivity/Reactivity'
import { innerFamily } from './inner-family'
import { kitmanRuntime, withApi } from './kitman-atoms'
import { memoriesKey } from './knowledge'
import { scopeKey } from './live-invalidation'
import { pmShowReactivity } from './pm'

/** The invalidation keys Inbox reads carry; the person's live scope sends `inbox:<userId>`. */
export const inboxKeys = {
  inbox: (userId: string) => `inbox:${userId}`,
  workspace: (workspaceId: string) => scopeKey({ kind: 'workspace', workspaceId })
}

const inboxReactivity = (workspaceId: string, userId: string) => [
  inboxKeys.inbox(userId),
  inboxKeys.workspace(workspaceId)
]

/** The person's Inbox items under a filter. */
export const inboxAtom = Atom.family((workspaceId: string) =>
  innerFamily((userId: string) =>
    innerFamily((filter: InboxFilter) =>
      kitmanRuntime
        .atom(withApi(api => api.listInbox(workspaceId, { filter })))
        .pipe(Atom.withReactivity(inboxReactivity(workspaceId, userId)))
    )
  )
)

/** How many items the person's Inbox shows, and how many have something unread. */
export const inboxCountsAtom = Atom.family((workspaceId: string) =>
  innerFamily((userId: string) =>
    kitmanRuntime
      .atom(withApi(api => api.inboxCounts(workspaceId)))
      .pipe(Atom.withReactivity(inboxReactivity(workspaceId, userId)))
  )
)

/** The Runs of the person's Teams, and Runs with no Task, by what they need. */
export const myTeamsAtom = Atom.family((workspaceId: string) =>
  innerFamily((userId: string) =>
    kitmanRuntime
      .atom(withApi(api => api.showMyTeams(workspaceId, {})))
      .pipe(Atom.withReactivity(inboxReactivity(workspaceId, userId)))
  )
)

/** Everything waiting on the person, oldest first; it is read again when they act on an item here or in Knowledge. */
export const reviewQueueAtom = Atom.family((workspaceId: string) =>
  innerFamily((userId: string) =>
    kitmanRuntime
      .atom(withApi(api => api.showReviewQueue(workspaceId)))
      .pipe(Atom.withReactivity([...inboxReactivity(workspaceId, userId), memoriesKey(workspaceId)]))
  )
)

/** The most subjects one Inbox change admits. */
const inboxSubjectLimit = 100

export type InboxChange =
  | { readonly kind: 'read' | 'unread' | 'done' | 'undone' | 'unsnooze' }
  | { readonly kind: 'snooze'; readonly until: string }

/** A change sent in parts that failed after some had landed: `changed` holds the subjects it did change. */
export class InboxChangedInPart extends Data.TaggedError('InboxChangedInPart')<{
  readonly changed: readonly InboxItem['subject'][]
  readonly cause: unknown
}> {}

const sendInboxChange = (workspaceId: string, changing: readonly InboxItem['subject'][], change: InboxChange) => {
  const subjects = changing.map(({ kind, id }) => ({ kind, id }))

  return withApi(api => {
    switch (change.kind) {
      case 'read':
        return api.markInboxRead(workspaceId, { subjects })
      case 'unread':
        return api.markInboxUnread(workspaceId, { subjects })
      case 'done':
        return api.markInboxDone(workspaceId, { subjects })
      case 'undone':
        return api.markInboxUndone(workspaceId, { subjects })
      case 'unsnooze':
        return api.unsnoozeInbox(workspaceId, { subjects })
      case 'snooze':
        return api.snoozeInbox(workspaceId, { subjects, until: change.until })
    }
  })
}

/** Works the person's items; the Inbox is read again once it lands. */
export const changeInboxAtom = kitmanRuntime.fn(
  (input: {
    readonly workspaceId: string
    readonly userId: string
    readonly subjects: readonly InboxItem['subject'][]
    readonly change: InboxChange
  }) =>
    Effect.gen(function* () {
      const changed: InboxItem['subject'][] = []

      for (const subjects of Arr.chunksOf(input.subjects, inboxSubjectLimit)) {
        yield* sendInboxChange(input.workspaceId, subjects, input.change).pipe(
          Effect.mapError(cause => (changed.length === 0 ? cause : new InboxChangedInPart({ changed, cause })))
        )
        changed.push(...subjects)
      }
    }).pipe(
      Effect.tapError(error =>
        error instanceof InboxChangedInPart ? Reactivity.invalidate([inboxKeys.inbox(input.userId)]) : Effect.void
      ),
      Reactivity.mutation([inboxKeys.inbox(input.userId)])
    )
)

const runKey = (runId: string) => `run:${runId}`

/** A Run as the open item shows it: its overview and the actions it offers. */
export const inboxRunAtom = Atom.family((runId: string) =>
  kitmanRuntime
    .atom(
      withApi(api =>
        Effect.all({ shown: api.showRun(runId), actions: api.listRunActions(runId) }, { concurrency: 'unbounded' })
      )
    )
    .pipe(Atom.withReactivity([runKey(runId)]))
)

/** Each comma-separated Run as shown, with its Questions, by Run; a Run that could not be read is missing. */
export const inboxQuestionsAtom = Atom.family((runIds: string) => {
  const ids = runIds === '' ? [] : runIds.split(',')

  return kitmanRuntime
    .atom(
      withApi(api =>
        Effect.forEach(
          ids,
          runId =>
            api.showRun(runId).pipe(
              Effect.map(shown => [[runId, shown] as const]),
              Effect.orElseSucceed(() => [])
            ),
          { concurrency: 'unbounded' }
        )
      ).pipe(Effect.map(read => new Map(read.flat())))
    )
    .pipe(Atom.withReactivity(ids.map(runKey)))
})

export const proposalAtom = Atom.family((proposalId: string) =>
  kitmanRuntime.atom(withApi(api => api.getProposal(proposalId))).pipe(Atom.withReactivity([`proposal:${proposalId}`]))
)

/** The Workspace's Runners; none for an empty id. */
export const runnersAtom = Atom.family((workspaceId: string) =>
  kitmanRuntime.atom(
    workspaceId === '' ? Effect.succeed<RunnerList>({ items: [] }) : withApi(api => api.listRunners(workspaceId))
  )
)

/** The Team's ChangeRequests; none for an empty id. */
export const changeRequestsAtom = Atom.family((teamId: string) =>
  kitmanRuntime.atom(
    teamId === '' ? Effect.succeed<ChangeRequestList>({ items: [] }) : withApi(api => api.listChangeRequests(teamId))
  )
)

const actedOn = (input: { readonly userId: string; readonly keys: readonly string[] }) =>
  Reactivity.mutation([inboxKeys.inbox(input.userId), ...input.keys])

/** Answers the Run's Question, through the Run's answer route. */
export const answerRunAtom = kitmanRuntime.fn(
  (input: { readonly userId: string; readonly runId: string; readonly question: string; readonly value: string }) =>
    withApi(api =>
      api.answerRun(input.runId, { value: input.value, question: input.question, idempotencyKey: crypto.randomUUID() })
    ).pipe(actedOn({ userId: input.userId, keys: [runKey(input.runId)] }), Effect.asVoid)
)

/** Rates an answered PM interruption as the person's to decide or not. */
export const rateQuestionAtom = kitmanRuntime.fn(
  (input: { readonly runId: string; readonly questionId: string; readonly mine: boolean }) =>
    withApi(api => api.rateQuestion(input.questionId, { mine: input.mine })).pipe(
      Reactivity.mutation([runKey(input.runId), pmShowReactivity])
    )
)

/** Retries a Run: resumes it, or takes the action it offers and gives what that started or reused. */
export const takeRunActionAtom = kitmanRuntime.fn(
  (input: {
    readonly userId: string
    readonly runId: string
    readonly action: Pick<RunActionSummary, 'id' | 'kind'>
    readonly overrideBlockers?: boolean
    readonly fresh?: boolean
  }) =>
    withApi(api => {
      if (input.action.kind === 'resume') return Effect.as(api.resumeRun(input.runId), undefined)

      const take = {
        ...(input.overrideBlockers === true ? { overrideBlockers: true } : undefined),
        ...(input.fresh === true ? { fresh: true } : undefined)
      }

      return api.takeRunAction(input.runId, input.action.id, Object.keys(take).length === 0 ? undefined : take)
    }).pipe(actedOn({ userId: input.userId, keys: [runKey(input.runId)] }))
)

/** Approves or rejects a Proposal's latest revision, as the approval queue does. */
export const decideProposalAtom = kitmanRuntime.fn(
  (input: {
    readonly userId: string
    readonly proposalId: string
    readonly revisionId: string
    readonly decision: 'approve' | 'reject'
    /** The Team an approved Task Proposal's Task goes to. */
    readonly teamId?: string
  }) =>
    withApi(api =>
      input.decision === 'approve'
        ? Effect.asVoid(
            api.approveProposal(input.proposalId, {
              revisionId: input.revisionId,
              ...(input.teamId === undefined ? undefined : { teamId: input.teamId })
            })
          )
        : Effect.asVoid(api.rejectProposal(input.proposalId, { revisionId: input.revisionId }))
    ).pipe(actedOn({ userId: input.userId, keys: [`proposal:${input.proposalId}`] }))
)
