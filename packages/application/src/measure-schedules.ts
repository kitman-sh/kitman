import { canonicalSha256, createId, isScheduleRule, TimeZone } from '@kitman/core'
import { MeasureSchedules } from '@kitman/tasks/application'
import { MeasureScheduleInvalid, type Actor } from '@kitman/tasks/domain'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import { KitmanDb } from './db'
import { publishScheduleVersion } from './schedule-version.store'

// Readers of the Vision see the id once it is set; unguessable until then, so nobody can take it first.
const newScheduleId = (measureId: string) => canonicalSha256({ kind: 'measure_schedule', measureId, nonce: createId() })

const scheduledBy = (actor: Actor) =>
  ({ actorType: actor.type === 'agent' ? 'agent' : 'human', actorId: actor.id }) as const

/** A catalog measure's recording Schedule as a Kitman Schedule bound to no Loop, which the ScheduleHost fires. */
export const MeasureSchedulesLive = Layer.effect(
  MeasureSchedules,
  Effect.map(KitmanDb, db => ({
    set: input =>
      Effect.gen(function* () {
        const scheduleId = input.scheduleId ?? newScheduleId(input.measureId)
        const latest = input.schedule

        if (latest !== undefined && !(isScheduleRule({ cron: latest.cron }) && Schema.is(TimeZone)(latest.timezone)))
          return yield* new MeasureScheduleInvalid({ measureId: input.measureId })

        yield* Effect.orDie(
          publishScheduleVersion(
            db,
            latest === undefined
              ? {
                  scheduleId,
                  workspaceId: input.workspaceId,
                  timezone: 'UTC',
                  rule: { cron: '0 0 * * *' },
                  misfirePolicy: 'fire_once',
                  overlapPolicy: 'allow',
                  maxCatchUp: 1,
                  actor: scheduledBy(input.actor),
                  status: 'disabled'
                }
              : {
                  scheduleId,
                  workspaceId: input.workspaceId,
                  timezone: latest.timezone,
                  rule: { cron: latest.cron },
                  // A fire missed while Kitman was down records once when it is back.
                  misfirePolicy: 'fire_once',
                  overlapPolicy: 'allow',
                  maxCatchUp: 1,
                  misfireGraceSeconds: 300,
                  actor: scheduledBy(input.actor)
                }
          )
        )

        return scheduleId
      })
  }))
)
