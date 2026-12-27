import type { DeliveryMode, ResolvedReleaseTrigger } from '@kitman/core'
import { repoBindings, runs, tasks } from '@kitman/db'
import { and, eq, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type { Transaction } from './program-journal'
import { resolveReleaseTriggerIn } from './release-trigger'
import { teamDelivery } from './team-delivery'

type Reader = Pick<Transaction, 'select'>

type RunRow = Pick<typeof runs.$inferSelect, 'workspaceId' | 'teamId' | 'inputJson' | 'parentRunId'>

/** The settings that hold for the work of one Team a Run delivers. */
export type DeliverySettings = {
  /** Left out when Kitman could not tell which Team the work is of. */
  readonly delivery?: DeliveryMode
  readonly releaseTrigger: ResolvedReleaseTrigger
  /** The repository of a Release Set the work ships in. */
  readonly repository?: string
}

/** A Release Set's Input, as far as it says whose work each repository ships. */
const ReleaseSetRepositories = Schema.Struct({
  repositories: Schema.Array(
    Schema.Struct({
      repoBindingId: Schema.String,
      repository: Schema.optionalKey(Schema.String),
      releaseScope: Schema.optionalKey(Schema.Struct({ tasks: Schema.Array(Schema.Struct({ id: Schema.String })) }))
    })
  ).check(Schema.isMinLength(1))
})

type SetRepository = (typeof ReleaseSetRepositories.Type)['repositories'][number]

const decodeReleaseSet = Schema.decodeUnknownOption(ReleaseSetRepositories)

/** Release Set calls Release, which calls Deploy. */
const releaseSetDepth = 3

/** The repositories of the Release Set the Run is, or works for. */
const releaseSetOf = (tx: Reader, run: RunRow) =>
  Effect.gen(function* () {
    let current = run

    for (let depth = 0; depth < releaseSetDepth; depth++) {
      const set = decodeReleaseSet(current.inputJson)

      if (Option.isSome(set)) return set.value.repositories

      if (current.parentRunId === null) return undefined

      const [parent] = yield* tx
        .select({
          workspaceId: runs.workspaceId,
          teamId: runs.teamId,
          inputJson: runs.inputJson,
          parentRunId: runs.parentRunId
        })
        .from(runs)
        .where(and(eq(runs.id, current.parentRunId), eq(runs.workspaceId, run.workspaceId)))
        .limit(1)

      if (parent === undefined) return undefined
      current = parent
    }

    return undefined
  })

/** The Teams of the Tasks a repository ships, else the Team that owns it; undefined for one Kitman cannot tell. */
const teamsShippingIn = (tx: Reader, workspaceId: string, { repoBindingId, releaseScope }: SetRepository) =>
  Effect.gen(function* () {
    const taskIds = [...new Set(releaseScope?.tasks.map(task => task.id))]

    if (taskIds.length === 0) {
      const [owned] = yield* tx
        .select({ teamId: repoBindings.teamId })
        .from(repoBindings)
        .where(and(eq(repoBindings.id, repoBindingId), eq(repoBindings.workspaceId, workspaceId)))
        .limit(1)

      return [owned?.teamId ?? undefined]
    }

    const shipped = yield* tx
      .select({ teamId: tasks.teamId })
      .from(tasks)
      .where(and(inArray(tasks.id, taskIds), eq(tasks.workspaceId, workspaceId)))

    return [
      ...new Set<string | undefined>([
        ...shipped.map(task => task.teamId),
        ...(shipped.length < taskIds.length ? [undefined] : [])
      ])
    ]
  })

/**
 * The delivery mode and release trigger that hold now for the work a Run of the Mission delivers: its Team's, or, for
 * a Release Set and the Runs it calls, those of every Team whose Tasks it ships.
 */
export const deliverySettingsIn = (tx: Reader, run: RunRow, missionId: string) =>
  Effect.gen(function* () {
    const { workspaceId } = run
    const set = yield* releaseSetOf(tx, run)

    const settingsOf = (teamId: string | undefined, repository?: string) =>
      Effect.gen(function* () {
        const releaseTrigger = yield* resolveReleaseTriggerIn(tx, { workspaceId, teamId, projectId: missionId })

        return {
          ...(teamId === undefined ? undefined : { delivery: yield* teamDelivery(tx, { teamId, workspaceId }) }),
          releaseTrigger,
          ...(repository === undefined ? undefined : { repository })
        } satisfies DeliverySettings
      })

    const own = yield* settingsOf(run.teamId ?? undefined)

    if (set === undefined) return [own]

    const shipped = yield* Effect.forEach(set, repository =>
      Effect.flatMap(teamsShippingIn(tx, workspaceId, repository), teams =>
        Effect.forEach(teams, teamId => settingsOf(teamId, repository.repository ?? repository.repoBindingId))
      )
    )

    return [own, ...shipped.flat()]
  })
