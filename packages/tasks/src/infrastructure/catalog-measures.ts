import {
  missions,
  runs,
  scheduleVersions,
  taskReleases,
  tasks,
  teams,
  visionMeasures,
  visionMeasureTriggers,
  visionMembers,
  visions
} from '@kitman/db'
import { gatherBeforeCommit, type Gathering } from '@kitman/db/pg'
import { missingPartsWhere } from '@kitman/db/runs-below'
import { TeamReader } from '@kitman/db/team-reader'
import { and, desc, eq, gt, inArray, isNull, ne, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import {
  CatalogMeasures,
  VisionEventAdmission,
  type CatalogAudience,
  type CatalogAwait,
  type CatalogScope,
  type CatalogTrigger
} from '../application'
import { currentDate } from '../application/clock'
import { keepValue } from '../application/measures'
import {
  allCatalogMeasures,
  buildLoopId,
  catalogOverdueReason,
  catalogValue,
  MeasureId,
  taskAt,
  VisionId,
  type CatalogMeasureKey,
  type CatalogPopulation,
  type CatalogRun,
  type CatalogTask,
  type CatalogValueSource,
  type Measure
} from '../domain'
import {
  audienceRef,
  deliveryTeamsOf,
  missionSeenBy,
  releaseSeenBy,
  runSeenBy,
  teamIdSeenBy,
  teamSeenBy,
  visionRef,
  visionRefOf
} from './catalog-audience'
import { TasksDb } from './db'
import { makeMeasureRepository } from './measure-repository'
import { epoch, taskMovesOf } from './task-moves'

const kitman = { type: 'system', id: 'kitman' } as const

// How vision_measure_triggers keys start: a Schedule fire, one that recorded nothing as it could not read its
// population, and a change no fire before it can read past. A skipped key also starts as a fire's does.
const firedPrefix = 'schedule-'

const skippedPrefix = 'schedule-skipped-'

const unreadablePrefix = 'unreadable-'

type Reach = { readonly visionId: string; readonly measures?: readonly CatalogMeasureKey[] }

const recordings: Gathering<Effect.Effect<void>> = {
  run: queued => Effect.forEach(queued, recording => recording, { discard: true })
}

type ReadVision = {
  readonly id: string
  readonly workspaceId: string
  readonly visibility: 'workspace' | 'private'
  readonly lastActivatedAt: Date | null
}

const visionColumns = visionRef({ id: sql`${visions.id}`, visibility: sql`${visions.visibility}` })

const missionColumns = { id: sql`${missions.id}`, visibility: sql`${missions.visibility}` }

const teamColumns = { id: sql`${teams.id}`, visibility: sql`${teams.visibility}` }

/** Catalog recording over the database in context; its Events go where `VisionEventAdmission` says. */
export const makeCatalogMeasures = Effect.gen(function* () {
  const db = yield* TasksDb
  const measures = yield* makeMeasureRepository
  const admission = yield* VisionEventAdmission

  const visionOf = (visionId: string) =>
    Effect.map(
      db
        .select({
          id: visions.id,
          workspaceId: visions.workspaceId,
          visibility: visions.visibility,
          lastActivatedAt: visions.lastActivatedAt
        })
        .from(visions)
        .where(eq(visions.id, visionId)),
      ([row]): ReadVision | undefined => row
    )

  const readersOf = (visionId: string) =>
    Effect.map(
      db.select({ userId: visionMembers.userId }).from(visionMembers).where(eq(visionMembers.visionId, visionId)),
      rows => rows.map(row => row.userId)
    )

  const seenUnder = (visionId: string, visibility: 'workspace' | 'private', audience: CatalogAudience) =>
    audience.visibility === 'workspace'
      ? Effect.succeed(true)
      : visibility === 'workspace'
        ? Effect.succeed(false)
        : Effect.map(readersOf(visionId), readers => readers.every(reader => audience.memberIds.includes(reader)))

  /**
   * Whether a Mission of the Vision, or a Mission or Team its work, releases or Runs at any depth below its Builds are
   * in, is seen otherwise under `before`.
   */
  const seenChanged = (vision: ReadVision, before: CatalogAudience) =>
    Effect.gen(function* () {
      const now = visionRefOf(vision)
      const then = audienceRef(before)
      const mission = { id: sql.raw('part_mission.id'), visibility: sql.raw('part_mission.visibility') }
      const team = { id: sql.raw('part_team.id'), visibility: sql.raw('part_team.visibility') }

      const { rows } = yield* db.execute<{ changed: boolean }>(
        sql`WITH RECURSIVE vision_mission AS (SELECT id FROM missions WHERE vision_id = ${vision.id}), vision_task AS (SELECT tasks.id, tasks.team_id FROM tasks JOIN vision_mission ON vision_mission.id = tasks.mission_id), below(id, team_id, task_id) AS (SELECT build.id, build.team_id, build.task_id FROM runs AS build JOIN vision_task ON vision_task.id = build.task_id WHERE build.loop_id = ${buildLoopId} UNION SELECT deeper.id, deeper.team_id, deeper.task_id FROM runs AS deeper JOIN below ON deeper.parent_run_id = below.id), part(kind, id) AS (SELECT 'mission', id FROM vision_mission UNION SELECT 'team', team_id FROM vision_task UNION SELECT 'team', team_id FROM below UNION SELECT 'team', below_task.team_id FROM below JOIN tasks AS below_task ON below_task.id = below.task_id UNION SELECT 'mission', below_task.mission_id FROM below JOIN tasks AS below_task ON below_task.id = below.task_id UNION SELECT 'team', released_task.team_id FROM task_releases AS released JOIN vision_mission ON vision_mission.id = released.mission_id JOIN tasks AS released_task ON released_task.id = released.task_id UNION SELECT 'team', delivery.team_id FROM task_releases AS released JOIN vision_mission ON vision_mission.id = released.mission_id CROSS JOIN LATERAL ${deliveryTeamsOf('released')} AS delivery(team_id)) SELECT EXISTS (SELECT 1 FROM part LEFT JOIN missions AS part_mission ON part.kind = 'mission' AND part_mission.id = part.id LEFT JOIN teams AS part_team ON part.kind = 'team' AND part_team.id = part.id WHERE (part_mission.id IS NOT NULL AND ${missionSeenBy(now, mission)} IS DISTINCT FROM ${missionSeenBy(then, mission)}) OR (part_team.id IS NOT NULL AND ${teamSeenBy(now, team)} IS DISTINCT FROM ${teamSeenBy(then, team)})) AS changed`
      )

      return rows[0]?.changed === true
    })

  /** The Visions whose population the scope contributes to, now or under its `before`, and the measures it can move. */
  const visionsFor = (scope: CatalogScope) => {
    switch (scope.kind) {
      case 'vision':
        return Effect.gen(function* () {
          if (scope.before === undefined) return [{ visionId: scope.visionId }]

          const vision = yield* visionOf(scope.visionId)

          if (vision === undefined) return []

          const before =
            'left' in scope.before
              ? { visibility: vision.visibility, memberIds: [...(yield* readersOf(vision.id)), scope.before.left] }
              : scope.before

          if (before.visibility === 'workspace' && vision.visibility === 'workspace') return []

          return (yield* seenChanged(vision, before)) ? [{ visionId: vision.id }] : []
        })
      case 'task': {
        const { build } = scope

        // However it ended, as it can take back an outcome it had before it was resumed.
        const ended = build === undefined ? undefined : teamIdSeenBy(visionColumns, sql`${build.teamId}::text`)

        return Effect.map(
          db
            .select({ visionId: visions.id })
            .from(tasks)
            .innerJoin(
              missions,
              eq(missions.id, scope.missionId === undefined ? tasks.missionId : sql`${scope.missionId}`)
            )
            .innerJoin(visions, eq(visions.id, missions.visionId))
            .innerJoin(teams, eq(teams.id, scope.teamId === undefined ? tasks.teamId : sql`${scope.teamId}`))
            .where(
              and(
                eq(tasks.id, scope.taskId),
                missionSeenBy(visionColumns, missionColumns),
                teamSeenBy(visionColumns, teamColumns),
                ended
              )
            ),
          rows => rows.map(row => ({ visionId: row.visionId }))
        )
      }

      case 'released':
        return Effect.map(
          db
            .selectDistinct({ visionId: visions.id })
            .from(taskReleases)
            .innerJoin(tasks, eq(tasks.id, taskReleases.taskId))
            .innerJoin(missions, eq(missions.id, taskReleases.missionId))
            .innerJoin(visions, eq(visions.id, missions.visionId))
            .innerJoin(teams, eq(teams.id, scope.teamId === undefined ? tasks.teamId : sql`${scope.teamId}`))
            .where(
              and(
                eq(taskReleases.taskId, scope.taskId),
                isNull(taskReleases.revertedAt),
                missionSeenBy(visionColumns, missionColumns),
                teamSeenBy(visionColumns, teamColumns),
                releaseSeenBy(visionColumns, 'task_releases')
              )
            ),
          rows => rows.map(row => ({ visionId: row.visionId, measures: ['released_tasks'] as const }))
        )
      case 'release':
        return Effect.map(
          db
            .selectDistinct({ visionId: visions.id })
            .from(taskReleases)
            .innerJoin(tasks, eq(tasks.id, taskReleases.taskId))
            .innerJoin(missions, eq(missions.id, taskReleases.missionId))
            .innerJoin(visions, eq(visions.id, missions.visionId))
            .innerJoin(teams, eq(teams.id, tasks.teamId))
            .where(
              and(
                eq(taskReleases.id, scope.rowId),
                missionSeenBy(visionColumns, missionColumns),
                teamSeenBy(visionColumns, teamColumns),
                releaseSeenBy(visionColumns, 'task_releases')
              )
            ),
          rows => rows.map(row => ({ visionId: row.visionId, measures: ['released_tasks'] as const }))
        )
      case 'mission':
        return Effect.gen(function* () {
          const [found] = yield* db
            .select({
              visionId: visions.id,
              visibility: visions.visibility,
              seen: sql<boolean>`${missionSeenBy(visionColumns, missionColumns)}`
            })
            .from(missions)
            .innerJoin(
              visions,
              eq(visions.id, scope.visionId === undefined ? missions.visionId : sql`${scope.visionId}`)
            )
            .where(eq(missions.id, scope.missionId))

          if (found === undefined) return []

          const changed =
            scope.before === undefined
              ? found.seen
              : found.seen !== (yield* seenUnder(found.visionId, found.visibility, scope.before))

          const reached: Reach[] = changed ? [{ visionId: found.visionId }] : []

          if (scope.before === undefined) return reached

          // Other Visions' Builds with Runs below them of the Mission's Tasks.
          const below = yield* db
            .selectDistinct({
              visionId: visions.id,
              visibility: visions.visibility,
              seen: sql<boolean>`${missionSeenBy(visionColumns, missionColumns)}`
            })
            .from(missions)
            .innerJoin(
              visions,
              sql`EXISTS (WITH RECURSIVE below(id) AS (SELECT part.id FROM runs AS part JOIN tasks AS part_task ON part_task.id = part.task_id WHERE part_task.mission_id = ${missions.id} AND part.parent_run_id IS NOT NULL UNION SELECT above.parent_run_id FROM runs AS above JOIN below ON above.id = below.id WHERE above.parent_run_id IS NOT NULL) SELECT 1 FROM below JOIN runs AS build ON build.id = below.id AND build.loop_id = ${buildLoopId} JOIN tasks AS built ON built.id = build.task_id JOIN missions AS built_mission ON built_mission.id = built.mission_id WHERE built_mission.vision_id = ${visions.id})`
            )
            .where(and(eq(missions.id, scope.missionId), ne(visions.id, found.visionId)))

          for (const { visibility, seen, visionId } of below)
            if (seen !== (yield* seenUnder(visionId, visibility, scope.before)))
              reached.push({ visionId, measures: ['build_finish_rate'] })

          return reached
        })
      case 'team':
        return Effect.gen(function* () {
          const ownTeam = alias(teams, 'own_team')
          const seen = sql<boolean>`${teamSeenBy(visionColumns, teamColumns)}`
          const columns = { visionId: visions.id, visibility: visions.visibility, seen }
          const inSeenMission = missionSeenBy(visionColumns, missionColumns)

          const worked = db
            .selectDistinct(columns)
            .from(teams)
            .innerJoin(tasks, eq(tasks.teamId, teams.id))
            .innerJoin(missions, eq(missions.id, tasks.missionId))
            .innerJoin(visions, eq(visions.id, missions.visionId))
            .where(and(eq(teams.id, scope.teamId), inSeenMission))

          // Its Builds, or Runs below a Build, of a Task in another Team.
          const built = db
            .selectDistinct(columns)
            .from(teams)
            .innerJoin(
              tasks,
              sql`EXISTS (SELECT 1 FROM runs AS team_build WHERE team_build.task_id = ${tasks.id} AND team_build.loop_id = ${buildLoopId} AND (team_build.team_id = ${teams.id} OR EXISTS (WITH RECURSIVE below(id, team_id, task_id) AS (SELECT part.id, part.team_id, part.task_id FROM runs AS part WHERE part.parent_run_id = team_build.id UNION ALL SELECT deeper.id, deeper.team_id, deeper.task_id FROM runs AS deeper JOIN below ON deeper.parent_run_id = below.id) SELECT 1 FROM below LEFT JOIN tasks AS below_task ON below_task.id = below.task_id WHERE below.team_id = ${teams.id} OR below_task.team_id = ${teams.id})))`
            )
            .innerJoin(ownTeam, eq(ownTeam.id, tasks.teamId))
            .innerJoin(missions, eq(missions.id, tasks.missionId))
            .innerJoin(visions, eq(visions.id, missions.visionId))
            .where(
              and(
                eq(teams.id, scope.teamId),
                inSeenMission,
                teamSeenBy(visionColumns, { id: sql`${ownTeam.id}`, visibility: sql`${ownTeam.visibility}` })
              )
            )

          // Releases of its Tasks, or delivered through its Releases or ChangeRequests, in the Missions they record.
          const released = db
            .selectDistinct(columns)
            .from(teams)
            .innerJoin(taskReleases, isNull(taskReleases.revertedAt))
            .innerJoin(tasks, eq(tasks.id, taskReleases.taskId))
            .innerJoin(missions, eq(missions.id, taskReleases.missionId))
            .innerJoin(visions, eq(visions.id, missions.visionId))
            .where(
              and(
                eq(teams.id, scope.teamId),
                inSeenMission,
                sql`(${tasks.teamId} = ${teams.id} OR ${teams.id} IN ${deliveryTeamsOf('task_releases')})`
              )
            )

          const found: (Reach & { readonly visibility: 'workspace' | 'private'; readonly seen: boolean })[] = [
            ...(yield* worked),
            ...(yield* built).map(row => ({ ...row, measures: ['build_finish_rate'] as const })),
            ...(yield* released).map(row => ({ ...row, measures: ['released_tasks'] as const }))
          ]

          const reached: Reach[] = []

          for (const { visibility, seen, ...reach } of found)
            if (seen !== (yield* seenUnder(reach.visionId, visibility, scope.before))) reached.push(reach)

          return reached
        })
      case 'taskType':
        return Effect.map(
          db
            .selectDistinct({ visionId: visions.id })
            .from(tasks)
            .innerJoin(missions, eq(missions.id, tasks.missionId))
            .innerJoin(visions, eq(visions.id, missions.visionId))
            .innerJoin(teams, eq(teams.id, tasks.teamId))
            .where(
              and(
                eq(tasks.typeId, scope.typeId),
                missionSeenBy(visionColumns, missionColumns),
                teamSeenBy(visionColumns, teamColumns)
              )
            ),
          rows => rows.map(row => ({ visionId: row.visionId }))
        )
    }
  }

  /** The Vision's Missions, Tasks, Runs and releases every reader of it can see, as they were at `at`. */
  const populationOf = (vision: ReadVision, keys: ReadonlySet<CatalogMeasureKey>, at: Date) =>
    Effect.gen(function* () {
      const reader = visionRefOf(vision)

      const seenMissions = yield* db
        .select({ id: missions.id, visibility: missions.visibility })
        .from(missions)
        .where(and(eq(missions.visionId, vision.id), missionSeenBy(reader, missionColumns)))

      if (seenMissions.length === 0) return undefined

      const missionIds = seenMissions.map(mission => mission.id)

      const found = yield* db
        .select({
          id: tasks.id,
          teamId: teams.id,
          teamVisibility: teams.visibility,
          stateCategory: tasks.stateCategory,
          isBug: sql<boolean>`EXISTS (SELECT 1 FROM task_types WHERE task_types.id = ${tasks.typeId} AND task_types.outcome = 'bug')`,
          completedAt: sql<number | null>`extract(epoch FROM ${tasks.completedAt})::float8`
        })
        .from(tasks)
        .innerJoin(teams, eq(teams.id, tasks.teamId))
        .where(and(inArray(tasks.missionId, missionIds), teamSeenBy(reader, teamColumns)))

      const taskIds = found.map(task => task.id)

      const needsMoves = keys.has('task_lead_time') || keys.has('open_bugs')

      const movesOf = yield* taskMovesOf(db, needsMoves ? taskIds : [], at)

      const runTeams = alias(teams, 'run_teams')

      const builds =
        !keys.has('build_finish_rate') || taskIds.length === 0
          ? []
          : yield* db
              .select({
                id: runs.id,
                status: runs.status,
                partial: sql<boolean>`${missingPartsWhere((_, run) => runSeenBy(reader, run))}`,
                teamId: runTeams.id,
                teamVisibility: runTeams.visibility,
                endedAt: sql<number>`extract(epoch FROM coalesce(${runs.completedAt}, ${runs.updatedAt}))::float8`
              })
              .from(runs)
              .leftJoin(runTeams, eq(runTeams.id, runs.teamId))
              .where(
                and(
                  inArray(runs.taskId, taskIds),
                  eq(runs.loopId, buildLoopId),
                  inArray(runs.status, ['completed', 'failed', 'expired']),
                  teamIdSeenBy(reader, sql`${runs.teamId}`)
                )
              )

      const released = !keys.has('released_tasks')
        ? []
        : yield* db
            .select({
              id: taskReleases.id,
              teamId: teams.id,
              teamVisibility: teams.visibility,
              releasedAt: sql<number>`extract(epoch FROM ${taskReleases.releasedAt})::float8`,
              revertedAt: sql<number | null>`extract(epoch FROM ${taskReleases.revertedAt})::float8`
            })
            .from(taskReleases)
            .innerJoin(tasks, eq(tasks.id, taskReleases.taskId))
            .innerJoin(teams, eq(teams.id, tasks.teamId))
            .where(
              and(
                inArray(taskReleases.missionId, missionIds),
                teamSeenBy(reader, teamColumns),
                releaseSeenBy(reader, 'task_releases')
              )
            )

      const population: CatalogPopulation = {
        builds: builds.map((run): CatalogRun => ({
          outcome: run.status === 'completed' ? (run.partial ? 'partial' : 'succeeded') : 'failed',
          endedAt: epoch(run.endedAt)
        })),
        tasks: found.flatMap((task): CatalogTask[] => {
          const then = taskAt(
            {
              isBug: Boolean(task.isBug),
              stateCategory: task.stateCategory,
              completedAt: task.completedAt === null ? undefined : epoch(task.completedAt)
            },
            movesOf.get(task.id) ?? [],
            at
          )

          return then === undefined ? [] : [then]
        }),
        releases: released.map(row => ({
          releasedAt: epoch(row.releasedAt),
          revertedAt: row.revertedAt === null ? undefined : epoch(row.revertedAt)
        }))
      }

      type Part = { readonly kind: 'mission' | 'team'; readonly id: string; readonly visibility: string }

      // The Runs below a Build its readers see make it read partial; each is of a Team, and maybe of a Task.
      const parts =
        builds.length === 0
          ? []
          : (yield* db.execute<Part>(
              sql`WITH RECURSIVE below(id, team_id, task_id) AS (SELECT part.id, part.team_id, part.task_id FROM runs AS part WHERE part.parent_run_id IN (${sql.join(
                builds.map(run => sql`${run.id}`),
                sql`, `
              )}) UNION SELECT deeper.id, deeper.team_id, deeper.task_id FROM runs AS deeper JOIN below ON deeper.parent_run_id = below.id), seen AS (SELECT * FROM below WHERE ${runSeenBy(reader, 'below')}) SELECT 'team' AS kind, part_team.id, part_team.visibility FROM seen JOIN teams AS part_team ON part_team.id = seen.team_id UNION SELECT 'team', part_team.id, part_team.visibility FROM seen JOIN tasks AS part_task ON part_task.id = seen.task_id JOIN teams AS part_team ON part_team.id = part_task.team_id UNION SELECT 'mission', part_mission.id, part_mission.visibility FROM seen JOIN tasks AS part_task ON part_task.id = seen.task_id JOIN missions AS part_mission ON part_mission.id = part_task.mission_id`
            )).rows

      const delivery =
        released.length === 0
          ? []
          : (yield* db.execute<Part>(
              sql`SELECT DISTINCT 'team' AS kind, delivery_team.id, delivery_team.visibility FROM task_releases AS released CROSS JOIN LATERAL ${deliveryTeamsOf('released')} AS delivery(team_id) JOIN teams AS delivery_team ON delivery_team.id = delivery.team_id WHERE released.id IN (${sql.join(
                released.map(row => sql`${row.id}`),
                sql`, `
              )})`
            )).rows

      const teamPart = (row: { readonly teamId: string | null; readonly teamVisibility: string | null }): Part[] =>
        row.teamId === null ? [] : [{ kind: 'team', id: row.teamId, visibility: row.teamVisibility ?? 'workspace' }]

      const partsOf: Record<CatalogMeasureKey, readonly Part[]> = {
        build_finish_rate: [...builds.flatMap(teamPart), ...parts],
        task_lead_time: [],
        open_bugs: [],
        released_tasks: [...released.flatMap(teamPart), ...delivery]
      }

      // Each measure keeps only what it was computed from, so losing sight of another measure's sources hides none.
      const sourcesOf = (key: CatalogMeasureKey): CatalogValueSource[] => {
        const kept = new Map<string, CatalogValueSource>()

        for (const part of [
          ...seenMissions.map((mission): Part => ({ kind: 'mission', ...mission })),
          ...found.flatMap(teamPart),
          ...partsOf[key]
        ])
          kept.set(`${part.kind}:${part.id}`, { kind: part.kind, id: part.id, private: part.visibility === 'private' })

        return [...kept.values()]
      }

      return { population, sourcesOf }
    })

  /** Whether the measure had not yet handled the key, marking it handled at `handledAt`. */
  const firstHandling = (measureId: string, key: string, handledAt: Date) =>
    Effect.gen(function* () {
      const handled = yield* db
        .insert(visionMeasureTriggers)
        .values({ measureId, triggerKey: key, handledAt })
        .onConflictDoNothing()
        .returning({ measureId: visionMeasureTriggers.measureId })

      return handled.length > 0
    })

  const handledAny = (measureId: string, keys: readonly string[]) =>
    Effect.map(
      db
        .select({ measureId: visionMeasureTriggers.measureId })
        .from(visionMeasureTriggers)
        .where(
          and(eq(visionMeasureTriggers.measureId, measureId), inArray(visionMeasureTriggers.triggerKey, [...keys]))
        )
        .limit(1),
      rows => rows.length > 0
    )

  const unreadableKey = (trigger: CatalogTrigger) => `${unreadablePrefix}${trigger.key}`

  /** Whether a change the population cannot read as of an earlier time reached the measure after `at`. */
  const changedSince = (measureId: string, at: Date) =>
    Effect.map(
      db
        .select({ measureId: visionMeasureTriggers.measureId })
        .from(visionMeasureTriggers)
        .where(
          and(
            eq(visionMeasureTriggers.measureId, measureId),
            sql`starts_with(${visionMeasureTriggers.triggerKey}, ${unreadablePrefix})`,
            gt(visionMeasureTriggers.handledAt, at)
          )
        )
        .limit(1),
      rows => rows.length > 0
    )

  /** The Vision and its population for the measures at `at`; none when it has no Mission every reader of it sees. */
  const readFor = (visionId: string, locked: readonly Measure[], at: Date) =>
    Effect.gen(function* () {
      const vision = yield* visionOf(visionId)

      if (vision === undefined) return undefined

      const keys = new Set(locked.flatMap(measure => (measure.source === 'recorded' ? [] : [measure.source])))
      const read = yield* populationOf(vision, keys, at)

      return read === undefined ? undefined : { vision, ...read }
    })

  type VisionRead = NonNullable<Effect.Success<ReturnType<typeof readFor>>>

  /** Records the locked measure's value when it differs from its newest, from what was read after the lock. */
  const recordLocked = (
    { vision, population, sourcesOf }: VisionRead,
    measure: Measure,
    trigger: Pick<CatalogTrigger, 'key' | 'at'>
  ) =>
    Effect.gen(function* () {
      if (measure.source === 'recorded') return

      const value = catalogValue(measure.source, population, {
        window: measure.windowSeconds === undefined ? 'auto' : { seconds: measure.windowSeconds },
        lastActivatedAt: vision.lastActivatedAt ?? undefined,
        at: trigger.at
      })

      if (value === undefined) return

      const newestKept = Option.getOrUndefined(yield* measures.newest(measure.id))

      if (newestKept?.value === value) return

      yield* keepValue(measures, admission, {
        workspaceId: vision.workspaceId,
        measure,
        valueId: `catalog-${measure.id}-${trigger.key}`,
        newestKept,
        value: { value, at: trigger.at, recordedAt: yield* currentDate, recorder: kitman },
        sources: sourcesOf(measure.source)
      })
    })

  const recordedAutomatically = (measure: Measure, keys: ReadonlySet<CatalogMeasureKey>) =>
    measure.source !== 'recorded' && keys.has(measure.source) && measure.recordScheduleId === undefined

  /** Locks the Vision's measures the trigger moves, then reads their facts, so a later trigger sees this one's. */
  const recordVision = (visionId: string, trigger: CatalogTrigger) =>
    Effect.gen(function* () {
      const keys = new Set(trigger.measures)
      const ofVision = yield* measures.ofVision(VisionId.make(visionId))

      // A Schedule fire handled after this change cannot read the population it had.
      if (trigger.readAsOf !== true)
        for (const measure of ofVision)
          if (measure.source !== 'recorded' && keys.has(measure.source) && measure.recordScheduleId !== undefined)
            yield* firstHandling(measure.id, unreadableKey(trigger), yield* currentDate)

      const chosen = ofVision
        .filter(measure => recordedAutomatically(measure, keys))
        .toSorted((a, b) => a.id.localeCompare(b.id))

      const locked: Measure[] = []

      for (const found of chosen) {
        const measure = Option.getOrUndefined(yield* measures.lock(found.visionId, found.id))

        if (measure !== undefined && recordedAutomatically(measure, keys)) locked.push(measure)
      }

      if (locked.length === 0) return

      const read = yield* readFor(visionId, locked, trigger.at)

      // Marked handled, a trigger that found nothing to count would later read as a value Kitman missed.
      if (read === undefined) return

      for (const measure of locked)
        if (yield* firstHandling(measure.id, trigger.key, yield* currentDate))
          yield* recordLocked(read, measure, trigger)
    })

  const awaited = (visionId: string) =>
    Effect.gen(function* () {
      const vision = yield* visionOf(visionId)

      const handled = sql`FROM vision_measure_triggers AS handled WHERE handled.measure_id = ${visionMeasures.id} AND NOT starts_with(handled.trigger_key, ${skippedPrefix})`

      const rows = yield* db
        .select({
          id: visionMeasures.id,
          source: visionMeasures.source,
          windowSeconds: visionMeasures.windowSeconds,
          recordScheduleId: visionMeasures.recordScheduleId,
          addedAt: sql<number>`extract(epoch FROM ${visionMeasures.createdAt})::float8`,
          lastFiredAt: sql<
            number | null
          >`(SELECT extract(epoch FROM max(handled.handled_at))::float8 ${handled} AND starts_with(handled.trigger_key, ${firedPrefix}))`,
          recomputed: sql<boolean>`EXISTS (SELECT 1 ${handled} AND NOT starts_with(handled.trigger_key, ${unreadablePrefix}))`
        })
        .from(visionMeasures)
        .where(and(eq(visionMeasures.visionId, visionId), eq(visionMeasures.valueCount, 0)))

      const valueless = rows.flatMap(({ source, ...row }) => {
        const key = allCatalogMeasures.find(catalogKey => catalogKey === source)

        return key === undefined ? [] : [{ ...row, key }]
      })

      if (vision === undefined || valueless.length === 0) return new Map<string, CatalogAwait>()

      type Valueless = (typeof valueless)[number]

      const now = yield* currentDate
      const current = yield* populationOf(vision, new Set(valueless.map(({ key }) => key)), now)

      const overdueAt = (measure: Valueless, read: typeof current, at: Date) =>
        read === undefined
          ? undefined
          : catalogOverdueReason(measure.key, read.population, {
              window: measure.windowSeconds === null ? 'auto' : { seconds: measure.windowSeconds },
              lastActivatedAt: vision.lastActivatedAt ?? undefined,
              addedAt: epoch(measure.addedAt),
              at,
              recomputed: measure.recomputed
            })

      /** Why the fire should have recorded a value; unknown, so none, once a change hides the population it had. */
      const missedAt = (measure: Valueless, firedAt: Date) =>
        Effect.gen(function* () {
          if (yield* changedSince(measure.id, firedAt)) return undefined

          return overdueAt(measure, yield* populationOf(vision, new Set([measure.key]), firedAt), firedAt)
        })

      const reasonOf = (measure: Valueless, missed: string | undefined): CatalogAwait => {
        const due = overdueAt(measure, current, now)

        if (measure.recordScheduleId === null)
          return due === undefined ? { reason: 'no_change' } : { reason: 'overdue', overdueReason: due }

        if (measure.lastFiredAt === null) return { reason: 'awaiting_schedule' }

        if (missed !== undefined) return { reason: 'overdue', overdueReason: missed }

        return { reason: due === undefined ? 'no_change' : 'awaiting_schedule' }
      }

      const reasons = new Map<string, CatalogAwait>()

      for (const measure of valueless) {
        const missed =
          measure.recordScheduleId === null || measure.lastFiredAt === null
            ? undefined
            : yield* missedAt(measure, epoch(measure.lastFiredAt))

        reasons.set(measure.id, reasonOf(measure, missed))
      }

      return reasons
    }).pipe(Effect.orDie)

  return CatalogMeasures.of({
    awaited,
    recompute: (scopes, trigger) =>
      Effect.gen(function* () {
        const reached = new Map<string, Set<CatalogMeasureKey>>()

        for (const scope of scopes)
          for (const reach of yield* visionsFor(scope)) {
            const { visionId } = reach
            const moved = 'measures' in reach ? reach.measures : undefined
            const keys = reached.get(visionId) ?? new Set()

            for (const key of trigger.measures) if (moved === undefined || moved.includes(key)) keys.add(key)

            reached.set(visionId, keys)
          }

        const recomputed = [...reached].filter(([, keys]) => keys.size > 0).toSorted(([a], [b]) => a.localeCompare(b))

        if (recomputed.length === 0) return

        yield* gatherBeforeCommit(
          recordings,
          Effect.forEach(
            recomputed,
            ([visionId, keys]) =>
              recordVision(visionId, { ...trigger, measures: [...keys] }).pipe(
                Effect.provideService(TeamReader, undefined),
                Effect.orDie
              ),
            { discard: true }
          )
        )
      }).pipe(Effect.orDie),
    recordScheduled: input =>
      Effect.gen(function* () {
        const [found] = yield* db
          .select({ id: visionMeasures.id, visionId: visionMeasures.visionId })
          .from(visionMeasures)
          .where(eq(visionMeasures.recordScheduleId, input.scheduleId))

        if (found === undefined) return

        const measure = Option.getOrUndefined(
          yield* measures.lock(VisionId.make(found.visionId), MeasureId.make(found.id))
        )

        if (measure === undefined || measure.source === 'recorded' || measure.recordScheduleId !== input.scheduleId)
          return

        // Read under the measure's lock, which a change of its Schedule holds while it publishes a version.
        const [current] = yield* db
          .select({ id: scheduleVersions.id, status: scheduleVersions.status })
          .from(scheduleVersions)
          .where(and(eq(scheduleVersions.scheduleId, input.scheduleId), ne(scheduleVersions.status, 'draft')))
          .orderBy(desc(scheduleVersions.version))
          .limit(1)

        if (current?.id !== input.versionId || current.status !== 'published') return

        const key = `${firedPrefix}${input.fireKey}`
        const skippedKey = `${skippedPrefix}${input.fireKey}`

        if (yield* handledAny(measure.id, [key, skippedKey])) return

        const read = yield* readFor(found.visionId, [measure], input.at)

        // Asked after the read, so a change that reached it is seen.
        if (read === undefined || (yield* changedSince(measure.id, input.at))) {
          yield* firstHandling(measure.id, skippedKey, input.at)

          return
        }

        yield* firstHandling(measure.id, key, input.at)
        yield* recordLocked(read, measure, { key, at: input.at })
      }).pipe(Effect.provideService(TeamReader, undefined), Effect.orDie)
  })
})

export const CatalogMeasuresLive = Layer.effect(CatalogMeasures, makeCatalogMeasures)
