import {
  EpicDelivery,
  ReleaseScope,
  ResolvedDeliveryTarget,
  ResolvedReleaseTrigger,
  type RunHeader
} from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonValue } from '@kitman/core/runtime-type'
import { changeRequests, projects, type runs, tasks, users } from '@kitman/db'
import { readableProject, readableTeam, TeamReader } from '@kitman/db/team-reader'
import { and, desc, eq, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import type { KitmanDb } from './db'
import { runManifests } from './loop-catalog'

const isReleaseWhen = Schema.is(ResolvedReleaseTrigger)

const isReleaseScope = Schema.is(ReleaseScope)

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
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.id, scope.projectId), readableProject(projects.id, reader)))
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
          projectId: scope.projectId,
          ...(scope.milestoneId === undefined ? undefined : { milestoneId: scope.milestoneId }),
          tasks: tasksShown
        }
      : { ...scope, tasks: tasksShown }
  })

const releaseFacts = (db: KitmanDb['Service'], input: JsonValue | null) =>
  Effect.gen(function* () {
    if (!RuntimeType.isJsonObject(input)) return undefined

    return {
      ...(isReleaseWhen(input.releaseWhen) ? { releaseWhen: input.releaseWhen } : undefined),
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

    const { manifestOf, changeRequested, requested } = yield* Effect.all(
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
          : Effect.succeed([])
      },
      { concurrency: 'unbounded' }
    )

    const manifest = manifestOf(run)
    const [changeRequest] = changeRequested
    const [requester] = requested

    return {
      loopTitle:
        RuntimeType.isJsonObject(manifest) && RuntimeType.isString(manifest.title) ? manifest.title : run.loopId,
      ...(branch === null ? undefined : { branch }),
      ...(changeRequest === undefined ? undefined : { changeRequest }),
      startedBy:
        requester === undefined
          ? { kind: 'event', event: run.triggerJson.event }
          : { kind: 'person', name: requester.name },
      ...(yield* releaseFacts(db, run.inputJson))
    }
  })
