import type { DeliveryMode, ResolvedReleaseTrigger } from '@kitman/core'
import { repoBindings, runs, tasks, teams } from '@kitman/db'
import { readableTeam } from '@kitman/db/team-reader'
import { and, eq, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type { Transaction } from './program-journal'
import { allRead, missionTasksIn, readersOf, resolveReleaseTriggerIn } from './release-trigger'
import { teamDelivery } from './team-delivery'

type Reader = Pick<Transaction, 'select'>

type RunRow = Pick<typeof runs.$inferSelect, 'workspaceId' | 'teamId' | 'repoBindingId' | 'inputJson' | 'parentRunId'>

/** The settings that hold for the work of one Team a Run delivers. */
export type DeliverySettings = {
  /** Left out when Kitman could not tell which Team the work is of. */
  readonly delivery?: DeliveryMode
  readonly releaseTrigger: ResolvedReleaseTrigger
  /** The repository of a Release Set the work ships in. */
  readonly repository?: string
}

const Scope = Schema.Struct({
  missionId: Schema.optionalKey(Schema.String),
  milestoneId: Schema.optionalKey(Schema.String),
  tasks: Schema.Array(Schema.Struct({ id: Schema.String }))
})

/** A Release Set's Input, as far as it says whose work each repository ships. */
const ReleaseSetInput = Schema.Struct({
  repositories: Schema.Array(
    Schema.Struct({
      repoBindingId: Schema.String,
      repository: Schema.optionalKey(Schema.String),
      releaseScope: Schema.optionalKey(Scope)
    })
  ).check(Schema.isMinLength(1))
})

/** A Release's Input, as far as it says whose work it ships. */
const ReleaseInput = Schema.Struct({ releaseScope: Scope })

const decodeReleaseSet = Schema.decodeUnknownOption(ReleaseSetInput)

const decodeRelease = Schema.decodeUnknownOption(ReleaseInput)

/** Release Set calls Release, which calls Deploy. */
const releaseSetDepth = 3

/** The Release Set the Run is, or works for, else such a Release that says what it ships. */
const releasingRunOf = (tx: Reader, run: RunRow) =>
  Effect.gen(function* () {
    let current = run
    let release: { readonly run: RunRow; readonly scope: typeof Scope.Type } | undefined

    for (let depth = 0; depth < releaseSetDepth; depth++) {
      const set = decodeReleaseSet(current.inputJson)

      if (Option.isSome(set)) return { run: current, repositories: set.value.repositories }

      const scoped = decodeRelease(current.inputJson)

      if (release === undefined && Option.isSome(scoped)) release = { run: current, scope: scoped.value.releaseScope }

      if (current.parentRunId === null) break

      const [parent] = yield* tx
        .select({
          workspaceId: runs.workspaceId,
          teamId: runs.teamId,
          repoBindingId: runs.repoBindingId,
          inputJson: runs.inputJson,
          parentRunId: runs.parentRunId
        })
        .from(runs)
        .where(and(eq(runs.id, current.parentRunId), eq(runs.workspaceId, run.workspaceId)))
        .limit(1)

      if (parent === undefined) break
      current = parent
    }

    return release
  })

/** The Tasks the Run's Release, or the Release Set it works for, says it ships from the repository, by id. */
export const scopedTaskIdsIn = (tx: Reader, run: RunRow, repoBindingId: string) =>
  Effect.map(releasingRunOf(tx, run), releasing => {
    if (releasing === undefined) return []

    const scopes =
      'scope' in releasing
        ? [releasing.scope]
        : releasing.repositories.flatMap(entry =>
            entry.repoBindingId === repoBindingId && entry.releaseScope !== undefined ? [entry.releaseScope] : []
          )

    return scopes.flatMap(scope => scope.tasks.map(task => task.id))
  })

/** The states of a Task none of whose work can have merged. */
const unshippedCategories: ReadonlySet<string> = new Set(['triage', 'backlog', 'unstarted', 'canceled', 'duplicate'])

/**
 * The Teams of Tasks the scope may ship from the repository but leaves out, as the readers of the Run's Team may not see
 * them. One an earlier Release shipped counts too, since the scope cannot tell.
 */
const hiddenTeamsIn = (
  tx: Transaction,
  { workspaceId, teamId }: RunRow,
  repoBindingId: string | null,
  { missionId, milestoneId, tasks: listed }: typeof Scope.Type
) =>
  Effect.gen(function* () {
    if (missionId === undefined || teamId === null) return []

    const listedIds = new Set(listed.map(task => task.id))

    const unlisted = (yield* missionTasksIn(tx, workspaceId, missionId)).filter(
      task =>
        !listedIds.has(task.id) &&
        !unshippedCategories.has(task.category) &&
        task.repoBindingId === repoBindingId &&
        // The Milestone that closes its Mission also ships the Mission's Tasks in no Milestone.
        (milestoneId === undefined || task.milestoneId === null || task.milestoneId === milestoneId)
    )

    if (unlisted.length === 0) return []

    const candidates = [...new Set(unlisted.map(task => task.teamId))]
    const readers = yield* readersOf(tx, teamId)

    const readable = yield* tx
      .select({ id: teams.id })
      .from(teams)
      .where(
        and(
          inArray(teams.id, candidates),
          allRead(readers, reader => readableTeam(teams.id, reader))
        )
      )

    const seen = new Set(readable.map(team => team.id))

    return candidates.filter(candidate => !seen.has(candidate))
  })

/** The Teams whose Tasks the scope ships from the repository, with undefined for a Task Kitman cannot find. */
const teamsShippedBy = (
  tx: Transaction,
  run: RunRow,
  repoBindingId: string | null,
  scope: typeof Scope.Type
): Effect.Effect<readonly (string | undefined)[], Error> =>
  Effect.gen(function* () {
    const taskIds = [...new Set(scope.tasks.map(task => task.id))]

    const shipped =
      taskIds.length === 0
        ? []
        : yield* tx
            .select({ teamId: tasks.teamId })
            .from(tasks)
            .where(and(inArray(tasks.id, taskIds), eq(tasks.workspaceId, run.workspaceId)))

    return [
      ...shipped.map(task => task.teamId),
      ...(shipped.length < taskIds.length ? [undefined] : []),
      ...(yield* hiddenTeamsIn(tx, run, repoBindingId, scope))
    ]
  })

/** The Team that owns the repository, the Run's for one the Workspace owns; undefined for one Kitman cannot find. */
const owningTeamOf = (tx: Reader, { workspaceId, teamId }: RunRow, repoBindingId: string) =>
  Effect.map(
    tx
      .select({ teamId: repoBindings.teamId })
      .from(repoBindings)
      .where(and(eq(repoBindings.id, repoBindingId), eq(repoBindings.workspaceId, workspaceId)))
      .limit(1),
    ([owned]) => (owned === undefined ? undefined : (owned.teamId ?? teamId ?? undefined))
  )

/** Whose work a Run delivers: a Team, or undefined for one Kitman cannot tell, and the repository of a Release Set. */
type Shipper = { readonly teamId: string | undefined; readonly repository?: string }

const shippersOf = (tx: Transaction, run: RunRow): Effect.Effect<readonly Shipper[], Error> =>
  Effect.gen(function* () {
    const releasing = yield* releasingRunOf(tx, run)

    if (releasing === undefined) return []

    if ('scope' in releasing) {
      const shipped = yield* teamsShippedBy(tx, releasing.run, releasing.run.repoBindingId, releasing.scope)

      return shipped.map(teamId => ({ teamId }))
    }

    const shippers = yield* Effect.forEach(
      releasing.repositories,
      ({ repoBindingId, repository = repoBindingId, releaseScope }) =>
        Effect.gen(function* () {
          const shipped =
            releaseScope === undefined ? [] : yield* teamsShippedBy(tx, releasing.run, repoBindingId, releaseScope)

          const teamIds = shipped.length > 0 ? shipped : [yield* owningTeamOf(tx, releasing.run, repoBindingId)]

          return teamIds.map(teamId => ({ teamId, repository }))
        })
    )

    return shippers.flat()
  })

/**
 * The delivery mode and release trigger that hold now for the work a Run of the Mission delivers: its Team's, and, for a
 * Release, a Release Set and the Runs they call, those of every Team whose Tasks it ships.
 */
export const deliverySettingsIn = (tx: Transaction, run: RunRow, missionId: string) =>
  Effect.gen(function* () {
    const { workspaceId } = run
    const own: Shipper = { teamId: run.teamId ?? undefined }

    const shippers = [own, ...(yield* shippersOf(tx, run))].filter(
      ({ teamId, repository }, index, all) =>
        all.findIndex(other => other.teamId === teamId && other.repository === repository) === index
    )

    return yield* Effect.forEach(shippers, ({ teamId, repository }) =>
      Effect.gen(function* () {
        const releaseTrigger = yield* resolveReleaseTriggerIn(tx, { workspaceId, teamId, projectId: missionId })

        return {
          ...(teamId === undefined ? undefined : { delivery: yield* teamDelivery(tx, { teamId, workspaceId }) }),
          releaseTrigger,
          ...(repository === undefined ? undefined : { repository })
        } satisfies DeliverySettings
      })
    )
  })
