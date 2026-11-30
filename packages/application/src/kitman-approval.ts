import { canonicalSha256, type RunActorRef, type TriggerIngress } from '@kitman/core'

/** The key a Kitman approval's `change_request.approval` Event is stored under, once per review. */
export const kitmanApprovalDeduplication = (changeRequestId: string, reviewId: string) => ({
  scope: `change_request:${changeRequestId}:kitman_approval`,
  keyDigest: canonicalSha256({ reviewId })
})

/**
 * A Kitman review's approval of a ChangeRequest's head, as the same `change_request.approval` Event a forge approval
 * makes, so a Loop waiting on one resumes on either.
 */
export const kitmanApprovalIngress = (input: {
  readonly workspaceId: string
  readonly teamId?: string
  readonly changeRequestId: string
  readonly reviewId: string
  readonly head: string
  /** The approval of an earlier head this one carries across a catch-up merge. */
  readonly carries?: string
  readonly actor: RunActorRef
  readonly now: Date
}): TriggerIngress => {
  const at = input.now.toISOString()
  const id = `kitman-review:${input.reviewId}`

  const data = {
    changeRequestId: input.changeRequestId,
    head: input.head,
    approved: true,
    state: 'approved',
    source: 'kitman',
    reviewId: input.reviewId,
    ...(input.carries === undefined ? undefined : { carries: input.carries })
  }

  return {
    event: {
      contractVersion: 'run.v1',
      id,
      workspaceId: input.workspaceId,
      ...(input.teamId === undefined ? undefined : { teamId: input.teamId }),
      sourceKind: 'manual',
      eventType: 'change_request.approval',
      source: { kind: 'manual', actor: input.actor, requestId: id, requestIdempotencyKey: id },
      auth: { mode: 'actor', actor: input.actor },
      subject: { kind: 'change_request', id: input.changeRequestId },
      correlation: { changeRequestId: input.changeRequestId },
      occurredAt: at,
      receivedAt: at,
      ordering: { key: `change_request:${input.changeRequestId}`, guarantee: 'arrival', gapPolicy: 'process_arrival' },
      payload: {
        schema: {
          kind: 'typebox_ref',
          name: 'ChangeRequestWatch',
          version: 'v1',
          sha256: canonicalSha256('ChangeRequestWatch.v1')
        },
        data,
        digest: canonicalSha256(data)
      },
      deduplication: {
        ...kitmanApprovalDeduplication(input.changeRequestId, input.reviewId),
        basis: 'actor_idempotency'
      },
      createdAt: at
    },
    idempotencyKey: id
  }
}
