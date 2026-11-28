import { canonicalSha256, enumerateScheduleCandidates, type ScheduleRule } from '@kitman/core'
import { toDate } from '@kitman/core/time'
import { scheduleVersions } from '@kitman/db'
import { desc, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { Transaction } from './program-journal'
import { publishScheduleVersion, scheduleVersionFromRow } from './schedule-version.store'

/** A Schedule a Loop offers; a Workspace turns it on from the Loop page. */
export type ScheduleOffer = { readonly rule: ScheduleRule; readonly timezone: string }

export type OfferedSchedule = ScheduleOffer & { readonly on: boolean; readonly nextRunAt?: string }

/** One offered Schedule per Workspace and Loop; a digest, since stored ids must pass the safe-data scan. */
export const offeredScheduleId = (workspaceId: string, loopId: string) =>
  canonicalSha256({ kind: 'offered_schedule', workspaceId, loopId })

const week = 8 * 24 * 60 * 60_000

/** Whether the Workspace turned the Loop's offered Schedule on, and when it next fires if so. */
export const offeredSchedule = (
  db: Transaction,
  input: { readonly workspaceId: string; readonly loopId: string; readonly offer: ScheduleOffer; readonly now: Date }
) =>
  Effect.gen(function* () {
    const [latest] = yield* db
      .select()
      .from(scheduleVersions)
      .where(eq(scheduleVersions.scheduleId, offeredScheduleId(input.workspaceId, input.loopId)))
      .orderBy(desc(scheduleVersions.version))
      .limit(1)

    const off: OfferedSchedule = { ...input.offer, on: false }

    if (latest === undefined || latest.workspaceId !== input.workspaceId || latest.status !== 'published') return off

    const version = scheduleVersionFromRow(latest)

    const [next] = enumerateScheduleCandidates({
      version,
      bindingId: version.id,
      from: input.now.toISOString(),
      to: toDate(input.now.getTime() + week).toISOString()
    }).filter(candidate => candidate.scheduledAt !== undefined)

    const on: OfferedSchedule = {
      ...input.offer,
      on: true,
      ...(next?.scheduledAt === undefined ? undefined : { nextRunAt: next.scheduledAt })
    }

    return on
  })

/** Turns the offered Schedule on or off with a version by `userId`, whom its scheduled Runs then act for. */
export const setOfferedSchedule = (
  tx: Transaction,
  input: {
    readonly workspaceId: string
    readonly loopId: string
    readonly offer: ScheduleOffer
    readonly on: boolean
    readonly userId: string
  }
) =>
  publishScheduleVersion(tx, {
    scheduleId: offeredScheduleId(input.workspaceId, input.loopId),
    workspaceId: input.workspaceId,
    loopId: input.loopId,
    timezone: input.offer.timezone,
    rule: input.offer.rule,
    // A fire missed while Kitman was down runs once when it is back.
    misfirePolicy: 'fire_once',
    overlapPolicy: 'skip',
    maxCatchUp: 1,
    misfireGraceSeconds: 300,
    actor: { actorType: 'human', actorId: input.userId },
    status: input.on ? 'published' : 'disabled'
  })
