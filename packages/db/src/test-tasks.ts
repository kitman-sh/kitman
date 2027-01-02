import { and, eq, sql } from 'drizzle-orm'
import type * as PgDrizzle from 'drizzle-orm/effect-postgres'
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import {
  labels,
  taskKeys,
  taskLabels,
  tasks,
  taskTeams,
  taskTypes,
  teamKeys,
  teams,
  workflowStates,
  type StateCategoryColumn
} from './schema'

type Database = Effect.Success<ReturnType<typeof PgDrizzle.makeWithDefaults>>

const workflow: readonly (readonly [string, StateCategoryColumn])[] = [
  ['Triage', 'triage'],
  ['Backlog', 'backlog'],
  ['Todo', 'unstarted'],
  ['Ready for agents', 'unstarted'],
  ['In Progress', 'started'],
  ['In Review', 'started'],
  ['Blocked', 'started'],
  ['Done', 'completed'],
  ['Canceled', 'canceled'],
  ['Duplicate', 'duplicate']
]

export type SeedState = (typeof workflow)[number][0]

/** The id `seedTeam` gives a Team's state. */
export const seededStateId = (teamId: string, state: SeedState) => `${teamId}:${state}`

/** The id `seedTask` gives the Workspace's Label named `name`, in any case. */
export const seededLabelId = (workspaceId: string, name: string) => `${workspaceId}:label:${name.toLowerCase()}`

/** A Team with the default workflow, as task management makes one, for tests to put Tasks in. */
export const seedTeam = (
  db: Database,
  input: { readonly workspaceId: string; readonly teamId: string; readonly key: string; readonly name?: string }
) =>
  Effect.gen(function* () {
    yield* db
      .insert(teams)
      .values({
        id: input.teamId,
        organizationId: input.workspaceId,
        name: input.name ?? input.key,
        createdAt: DateTime.toDateUtc(yield* DateTime.now)
      })
      .onConflictDoNothing()
    yield* db.insert(taskTeams).values({
      teamId: input.teamId,
      workspaceId: input.workspaceId,
      key: input.key,
      defaultStateId: seededStateId(input.teamId, 'Backlog'),
      milestoneMapping: {
        started: seededStateId(input.teamId, 'In Progress'),
        completed: seededStateId(input.teamId, 'In Review'),
        change_request_opened: seededStateId(input.teamId, 'In Review'),
        merged: seededStateId(input.teamId, 'Done'),
        blocked: seededStateId(input.teamId, 'Blocked')
      }
    })
    yield* db
      .insert(teamKeys)
      .values({ workspaceId: input.workspaceId, key: input.key, teamId: input.teamId, status: 'current' })
    yield* db.insert(workflowStates).values(
      workflow.map(([name, category], position) => ({
        id: seededStateId(input.teamId, name),
        teamId: input.teamId,
        name,
        category,
        position,
        color: '#94a3b8',
        agentPickup: name === 'Ready for agents'
      }))
    )
  })

/** A Task in a Team `seedTeam` made, keyed `key`-`number`, without the history a command would write. */
export const seedTask = (
  db: Database,
  input: {
    readonly id: string
    readonly workspaceId: string
    readonly teamId: string
    readonly key: string
    readonly number: number
    readonly repoBindingId?: string
    readonly title?: string
    readonly description?: string
    readonly acceptanceCriteria?: readonly string[]
    readonly promise?: string
    readonly outOfScope?: readonly string[]
    readonly plannedPaths?: readonly string[]
    readonly labels?: readonly string[]
    readonly state?: SeedState
    /** The Workspace's default Task Type when left out. */
    readonly typeName?: string
    readonly createdAt?: Date
  }
) =>
  Effect.gen(function* () {
    const state = input.state ?? 'Backlog'
    const category = workflow.find(([name]) => name === state)?.[1] ?? 'backlog'
    const taskKey = `${input.key}-${input.number}`

    const [type] = yield* db
      .select({ id: taskTypes.id })
      .from(taskTypes)
      .where(
        and(
          eq(taskTypes.workspaceId, input.workspaceId),
          input.typeName === undefined ? eq(taskTypes.isDefault, true) : eq(taskTypes.name, input.typeName)
        )
      )

    if (type === undefined) return yield* Effect.die(`Workspace ${input.workspaceId} has no such Task Type`)

    yield* db.insert(tasks).values({
      id: input.id,
      workspaceId: input.workspaceId,
      teamId: input.teamId,
      number: input.number,
      taskKey,
      repoBindingId: input.repoBindingId ?? null,
      title: input.title ?? `Task ${taskKey}`,
      description: input.description ?? null,
      acceptanceCriteriaJson: [...(input.acceptanceCriteria ?? [])],
      ...(input.promise === undefined ? undefined : { promise: input.promise }),
      outOfScopeJson: [...(input.outOfScope ?? [])],
      plannedPathsJson: [...(input.plannedPaths ?? [])],
      typeId: type.id,
      stateId: seededStateId(input.teamId, state),
      stateCategory: category,
      creatorActorType: 'system',
      creatorActorId: 'test',
      originJson: { kind: 'manual' },
      sortKey: input.number.toString().padStart(10, '0'),
      ...(input.createdAt === undefined ? undefined : { createdAt: input.createdAt, updatedAt: input.createdAt })
    })
    yield* db.insert(taskKeys).values({ workspaceId: input.workspaceId, key: taskKey, taskId: input.id, current: true })

    for (const name of input.labels ?? []) {
      const labelId = seededLabelId(input.workspaceId, name)

      yield* db
        .insert(labels)
        .values({ id: labelId, workspaceId: input.workspaceId, name, color: '#5e6ad2' })
        .onConflictDoNothing()
      yield* db.insert(taskLabels).values({ taskId: input.id, labelId }).onConflictDoNothing()
    }

    yield* db
      .update(taskTeams)
      .set({ nextTaskNumber: sql`greatest(${taskTeams.nextTaskNumber}, ${input.number + 1})` })
      .where(eq(taskTeams.teamId, input.teamId))
  })
