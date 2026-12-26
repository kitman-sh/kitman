import {
  type BranchTemplates,
  canonicalSha256,
  closesScope,
  type Event,
  DefaultEpicBranchTemplate,
  DefaultIsolatedChildBranchTemplate,
  DefaultStandardBranchTemplate,
  DeliveryTarget,
  type DeliveryBranches,
  type DeliveryTargetSetting,
  deliveryBranches,
  type EpicDelivery,
  layeredTarget,
  ReleaseDueProjectId,
  ReleaseScopeProjectFields,
  renderBranchTemplate,
  resolveDeliveryTarget,
  type ResolvedDeliveryTarget,
  SettingLayerProjectValue,
  type TargetBranchLayers
} from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import { currentDate } from '@kitman/core/time'
import {
  changeRequests,
  changeRequestTasks,
  missions,
  repoBindings,
  teamDeliverySettings,
  tasks,
  workspaceDeliverySettings
} from '@kitman/db'
import { and, eq, inArray, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { linked } from './change-request-tasks'
import { KitmanDb } from './db'
import { ApplicationNotFoundError } from './errors'
import type { Transaction } from './program-journal'
import type { Closing } from './release-trigger'
import { taskBranchLayers, tasksTargeting } from './target-branch'

type Reader = Pick<Transaction, 'select'>

const isTarget = Schema.is(DeliveryTarget)

const ScopedMission = Schema.Struct({
  releaseScope: Schema.Struct({ missionId: ReleaseScopeProjectFields.missionId })
})

const workspaceTarget = (tx: Reader, workspaceId: string) =>
  Effect.map(
    tx
      .select({ target: workspaceDeliverySettings.deliveryTarget })
      .from(workspaceDeliverySettings)
      .where(eq(workspaceDeliverySettings.workspaceId, workspaceId))
      .limit(1),
    ([row]) => row?.target ?? null
  )

const teamTarget = (tx: Reader, workspaceId: string, teamId: string | undefined) =>
  teamId === undefined
    ? Effect.succeed(null)
    : Effect.map(
        tx
          .select({ target: teamDeliverySettings.deliveryTarget })
          .from(teamDeliverySettings)
          .where(and(eq(teamDeliverySettings.teamId, teamId), eq(teamDeliverySettings.workspaceId, workspaceId)))
          .limit(1),
        ([row]) => row?.target ?? null
      )

const missionTarget = (tx: Reader, workspaceId: string, projectId: string | undefined | null) =>
  projectId === undefined || projectId === null
    ? Effect.succeed(null)
    : Effect.map(
        tx
          .select({ target: missions.deliveryTarget })
          .from(missions)
          .where(and(eq(missions.id, projectId), eq(missions.workspaceId, workspaceId)))
          .limit(1),
        ([row]) => row?.target ?? null
      )

/** Where delivery lands for work in a Team and Project, under a Run's own choice when it makes one. */
export const resolveDeliveryTargetIn = (
  tx: Reader,
  scope: {
    readonly workspaceId: string
    readonly teamId?: string | undefined
    readonly projectId?: string | undefined | null
    readonly run?: DeliveryTarget | undefined
  }
) =>
  Effect.gen(function* () {
    return resolveDeliveryTarget({
      run: scope.run,
      [SettingLayerProjectValue.literal]: yield* missionTarget(tx, scope.workspaceId, scope.projectId),
      team: yield* teamTarget(tx, scope.workspaceId, scope.teamId),
      workspace: yield* workspaceTarget(tx, scope.workspaceId)
    })
  })

/** A Team's branch templates, its defaults when it has no delivery settings. */
export const branchTemplatesOf = (tx: Reader, teamId: string | undefined | null) =>
  Effect.gen(function* () {
    const [row] =
      teamId === undefined || teamId === null
        ? []
        : yield* tx
            .select({
              standardBranchTemplate: teamDeliverySettings.standardBranchTemplate,
              epicBranchTemplate: teamDeliverySettings.epicBranchTemplate,
              isolatedChildBranchTemplate: teamDeliverySettings.isolatedChildBranchTemplate
            })
            .from(teamDeliverySettings)
            .where(eq(teamDeliverySettings.teamId, teamId))
            .limit(1)

    return {
      standard: row?.standardBranchTemplate ?? DefaultStandardBranchTemplate,
      epic: row?.epicBranchTemplate ?? DefaultEpicBranchTemplate,
      isolatedChild: row?.isolatedChildBranchTemplate ?? DefaultIsolatedChildBranchTemplate
    } satisfies BranchTemplates
  })

export const declares = (manifest: JsonValue, property: string) => {
  const input = RuntimeType.isJsonObject(manifest) ? manifest.input : undefined
  const properties = RuntimeType.isJsonObject(input) ? input.properties : undefined

  return RuntimeType.isJsonObject(properties) && properties[property] !== undefined
}

/** A Loop whose Input declares `deliversTo` delivers by the setting: Build, Review, Conductor, Release and Land epic. */
export const declaresDelivery = (manifest: JsonValue) => declares(manifest, 'deliversTo')

/** A Loop whose Input declares `landsEpic` works on its Task's epic branch and opens the epic's ChangeRequest. */
export const landsEpic = (manifest: JsonValue) => declares(manifest, 'landsEpic')

/**
 * A Loop whose Input declares `reverts` takes a merged ChangeRequest's change back out: the ChangeRequest its
 * `changeRequestId` names must be merged, and the Run starts from the branch it merged into, for no Task of it.
 */
export const reverts = (manifest: JsonValue) => declares(manifest, 'reverts')

type TaskRow = {
  readonly id: string
  readonly key: string
  readonly teamId: string
  readonly projectId: string | null
  readonly parentId: string | null
  readonly category: string
}

const taskRow = (tx: Reader, workspaceId: string, taskId: string) =>
  Effect.map(
    tx
      .select({
        id: tasks.id,
        key: tasks.taskKey,
        teamId: tasks.teamId,
        projectId: tasks.missionId,
        parentId: tasks.parentId,
        category: tasks.stateCategory
      })
      .from(tasks)
      .where(and(eq(tasks.id, taskId), eq(tasks.workspaceId, workspaceId)))
      .limit(1),
    ([row]): TaskRow | undefined => row
  )

const childrenOf = (tx: Reader, workspaceId: string, parentIds: readonly string[]) =>
  parentIds.length === 0
    ? Effect.succeed([])
    : tx
        .select({ id: tasks.id, category: tasks.stateCategory })
        .from(tasks)
        .where(and(inArray(tasks.parentId, [...parentIds]), eq(tasks.workspaceId, workspaceId)))

/** A Task's top-most ancestor, else the Task itself. */
const topOf = (tx: Reader, workspaceId: string, task: TaskRow) =>
  Effect.gen(function* () {
    let top = task
    const seen = new Set([task.id])

    while (top.parentId !== null && !seen.has(top.parentId)) {
      const parent = yield* taskRow(tx, workspaceId, top.parentId)

      if (parent === undefined) break
      seen.add(parent.id)
      top = parent
    }

    return top
  })

/** The epic a Task delivers through, given its top-most ancestor: that ancestor, else itself when it has sub-tasks. */
const epicUnder = (tx: Reader, workspaceId: string, task: TaskRow, top: TaskRow) =>
  top !== task
    ? Effect.succeed<TaskRow | undefined>(top)
    : Effect.map(childrenOf(tx, workspaceId, [task.id]), ([child]) => (child === undefined ? undefined : task))

/** The epic a Task delivers through: its top-most ancestor, else itself when it has sub-tasks. */
const epicOf = (tx: Reader, workspaceId: string, task: TaskRow) =>
  Effect.flatMap(topOf(tx, workspaceId, task), top => epicUnder(tx, workspaceId, task, top))

/** Whether every Task under the epic, at any depth, is done. */
const subTasksDone = (tx: Reader, workspaceId: string, epicId: string) =>
  Effect.gen(function* () {
    const categories: string[] = []
    const seen = new Set([epicId])
    let level: readonly string[] = [epicId]

    while (level.length > 0) {
      const children = (yield* childrenOf(tx, workspaceId, level)).filter(child => !seen.has(child.id))

      for (const child of children) {
        seen.add(child.id)
        categories.push(child.category)
      }

      level = children.map(child => child.id)
    }

    return closesScope(categories)
  })

/**
 * The Tasks among `taskIds` whose own epic branch `targetBranch` is: a ChangeRequest into it carries a sub-task's work,
 * or the epic's own, toward the epic, and moves none of the epic's milestones until its own ChangeRequest lands.
 */
export const epicsTargeted = (
  tx: Reader,
  workspaceId: string,
  taskIds: readonly string[],
  targetBranch: string | null | undefined
) =>
  Effect.gen(function* () {
    if (taskIds.length === 0 || targetBranch === undefined || targetBranch === null) return new Set<string>()

    const rows = yield* tx
      .select({ id: tasks.id, taskKey: tasks.taskKey, teamId: tasks.teamId })
      .from(tasks)
      .where(and(inArray(tasks.id, [...taskIds]), eq(tasks.workspaceId, workspaceId)))

    const targeted = new Set<string>()

    for (const row of rows)
      if (
        renderBranchTemplate((yield* branchTemplatesOf(tx, row.teamId)).epic, { epicTaskKey: row.taskKey }) ===
        targetBranch
      )
        targeted.add(row.id)

    return targeted
  })

/**
 * The Tasks among `taskIds` a merge into `targetBranch` lands: into the RepoBinding's default branch, into the Task's
 * own target branch, its Milestone's or its Project's, or a sub-task's into an epic branch of a Task above it. A merge into any other branch,
 * as an earlier Run's, reaches none of them.
 */
export const landedBy = (
  tx: Reader,
  workspaceId: string,
  taskIds: readonly string[],
  merged: { readonly repoBindingId: string | null; readonly targetBranch: string | null }
) =>
  Effect.gen(function* () {
    const { repoBindingId, targetBranch } = merged

    if (repoBindingId === null || targetBranch === null) return new Set(taskIds)

    const [binding] = yield* tx
      .select({ defaultBranch: repoBindings.defaultTargetBranch })
      .from(repoBindings)
      .where(eq(repoBindings.id, repoBindingId))
      .limit(1)

    if (binding === undefined || binding.defaultBranch === targetBranch || taskIds.length === 0) return new Set(taskIds)

    const landed = yield* tasksTargeting(tx, workspaceId, taskIds, targetBranch)

    for (const taskId of taskIds) {
      if (landed.has(taskId)) continue

      const seen = new Set([taskId])

      let [current] = yield* tx
        .select({ parentId: tasks.parentId })
        .from(tasks)
        .where(and(eq(tasks.id, taskId), eq(tasks.workspaceId, workspaceId)))

      while (current?.parentId !== null && current?.parentId !== undefined && !seen.has(current.parentId)) {
        seen.add(current.parentId)

        const [parent] = yield* tx
          .select({ parentId: tasks.parentId, taskKey: tasks.taskKey, teamId: tasks.teamId })
          .from(tasks)
          .where(and(eq(tasks.id, current.parentId), eq(tasks.workspaceId, workspaceId)))

        if (parent === undefined) break

        if (
          renderBranchTemplate((yield* branchTemplatesOf(tx, parent.teamId)).epic, { epicTaskKey: parent.taskKey }) ===
          targetBranch
        ) {
          landed.add(taskId)
          break
        }

        current = parent
      }
    }

    return landed
  })

type MissionTask = {
  readonly id: string
  readonly key: string
  readonly teamId: string
  readonly parentId: string | null
  readonly category: string
}

type PlacedTask = MissionTask & { readonly projectId: string | null }

/** Each Task of a Project and every ancestor it has, with its Project, read a level at a time. */
const withAncestors = (tx: Reader, workspaceId: string, projectId: string, listed: readonly MissionTask[]) =>
  Effect.gen(function* () {
    const known = new Map<string, PlacedTask>(listed.map(task => [task.id, { ...task, projectId }]))
    const asked = new Set<string>()
    let level: readonly MissionTask[] = listed

    for (;;) {
      const missing = [
        ...new Set(level.flatMap(task => (task.parentId === null || known.has(task.parentId) ? [] : [task.parentId])))
      ].filter(id => !asked.has(id))

      if (missing.length === 0) break

      for (const id of missing) asked.add(id)

      const parents = yield* tx
        .select({
          id: tasks.id,
          key: tasks.taskKey,
          teamId: tasks.teamId,
          projectId: tasks.missionId,
          parentId: tasks.parentId,
          category: tasks.stateCategory
        })
        .from(tasks)
        .where(and(inArray(tasks.id, missing), eq(tasks.workspaceId, workspaceId)))

      for (const parent of parents) known.set(parent.id, parent)
      level = parents
    }

    return known
  })

/**
 * The Tasks of a Project that deliver to an epic branch whose epic is not completed yet: their work is not on the
 * default branch, so no Release ships it before the epic lands. Each delivers by its epic's Project and Team. A sub-task whose merged ChangeRequest targets another
 * branch, as a Run's override to the default branch does, landed there and is not held, nor is a Task with its own
 * target branch.
 */
export const awaitingEpic = (
  tx: Reader,
  workspaceId: string,
  projectId: string,
  listed: readonly (MissionTask & { readonly targetBranch: string | null })[]
) =>
  Effect.gen(function* () {
    const held = new Map<string, string>()

    if (!listed.some(task => task.parentId !== null)) return new Set<string>()

    const known = yield* withAncestors(tx, workspaceId, projectId, listed)
    const targetOf = new Map<string, DeliveryTarget>()
    const epicBranchOf = new Map<string, string>()

    for (const task of listed) {
      // A Task with its own target branch delivers there, not to its epic's branch.
      if (task.targetBranch !== null) continue

      let epic: PlacedTask = { ...task, projectId }
      const seen = new Set([task.id])

      while (epic.parentId !== null && !seen.has(epic.parentId)) {
        const parent = known.get(epic.parentId)

        if (parent === undefined) break
        seen.add(parent.id)
        epic = parent
      }

      if (epic.id === task.id || epic.category === 'completed') continue

      if (!targetOf.has(epic.id))
        targetOf.set(
          epic.id,
          (yield* resolveDeliveryTargetIn(tx, { workspaceId, teamId: epic.teamId, projectId: epic.projectId })).target
        )

      if (targetOf.get(epic.id) !== 'epic_branch') continue

      if (!epicBranchOf.has(epic.id))
        epicBranchOf.set(
          epic.id,
          renderBranchTemplate((yield* branchTemplatesOf(tx, epic.teamId)).epic, { epicTaskKey: epic.key })
        )

      held.set(task.id, epicBranchOf.get(epic.id) ?? '')
    }

    if (held.size === 0) return new Set<string>()

    const merged = yield* tx
      .select({ taskId: changeRequestTasks.taskId, targetBranch: changeRequests.targetBranch })
      .from(changeRequestTasks)
      .innerJoin(changeRequests, eq(changeRequests.id, changeRequestTasks.changeRequestId))
      .where(
        and(
          inArray(changeRequestTasks.taskId, [...held.keys()]),
          eq(changeRequests.workspaceId, workspaceId),
          eq(changeRequests.status, 'merged'),
          linked
        )
      )

    // Released only when every merged ChangeRequest went elsewhere, as a hotfix to the default branch does.
    const released = new Set(merged.map(({ taskId }) => taskId))

    for (const { taskId, targetBranch } of merged) if (held.get(taskId) === targetBranch) released.delete(taskId)

    return new Set([...held.keys()].filter(taskId => !released.has(taskId)))
  })

/** The Tasks under an epic, at any depth, as Closings when they are done, so a Release waiting on the epic sees them. */
export const landedWithEpic = (tx: Reader, closing: Closing) =>
  Effect.gen(function* () {
    const { workspaceId } = closing.task
    const landed: Closing[] = []
    const seen = new Set([closing.task.id])
    let level: readonly string[] = [closing.task.id]

    while (level.length > 0) {
      const children = (yield* tx
        .select({
          id: tasks.id,
          teamId: tasks.teamId,
          stateCategory: tasks.stateCategory,
          projectId: tasks.missionId,
          milestoneId: tasks.milestoneId
        })
        .from(tasks)
        .where(and(inArray(tasks.parentId, [...level]), eq(tasks.workspaceId, workspaceId)))).filter(
        child => !seen.has(child.id)
      )

      for (const child of children) {
        seen.add(child.id)
        landed.push({
          at: closing.at,
          task: {
            id: child.id,
            workspaceId,
            teamId: child.teamId,
            stateCategory: child.stateCategory,
            ...(child.projectId === null ? undefined : { projectId: child.projectId }),
            ...(child.milestoneId === null ? undefined : { milestoneId: child.milestoneId })
          }
        })
      }

      level = children.map(child => child.id)
    }

    return landed
  })

/** The Event Kitman records when the last of an epic's sub-tasks closes under epic delivery; Land epic starts on it. */
export const epicReadyEvent = 'epic.ready'

const readyEvent = (epic: TaskRow, workspaceId: string, at: Date): Event => {
  const time = at.toISOString()
  const scope = `epic_ready:${epic.id}`
  const id = `${scope}:${time}`.replaceAll('_', '-')
  const producer = { kind: 'task_management', id: workspaceId }
  const data = { taskId: epic.id, key: epic.key }

  return {
    contractVersion: 'run.v1',
    id,
    workspaceId,
    teamId: epic.teamId,
    sourceKind: 'domain',
    eventType: epicReadyEvent,
    source: {
      kind: 'domain',
      producer,
      transactionId: id,
      eventId: id,
      aggregate: { kind: 'task', id: epic.id },
      aggregateVersion: 1
    },
    auth: { mode: 'transactional_outbox', producer, transactionId: id },
    subject: { kind: 'task', id: epic.id },
    correlation: { taskId: epic.id },
    occurredAt: time,
    receivedAt: time,
    ordering: { key: `task:${epic.id}`, guarantee: 'transaction', gapPolicy: 'process_arrival' },
    payload: {
      schema: {
        kind: 'typebox_ref',
        name: epicReadyEvent,
        version: '1',
        sha256: canonicalSha256({ eventType: epicReadyEvent, version: '1' })
      },
      data,
      digest: canonicalSha256(data)
    },
    deduplication: { scope, keyDigest: canonicalSha256(time), basis: 'transaction_event' },
    createdAt: time
  }
}

/**
 * The `epic.ready` Events a transaction's Tasks record as they close the last open sub-task of an epic that lands on
 * its epic branch. Run before commit, after every Task write, it holds a lock per epic that the last of two
 * transactions closing sub-tasks together waits on, and so sees the other.
 */
export const epicReadyIn = (tx: Transaction, closings: readonly Closing[]) =>
  Effect.gen(function* () {
    const last = new Map<string, { readonly workspaceId: string; readonly at: Date }>()

    for (const closing of closings) {
      if (!['completed', 'canceled', 'duplicate'].includes(closing.task.stateCategory)) continue
      const task = yield* taskRow(tx, closing.task.workspaceId, closing.task.id)

      if (task === undefined || task.parentId === null) continue
      const epic = yield* epicOf(tx, closing.task.workspaceId, task)

      if (epic === undefined) continue
      last.delete(epic.id)
      last.set(epic.id, { workspaceId: closing.task.workspaceId, at: closing.at })
    }

    const ready: Event[] = []

    for (const [epicId, { workspaceId, at }] of last) {
      yield* tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`epic_ready:${epicId}`}, 0))`)
      const epic = yield* taskRow(tx, workspaceId, epicId)

      if (epic === undefined || epic.category === 'completed') continue

      const { target } = yield* resolveDeliveryTargetIn(tx, {
        workspaceId,
        teamId: epic.teamId,
        projectId: epic.projectId
      })

      if (target === 'epic_branch' && (yield* subTasksDone(tx, workspaceId, epicId)))
        ready.push(readyEvent(epic, workspaceId, at))
    }

    return ready
  })

/** The Project a taskless Run names, as a Release that release.due starts does. */
const namedMission = (input: JsonObject) =>
  Option.getOrUndefined(Schema.decodeUnknownOption(ReleaseDueProjectId)(input))?.missionId ??
  Option.getOrUndefined(Schema.decodeUnknownOption(ScopedMission)(input))?.releaseScope.missionId

/** What a delivering Run is told and where it works. */
export type Delivery = {
  readonly input: JsonValue | undefined
  /** The Run's branch and base, when its Task names them; left out for a Run with no Task key. */
  readonly branches?: DeliveryBranches & { readonly shared: boolean }
}

/**
 * A Loop whose Input declares `deliversTo` is given where its delivery lands and the layer it came from: the Input's
 * `deliveryTarget` when it sets one, else the Task's Project, the Team, then the Workspace; a sub-task's are its epic's,
 * so it lands where its epic does, whenever it was put under it. Under epic delivery it is
 * also given its Task's epic, and its branches come from the Team's templates: a sub-task's from the epic branch,
 * unless it names its own target branch. `layers` are the Task's target branches, left out where none apply.
 */
export const withDelivery = (
  tx: Reader,
  run: {
    readonly workspaceId: string
    readonly teamId?: string | undefined
    readonly taskId?: string | undefined
    readonly manifest: JsonValue
    readonly defaultBranch?: string | undefined
    readonly layers?: TargetBranchLayers | undefined
  },
  input: JsonValue | undefined
) =>
  Effect.gen(function* () {
    const task = run.taskId === undefined ? undefined : yield* taskRow(tx, run.workspaceId, run.taskId)

    if (!declaresDelivery(run.manifest) || !RuntimeType.isJsonObject(input)) {
      if (task === undefined) return { input } satisfies Delivery

      const templates = yield* branchTemplatesOf(tx, task.teamId)

      return {
        input,
        branches: { branch: renderBranchTemplate(templates.standard, { taskKey: task.key }), shared: false }
      } satisfies Delivery
    }

    const own = isTarget(input.deliveryTarget) ? input.deliveryTarget : undefined
    // Kitman sets these; a caller's own never stand.
    const { epic: _epic, deliversTo: _deliversTo, ...requested } = input

    const top = task === undefined ? undefined : yield* topOf(tx, run.workspaceId, task)
    const above = top === undefined || top === task ? undefined : top

    const deliversTo: ResolvedDeliveryTarget = yield* resolveDeliveryTargetIn(tx, {
      workspaceId: run.workspaceId,
      teamId: above?.teamId ?? run.teamId,
      projectId: above === undefined ? (task === undefined ? namedMission(input) : task.projectId) : above.projectId,
      run: own
    })

    if (task === undefined || top === undefined) return { input: { ...requested, deliversTo } } satisfies Delivery

    const epicOfTask =
      deliversTo.target === 'epic_branch' ? yield* epicUnder(tx, run.workspaceId, task, top) : undefined

    const ownTarget = epicOfTask?.id !== task.id && layeredTarget(run.layers ?? {})?.layer === 'task'
    const epicTask = ownTarget ? undefined : epicOfTask
    const lands = landsEpic(run.manifest)

    const branches = deliveryBranches(yield* branchTemplatesOf(tx, task.teamId), deliversTo.target, {
      key: task.key,
      epicKey: epicTask?.key,
      landsEpic: lands
    })

    if (epicTask === undefined || run.defaultBranch === undefined)
      return { input: { ...requested, deliversTo }, branches: { ...branches, shared: false } } satisfies Delivery

    const epicBranch = renderBranchTemplate((yield* branchTemplatesOf(tx, epicTask.teamId)).epic, {
      epicTaskKey: epicTask.key
    })

    const epicLayers =
      run.layers === undefined || epicTask.id === task.id
        ? run.layers
        : yield* taskBranchLayers(tx, run.workspaceId, epicTask.id)

    const epic = {
      taskId: epicTask.id,
      key: epicTask.key,
      branch: epicBranch,
      defaultBranch: layeredTarget(epicLayers ?? {})?.branch ?? run.defaultBranch,
      subTasksDone: yield* subTasksDone(tx, run.workspaceId, epicTask.id),
      done: closesScope([epicTask.category]),
      own: epicTask.id === task.id
    } satisfies EpicDelivery

    return {
      input: { ...requested, deliversTo, epic },
      branches: lands
        ? { branch: epicBranch, shared: true }
        : { branch: branches.branch, base: epicBranch, shared: false }
    } satisfies Delivery
  })

const settingOf = (target: DeliveryTarget | null, resolved?: ResolvedDeliveryTarget): DeliveryTargetSetting => ({
  target,
  ...(resolved === undefined ? undefined : { resolved })
})

/** Each layer's delivery target, read and set; a Project's own resolves with the Team's when a Team is named. */
export class DeliveryTargets extends Context.Service<
  DeliveryTargets,
  {
    readonly workspace: (workspaceId: string) => Effect.Effect<DeliveryTargetSetting, Error>
    readonly setWorkspace: (
      workspaceId: string,
      target: DeliveryTarget | null
    ) => Effect.Effect<DeliveryTargetSetting, Error>
    readonly team: (workspaceId: string, teamId: string) => Effect.Effect<DeliveryTargetSetting, Error>
    readonly setTeam: (
      workspaceId: string,
      teamId: string,
      target: DeliveryTarget | null
    ) => Effect.Effect<DeliveryTargetSetting, Error>
    readonly mission: (
      workspaceId: string,
      projectId: string,
      teamId?: string
    ) => Effect.Effect<DeliveryTargetSetting, Error>
    readonly setMission: (
      workspaceId: string,
      projectId: string,
      target: DeliveryTarget | null
    ) => Effect.Effect<DeliveryTargetSetting, Error>
  }
>()('DeliveryTargets') {}

export const DeliveryTargetsLive = Layer.effect(
  DeliveryTargets,
  Effect.gen(function* () {
    const db = yield* KitmanDb

    const workspace = (workspaceId: string) =>
      Effect.map(workspaceTarget(db, workspaceId), target =>
        settingOf(target ?? 'default_branch', resolveDeliveryTarget({ workspace: target }))
      )

    const team = (workspaceId: string, teamId: string) =>
      Effect.gen(function* () {
        const own = yield* teamTarget(db, workspaceId, teamId)

        return settingOf(own, yield* resolveDeliveryTargetIn(db, { workspaceId, teamId }))
      })

    const mission = (workspaceId: string, projectId: string, teamId?: string) =>
      Effect.gen(function* () {
        const [row] = yield* db
          .select({ target: missions.deliveryTarget })
          .from(missions)
          .where(and(eq(missions.id, projectId), eq(missions.workspaceId, workspaceId)))
          .limit(1)

        if (row === undefined) return yield* new ApplicationNotFoundError('Project not found')

        return settingOf(
          row.target,
          teamId === undefined && row.target === null
            ? undefined
            : yield* resolveDeliveryTargetIn(db, { workspaceId, projectId, teamId })
        )
      })

    return DeliveryTargets.of({
      workspace,
      setWorkspace: (workspaceId, target) =>
        Effect.gen(function* () {
          const now = yield* currentDate

          if (target === null)
            yield* db.delete(workspaceDeliverySettings).where(eq(workspaceDeliverySettings.workspaceId, workspaceId))
          else
            yield* db
              .insert(workspaceDeliverySettings)
              .values({ workspaceId, deliveryTarget: target })
              .onConflictDoUpdate({
                target: workspaceDeliverySettings.workspaceId,
                set: { deliveryTarget: target, updatedAt: now }
              })

          return yield* workspace(workspaceId)
        }),
      team,
      setTeam: (workspaceId, teamId, target) =>
        Effect.gen(function* () {
          const now = yield* currentDate

          yield* db
            .insert(teamDeliverySettings)
            .values({ teamId, workspaceId, deliveryTarget: target })
            .onConflictDoUpdate({
              target: teamDeliverySettings.teamId,
              set: { deliveryTarget: target, updatedAt: now }
            })

          return yield* team(workspaceId, teamId)
        }),
      mission,
      setMission: (workspaceId, projectId, target) =>
        Effect.gen(function* () {
          const now = yield* currentDate

          const updated = yield* db
            .update(missions)
            .set({ deliveryTarget: target, updatedAt: now })
            .where(and(eq(missions.id, projectId), eq(missions.workspaceId, workspaceId)))
            .returning({ id: missions.id })

          if (updated.length === 0) return yield* new ApplicationNotFoundError('Project not found')

          return yield* mission(workspaceId, projectId)
        })
    })
  })
)
