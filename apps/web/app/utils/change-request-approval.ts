import type { ChangeRequest, ChangeRequestReadiness, ChangeRequestReview, RunShow } from '@kitman/core'

type Gate = keyof ChangeRequestReadiness['gates']

/** The gates in the order a person reads them before approving: the approval they give comes first. */
const gateLabels: readonly (readonly [Gate, string])[] = [
  ['independence', 'Independent Kitman approval'],
  ['providerProtection', 'Mergeable on the forge'],
  ['providerChecks', 'Checks pass at the head'],
  ['verification', 'Verification'],
  ['taskAcceptance', 'Acceptance criteria'],
  ['providerReview', 'Forge approval of the head'],
  ['authority', 'Forge access'],
  ['capability', 'ChangeRequest read access']
]

const verdicts: Record<
  ChangeRequestReview['outcome'],
  { readonly verdict: string; readonly tone: 'success' | 'error' | 'warning' | 'neutral' }
> = {
  approved: { verdict: 'Approved', tone: 'success' },
  changes_requested: { verdict: 'Changes requested', tone: 'error' },
  needs_human: { verdict: 'Needs a person', tone: 'warning' },
  failed: { verdict: 'Failed', tone: 'error' },
  commented: { verdict: 'Commented', tone: 'neutral' }
}

const runReviewer = 'run:'

const deliveryLabels: Record<ChangeRequestReadiness['delivery'], string> = {
  gated: 'Gated: a person decides the merge once it is ready',
  auto: 'Full auto: Kitman merges it once it is ready'
}

/** The ChangeRequest, and head, a Run waits on a person to approve. */
export const awaitedApproval = (shown: Pick<RunShow, 'waiting'>) => {
  for (const wait of shown.waiting)
    if (wait.kind === 'event' && wait.event === 'change_request.approval' && wait.changeRequestId !== undefined)
      return { changeRequestId: wait.changeRequestId, ...(wait.head === undefined ? undefined : { head: wait.head }) }

  return undefined
}

type Action = { readonly enabled: true } | { readonly enabled: false; readonly reason: string }

const refused = (reason: string): Action => ({ enabled: false, reason })

const allowed: Action = { enabled: true }

/** What a person sees before approving a ChangeRequest's head, or asking for changes to it. */
export const approvalView = (input: {
  readonly changeRequest: ChangeRequest
  readonly readiness?: ChangeRequestReadiness
  /** Newest first, as the API lists them. */
  readonly reviews: readonly ChangeRequestReview[]
  readonly personId?: string
  /** The head the Run waits on a person to approve, read from the forge. */
  readonly awaitedHead?: string
  /** Whether Kitman read the ChangeRequest from the forge since this was shown. */
  readonly refreshed?: boolean
}) => {
  const { changeRequest, readiness, awaitedHead } = input
  const sha = readiness?.headCommitSha ?? changeRequest.providerMetadata?.headCommitSha

  const awaited =
    awaitedHead === undefined
      ? undefined
      : {
          sha: awaitedHead,
          short: awaitedHead.slice(0, 12),
          atHead: sha !== undefined && sha.toLowerCase() === awaitedHead.toLowerCase()
        }

  // Kitman's copy of the head can lag the forge's, as after Conductor pushes; refreshing tells which is behind.
  const lagging = awaited !== undefined && !awaited.atHead && input.refreshed !== true
  const open = changeRequest.status === 'open' || changeRequest.status === 'draft'

  const opened =
    readiness?.approval?.opened === true ||
    (changeRequest.createdByActorType === 'human' && changeRequest.createdByActorId === input.personId)

  const aiReview = input.reviews.find(
    review => review.reviewerActorType === 'agent' && review.reviewerActorId?.startsWith(runReviewer) === true
  )

  const closed = refused(`The ChangeRequest is ${changeRequest.status}`)

  const approve: Action = !open
    ? closed
    : readiness?.approval === undefined
      ? refused('Reading the head Kitman last saw')
      : !readiness.approval.allowed
        ? refused(readiness.approval.reason ?? 'You cannot approve this head')
        : lagging
          ? refused(
              `The Run waits on approval of ${awaited.short}, not ${sha?.slice(0, 12) ?? 'the head Kitman last saw'}; refresh to read the head from the forge`
            )
          : allowed

  return {
    open,
    ...(sha === undefined ? undefined : { head: { sha, short: sha.slice(0, 12) } }),
    ...(awaited === undefined ? undefined : { awaited }),
    lagging,
    ...(aiReview === undefined
      ? undefined
      : {
          aiReview: {
            ...verdicts[aiReview.outcome],
            atHead: sha !== undefined && aiReview.headCommitSha?.toLowerCase() === sha.toLowerCase(),
            summary: aiReview.summary,
            runId: aiReview.reviewerActorId?.slice(runReviewer.length) ?? ''
          }
        }),
    ...(readiness === undefined
      ? undefined
      : { delivery: { mode: readiness.delivery, label: deliveryLabels[readiness.delivery] } }),
    gates: readiness === undefined ? [] : gateLabels.map(([key, label]) => ({ key, label, ...readiness.gates[key] })),
    approve,
    requestChanges: !open ? closed : opened ? refused('You opened this ChangeRequest') : allowed
  }
}

export type ApprovalView = ReturnType<typeof approvalView>
