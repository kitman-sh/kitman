import { createId, type ActorType, type DataLifecycleState } from '@kitman/core'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import { auditEvents, lifecycleEvents, lifecycleOutbox, lifecycleTransitions } from '@kitman/db'
import * as Effect from 'effect/Effect'
import type { Transaction } from './program-journal'

export type LifecycleActor = {
  readonly actorType: ActorType
  readonly actorId: string
  readonly delegatedByUserId?: string
}

export type DataLifecycleMetadata = {
  readonly [field: string]: JsonValue
}

export function lifecycleActorFields(actor: LifecycleActor) {
  return {
    actorType: actor.actorType,
    actorId: actor.actorId,
    delegatedByUserId: actor.actorType === 'delegated_agent' ? (actor.delegatedByUserId ?? null) : null
  }
}

/** Records a lifecycle case's transition with its event, outbox entry and audit event. */
export function appendLifecycleTransition(
  tx: Transaction,
  input: {
    readonly caseId: string
    readonly fromState: DataLifecycleState | null
    readonly toState: DataLifecycleState
    readonly resourceVersionBefore: number
    readonly resourceVersionAfter: number
    readonly requestDigest: string
    readonly idempotencyKey?: string
    readonly reasonClass: string
    readonly actor: LifecycleActor
    readonly metadata?: DataLifecycleMetadata
    readonly now: Date
  }
) {
  return Effect.gen(function* () {
    const transitionId = createId()
    const eventId = createId()
    const workspaceId = input.metadata?.workspaceId

    if (!RuntimeType.isString(workspaceId) || workspaceId.length === 0)
      return yield* Effect.die(new Error('Lifecycle transition workspace is required'))
    const actor = lifecycleActorFields(input.actor)
    yield* tx.insert(lifecycleTransitions).values({
      id: transitionId,
      caseId: input.caseId,
      fromState: input.fromState,
      toState: input.toState,
      resourceVersionBefore: input.resourceVersionBefore,
      resourceVersionAfter: input.resourceVersionAfter,
      requestIdempotencyKey: input.idempotencyKey ?? null,
      requestDigest: input.requestDigest,
      ...actor,
      reasonClass: input.reasonClass,
      metadataJson: input.metadata ?? {},
      createdAt: input.now
    })
    yield* tx.insert(lifecycleEvents).values({
      id: eventId,
      caseId: input.caseId,
      transitionId,
      kind: `lifecycle.${input.toState}`,
      payloadJson: {
        fromState: input.fromState,
        toState: input.toState,
        resourceVersion: input.resourceVersionAfter,
        reasonClass: input.reasonClass
      },
      ...actor,
      createdAt: input.now
    })
    yield* tx.insert(lifecycleOutbox).values({
      id: createId(),
      caseId: input.caseId,
      eventId,
      effectKey: `lifecycle:${input.caseId}:transition:${input.requestDigest}`,
      status: 'pending',
      payloadJson: { eventId, kind: `lifecycle.${input.toState}` },
      availableAt: input.now,
      createdAt: input.now
    })
    yield* tx.insert(auditEvents).values({
      id: createId(),
      workspaceId,
      ...actor,
      action: `lifecycle_${input.toState}`,
      entityType: 'lifecycle_case',
      entityId: input.caseId,
      metadataJson: {
        resourceVersionBefore: input.resourceVersionBefore,
        resourceVersionAfter: input.resourceVersionAfter,
        reasonClass: input.reasonClass
      },
      createdAt: input.now
    })

    return { transitionId, eventId }
  })
}
