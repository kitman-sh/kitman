import {
  EpicDelivery,
  macosIsolationNotice,
  ReleaseScope,
  ResolvedDeliveryTarget,
  ResolvedReleaseTrigger,
  type RunHeader
} from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonValue } from '@kitman/core/runtime-type'
import { changeRequests, missions, repoBindings, runIntegrationBranches, type runs, tasks, users } from '@kitman/db'
import { readableMission, readableTeam, TeamReader } from '@kitman/db/team-reader'
import { and, desc, eq, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import type { KitmanDb } from './db'
import { runManifests } from './loop-catalog'
import { contextReleaseTrigger } from './run-context'

const isReleaseScope = Schema.is(ReleaseScope)

const isReleaseWhen = Schema.is(ResolvedReleaseTrigger)

const isDeliversTo = Schema.is(ResolvedDeliveryTarget)

const isEpic = Schema.is(EpicDelivery)

/** The epic, when the reader may see its Task. */
const readableEpic = (db: KitmanDb['Service'], epic: EpicDelivery) =>
  Effect.gen(function* () {
    const reader = yield* TeamReader

    if (reader === undefined) return epic

    const [shown] = yield* db
      .select({ id: tasks.id })
      .from(tasks)
      .where(and(eq(tasks.id, epic.taskId), readableTeam(tasks.teamId, reader)))
      .limit(1)

    return shown === undefined ? undefined : epic
  })

/** What the reader may see of the Milestone or Project a Release ships: its names, and its Tasks by their Team. */
const readableScope = (db: KitmanDb['Service'], scope: ReleaseScope) =>
  Effect.gen(function* () {
    const reader = yield* TeamReader

    if (reader === undefined) return scope

    const [shown] = yield* db
      .select({ id: missions.id })
      .from(missions)
      .where(and(eq(missions.id, scope.missionId), readableMission(missions.id, reader)))
      .limit(1)

    const readable =
      scope.tasks.length === 0
        ? []
        : yield* db
            .select({ id: tasks.id })
            .from(tasks)
            .where(
              and(
                inArray(
                  tasks.id,
                  scope.tasks.map(task => task.id)
                ),
                readableTeam(tasks.teamId, reader)
              )
            )

    const readableIds = new Set(readable.map(task => task.id))
    const tasksShown = scope.tasks.filter(task => readableIds.has(task.id))

    return shown === undefined
      ? {
          kind: scope.kind,
          missionId: scope.missionId,
          ...(scope.milestoneId === undefined ? undefined : { milestoneId: scope.milestoneId }),
          tasks: tasksShown
        }
      : { ...scope, tasks: tasksShown }
  })

/** A Loop whose Output reports the release trigger it used, as Conductor's and Release's do. */
const reportsReleaseWhen = (manifest: JsonValue | undefined) => {
  const output = RuntimeType.isJsonObject(manifest) ? manifest.output : undefined
  const properties = RuntimeType.isJsonObject(output) ? output.properties : undefined

  return RuntimeType.isJsonObject(properties) && properties.releaseWhen !== undefined
}

const releaseWhenOf = (run: typeof runs.$inferSelect, manifest: JsonValue | undefined) => {
  const input = run.inputJson

  // A Run admitted before `context_json` was given its trigger in its Input.
  if (run.contextJson === null)
    return RuntimeType.isJsonObject(input) && isReleaseWhen(input.releaseWhen) ? input.releaseWhen : undefined

  return reportsReleaseWhen(manifest) ? contextReleaseTrigger(run.contextJson) : undefined
}

const releaseFacts = (db: KitmanDb['Service'], run: typeof runs.$inferSelect, manifest: JsonValue | undefined) =>
  Effect.gen(function* () {
    const input = run.inputJson
    const releaseWhen = releaseWhenOf(run, manifest)

    if (!RuntimeType.isJsonObject(input)) return releaseWhen === undefined ? undefined : { releaseWhen }

    return {
      ...(releaseWhen === undefined ? undefined : { releaseWhen }),
      ...(isReleaseScope(input.releaseScope)
        ? { releaseScope: yield* readableScope(db, input.releaseScope) }
        : undefined),
      ...(isDeliversTo(input.deliversTo) ? { deliversTo: input.deliversTo } : undefined),
      ...(isEpic(input.epic)
        ? yield* Effect.map(readableEpic(db, input.epic), epic => (epic === undefined ? undefined : { epic }))
        : undefined)
    }
  })

export const runHeaderOf = (db: KitmanDb['Service'], run: typeof runs.$inferSelect): Effect.Effect<RunHeader, Error> =>
  Effect.gen(function* () {
    const requestedBy = run.triggerJson.metadata?.requestedByUserId
    const { branch, repoBindingId } = run

    const { manifestOf, changeRequested, requested, repository, integrations } = yield* Effect.all(
      {
        manifestOf: runManifests(db, [run]),
        changeRequested:
          branch === null || repoBindingId === null
            ? Effect.succeed([])
            : db
                .select({ id: changeRequests.id, title: changeRequests.title, url: changeRequests.url })
                .from(changeRequests)
                .where(and(eq(changeRequests.repoBindingId, repoBindingId), eq(changeRequests.sourceBranch, branch)))
                .orderBy(desc(changeRequests.createdAt), desc(changeRequests.id))
                .limit(1),
        requested: RuntimeType.isString(requestedBy)
          ? db.select({ name: users.name }).from(users).where(eq(users.id, requestedBy)).limit(1)
          : Effect.succeed([]),
        repository:
          repoBindingId === null ||
          (run.projectPlatform !== null && (run.baseBranchLayer === null || run.baseBranch !== null))
            ? Effect.succeed([])
            : db
                .select({
                  defaultBranch: repoBindings.defaultTargetBranch,
                  projectPlatform: repoBindings.projectPlatform
                })
                .from(repoBindings)
                .where(eq(repoBindings.id, repoBindingId))
                .limit(1),
        integrations: db
          .select({
            repoBindingId: runIntegrationBranches.repoBindingId,
            owner: repoBindings.owner,
            name: repoBindings.name,
            branch: runIntegrationBranches.branch,
            baseBranch: runIntegrationBranches.baseBranch,
            baseRevision: runIntegrationBranches.baseRevision
          })
          .from(runIntegrationBranches)
          .innerJoin(repoBindings, eq(repoBindings.id, runIntegrationBranches.repoBindingId))
          .where(eq(runIntegrationBranches.runId, run.id))
          .orderBy(repoBindings.owner, repoBindings.name)
      },
      { concurrency: 'unbounded' }
    )

    const manifest = manifestOf(run)
    const [changeRequest] = changeRequested
    const [requester] = requested
    const baseBranch = run.baseBranch ?? repository[0]?.defaultBranch
    const checksOut = !RuntimeType.isJsonObject(manifest) || manifest.checkout !== 'none'
    const projectPlatform = run.projectPlatform ?? (checksOut ? repository[0]?.projectPlatform : undefined)

    return {
      loopTitle:
        RuntimeType.isJsonObject(manifest) && RuntimeType.isString(manifest.title) ? manifest.title : run.loopId,
      ...(branch === null ? undefined : { branch }),
      ...(run.baseBranchLayer === null || baseBranch === undefined
        ? undefined
        : { baseBranch: { branch: baseBranch, layer: run.baseBranchLayer } }),
      ...(integrations.length === 0
        ? undefined
        : {
            integrationBranches: integrations.map(({ owner, name, baseRevision, ...integration }) => ({
              ...integration,
              repository: `${owner}/${name}`,
              ...(baseRevision === null ? undefined : { baseRevision })
            }))
          }),
      ...(projectPlatform === 'macos' ? { isolationNotice: macosIsolationNotice } : undefined),
      ...(changeRequest === undefined ? undefined : { changeRequest }),
      ...(run.inputSourcesJson === null || run.inputSourcesJson.length === 0
        ? undefined
        : { inputSources: run.inputSourcesJson }),
      // The Run page names the Run that started a Run another Run's program started.
      ...(run.startedByRunId !== null
        ? undefined
        : {
            startedBy:
              requester === undefined
                ? { kind: 'event' as const, event: run.triggerJson.event }
                : { kind: 'person' as const, name: requester.name }
          }),
      ...(yield* releaseFacts(db, run, manifest))
    }
  })
