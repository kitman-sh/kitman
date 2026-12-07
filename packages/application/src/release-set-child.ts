import { ReleaseDueClosesProject, ReleaseDueClosesProjectKey, ReleaseDueProjectId, releaseDueEvent } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import { events, runs } from '@kitman/db'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { filterMatches } from './event-waits'
import { recordedReleaseDue, releaseScopeOf } from './input-defaults'
import type { Transaction } from './program-journal'
import { whenClauses } from './when-clauses'

type Reader = Pick<Transaction, 'select'>

const missionIdOf = (data: JsonValue) =>
  Option.getOrUndefined(Schema.decodeUnknownOption(ReleaseDueProjectId)(data))?.missionId

const closesMissionOf = (data: JsonValue) =>
  Option.getOrUndefined(Schema.decodeUnknownOption(ReleaseDueClosesProject)(data))?.closesMission

/**
 * For a Release a release-set Run calls: the `release.due` Kitman recorded that started that Run, and the When Clause
 * of the child's Loop that would have started it on its own, so it takes the Project's and that clause's Input Defaults
 * and the release trigger as a Release of its own would. Nothing when the parent started otherwise, or the child's
 * Release scope is another Project's.
 */
export const releaseSetChildStart = (
  tx: Reader,
  child: {
    readonly workspaceId: string
    readonly parentRunId: string
    readonly manifest: JsonValue
    readonly input: JsonValue
  }
) =>
  Effect.gen(function* () {
    const [parent] = yield* tx
      .select({ trigger: runs.triggerJson })
      .from(runs)
      .where(and(eq(runs.id, child.parentRunId), eq(runs.workspaceId, child.workspaceId)))
      .limit(1)

    if (parent === undefined) return undefined

    const [row] = yield* tx
      .select({ eventType: events.eventType, sourceKind: events.sourceKind, data: events.payloadJson })
      .from(events)
      .where(and(eq(events.id, parent.trigger.eventId), eq(events.workspaceId, child.workspaceId)))
      .limit(1)

    if (row === undefined || !recordedReleaseDue(row) || !RuntimeType.isJsonObject(row.data)) return undefined

    const data = row.data

    if (data.releaseSet !== true || !RuntimeType.isJsonObject(child.input)) return undefined

    if (releaseScopeOf(child.input)?.projectId !== missionIdOf(data)) return undefined

    const closesMission = closesMissionOf(child.input) ?? closesMissionOf(data)

    const alone: JsonObject = {
      ...data,
      releaseSet: false,
      ...(closesMission === undefined
        ? { [ReleaseDueClosesProjectKey]: null }
        : yield* Schema.encodeEffect(ReleaseDueClosesProject)({ closesMission }))
    }

    const clause = whenClauses(child.manifest).find(
      when => when.event === releaseDueEvent && filterMatches(when.filter, alone)
    )

    return {
      event: { eventType: row.eventType, sourceKind: row.sourceKind, payload: { data } },
      ...(clause === undefined
        ? undefined
        : {
            when: {
              name: clause.name,
              values: clause.values,
              ...(clause.formerly === undefined ? undefined : { formerly: clause.formerly })
            }
          })
    }
  })
