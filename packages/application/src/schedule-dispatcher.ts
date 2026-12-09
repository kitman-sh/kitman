import { toDate } from '@kitman/core/time'
import {
  planSchedule,
  scheduleTriggerIngress,
  type ScheduleCandidate,
  type ScheduleCursor,
  type ScheduleDecision,
  type ScheduleDisposition,
  type ScheduleVersion,
  type TriggerIngress
} from '@kitman/core'
import { scheduleCursors, scheduleFireLedger } from '@kitman/db'
import { sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { ApplicationError } from './errors'
import { KitmanDb, type KitmanDbValue } from './db'

type KitmanDbTransaction = Parameters<Parameters<KitmanDbValue['transaction']>[0]>[0]

export type ScheduleDispatchInput = {
  readonly version: ScheduleVersion
  readonly bindingId: string
  /** None for a catalog measure's recording Schedule. */
  readonly loopId?: string
  readonly candidates: readonly ScheduleCandidate[]
  readonly now: string
  readonly receivedAt: string
  readonly cursor: ScheduleCursor
  readonly activeBindingRuns?: ReadonlySet<string>
  /** Explicit tests write their immutable fire but never move the calendar cursor. */
  readonly advanceCursor?: boolean
}

type ScheduleDispatchResult = {
  readonly decisions: readonly ScheduleDecision[]
  readonly cursorAdvanced: boolean
}

export type ScheduleDispatcherValue = {
  /** Plans and records fires. The ScheduleHost sends admitted decisions through EventService once. */
  readonly dispatch: (input: ScheduleDispatchInput) => Effect.Effect<ScheduleDispatchResult, Error>
}

export class ScheduleDispatcher extends Context.Service<ScheduleDispatcher, ScheduleDispatcherValue>()(
  'ScheduleDispatcher'
) {}

function dispositionToIngress(disposition: ScheduleDisposition): 'on_time' | 'catch_up' | 'coalesced' {
  if (disposition === 'catch_up') return 'catch_up'

  if (disposition === 'overlap_coalesced') return 'coalesced'

  return 'on_time'
}

export function scheduleIngressForDecision(input: {
  readonly version: ScheduleVersion
  readonly candidate: ScheduleCandidate
  readonly disposition: ScheduleDisposition
  readonly loopId: string
  readonly receivedAt: string
}): TriggerIngress {
  if (
    !input.disposition ||
    input.disposition === 'dst_gap_skipped' ||
    input.disposition.endsWith('skipped') ||
    input.disposition === 'catch_up_bounded'
  ) {
    throw new ApplicationError('schedule_not_admitted', 'Only admitted schedule fires may enter the dispatcher')
  }

  return scheduleTriggerIngress({
    version: input.version,
    candidate: input.candidate,
    loopId: input.loopId,
    ...(input.version.teamId === undefined ? undefined : { teamId: input.version.teamId }),
    receivedAt: input.receivedAt,
    misfireDisposition: dispositionToIngress(input.disposition)
  })
}

function ledgerValues(version: ScheduleVersion, decision: ScheduleDecision, now: Date) {
  return {
    id: decision.fireKey,
    workspaceId: version.workspaceId,
    teamId: version.teamId ?? null,
    scheduleId: version.scheduleId,
    scheduleVersionId: version.id,
    bindingId: decision.bindingId,
    fireKey: decision.fireKey,
    timezone: decision.timezone,
    localDate: decision.localDate,
    localTime: decision.localTime,
    fold: decision.fold,
    scheduledAt: decision.scheduledAt === undefined ? null : toDate(decision.scheduledAt),
    disposition: decision.disposition,
    dispositionReason: decision.resolution === 'gap' ? 'IANA timezone local time does not exist' : null,
    occurrenceId: decision.shouldIngress ? decision.fireKey : null,
    dispatchId: null,
    runId: null,
    createdAt: now
  }
}

function persistLedger(db: KitmanDbValue, input: ScheduleDispatchInput, decisions: readonly ScheduleDecision[]) {
  return db.transaction((tx: KitmanDbTransaction) =>
    Effect.gen(function* () {
      if (decisions.length === 0) return
      yield* tx
        .insert(scheduleFireLedger)
        .values(decisions.map(decision => ledgerValues(input.version, decision, toDate(input.receivedAt))))
        .onConflictDoNothing()
    })
  )
}

function advanceCursor(db: KitmanDbValue, input: ScheduleDispatchInput, decisions: readonly ScheduleDecision[]) {
  const last = [...decisions]
    .reverse()
    .find(decision => decision.scheduledAt !== undefined || decision.resolution === 'gap')

  return db
    .insert(scheduleCursors)
    .values({
      id: `${input.version.id}:${input.bindingId}`,
      workspaceId: input.version.workspaceId,
      scheduleId: input.version.scheduleId,
      scheduleVersionId: input.version.id,
      bindingId: input.bindingId,
      lastEvaluatedAt: toDate(input.now),
      lastFireKey: last?.fireKey ?? null,
      resourceVersion: 1,
      updatedAt: toDate(input.receivedAt)
    })
    .onConflictDoUpdate({
      target: [scheduleCursors.scheduleVersionId, scheduleCursors.bindingId],
      set: {
        lastEvaluatedAt: toDate(input.now),
        lastFireKey: last?.fireKey ?? null,
        resourceVersion: sql`${scheduleCursors.resourceVersion} + 1`,
        updatedAt: toDate(input.receivedAt)
      }
    })
}

export const ScheduleDispatcherLive = Layer.effect(
  ScheduleDispatcher,
  Effect.gen(function* () {
    const db = yield* KitmanDb

    const dispatch = (input: ScheduleDispatchInput) =>
      Effect.gen(function* () {
        const decisions = planSchedule({
          version: input.version,
          candidates: input.candidates,
          now: input.now,
          cursor: input.cursor,
          ...(input.activeBindingRuns === undefined ? undefined : { activeBindingRuns: input.activeBindingRuns })
        })

        yield* persistLedger(db, input, decisions)

        if (input.advanceCursor !== false) yield* advanceCursor(db, input, decisions)

        return { decisions, cursorAdvanced: input.advanceCursor !== false }
      })

    return ScheduleDispatcher.of({ dispatch })
  })
)
