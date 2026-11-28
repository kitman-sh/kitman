import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import { Actor, RecordedActor } from './actor'
import { TaskId, TaskRelationId } from './ids'
import { RelationKind, type Task, TaskChangeCause, TaskRelated, TaskUnrelated } from './task'

/** A Task Relation between two Tasks of a Workspace, in any Teams. */
export class TaskRelation extends Schema.Class<TaskRelation>('TaskRelation')({
  id: TaskRelationId,
  workspaceId: Schema.String,
  kind: RelationKind,
  taskId: TaskId,
  relatedTaskId: TaskId,
  creator: RecordedActor,
  createdAt: Schema.Date
}) {}

/** `WaitingOn` in `@kitman/core`, which the domain may not import. */
export const TaskWaitingOn = Schema.Struct({ keys: Schema.Array(Schema.String), hidden: Schema.Int })

export type TaskWaitingOn = typeof TaskWaitingOn.Type

export type RelationEdge = Pick<TaskRelation, 'kind' | 'taskId' | 'relatedTaskId'>

const relationFields = {
  relationId: TaskRelationId,
  workspaceId: Schema.String,
  kind: RelationKind,
  taskId: TaskId,
  relatedTaskId: TaskId,
  actor: Actor,
  /** A person's change when left out. */
  cause: Schema.optionalKey(TaskChangeCause),
  at: Schema.Date
}

export class RelateTasks extends Schema.TaggedClass<RelateTasks>()('RelateTasks', relationFields) {}

export class UnrelateTasks extends Schema.TaggedClass<UnrelateTasks>()('UnrelateTasks', relationFields) {}

export class RelationToSelf extends Schema.TaggedError<RelationToSelf>()('RelationToSelf', { taskId: Schema.String }) {
  override get message() {
    return 'A Task cannot be related to itself'
  }
}

export class RelationExists extends Schema.TaggedError<RelationExists>()('RelationExists', {
  kind: RelationKind,
  taskId: Schema.String,
  relatedTaskId: Schema.String
}) {
  override get message() {
    return 'These Tasks are already related this way'
  }
}

export class BlockingCycle extends Schema.TaggedError<BlockingCycle>()('BlockingCycle', {
  taskId: Schema.String,
  relatedTaskId: Schema.String
}) {
  override get message() {
    return 'The Task would end up blocking itself'
  }
}

export class TaskRelationNotFound extends Schema.TaggedError<TaskRelationNotFound>()('TaskRelationNotFound', {
  relationId: Schema.String
}) {
  override get message() {
    return 'Relation not found'
  }
}

export type RelationError = RelationToSelf | RelationExists | BlockingCycle

const blocksReach = (edges: readonly RelationEdge[], from: TaskId, to: TaskId) => {
  const seen = new Set<TaskId>([from])
  const pending = [from]

  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (next === to) return true

    for (const edge of edges)
      if (edge.kind === 'blocks' && edge.taskId === next && !seen.has(edge.relatedTaskId)) {
        seen.add(edge.relatedTaskId)
        pending.push(edge.relatedTaskId)
      }
  }

  return false
}

/**
 * Refuses `edge` against `edges`, which hold the Relations between its Tasks and the blocks graph below its related
 * Task. Only blocks has a direction that matters for repeats: the other way round it is a cycle.
 */
export const relationRefusal = (edge: RelationEdge, edges: readonly RelationEdge[]): RelationError | undefined => {
  if (edge.taskId === edge.relatedTaskId) return new RelationToSelf({ taskId: edge.taskId })

  const repeated = edges.some(
    existing =>
      existing.kind === edge.kind &&
      ((existing.taskId === edge.taskId && existing.relatedTaskId === edge.relatedTaskId) ||
        (edge.kind !== 'blocks' && existing.taskId === edge.relatedTaskId && existing.relatedTaskId === edge.taskId))
  )

  if (repeated) return new RelationExists({ kind: edge.kind, taskId: edge.taskId, relatedTaskId: edge.relatedTaskId })

  if (edge.kind === 'blocks' && blocksReach(edges, edge.relatedTaskId, edge.taskId))
    return new BlockingCycle({ taskId: edge.taskId, relatedTaskId: edge.relatedTaskId })

  return undefined
}

const sides = <E extends typeof TaskRelated | typeof TaskUnrelated>(
  Event: E,
  task: Task,
  related: Task,
  command: RelateTasks | UnrelateTasks
) => {
  const fields = {
    relationId: command.relationId,
    kind: command.kind,
    actor: command.actor,
    cause: command.cause ?? { kind: 'person' as const, userId: command.actor.id },
    at: command.at
  }

  return [
    new Event({ ...fields, task, otherTask: { id: related.id, key: related.key }, inverse: false }),
    new Event({ ...fields, task: related, otherTask: { id: task.id, key: task.key }, inverse: true })
  ] as const
}

/** Relates the Task to `related`, recording it on both, unless `relationRefusal` refuses it against `edges`. */
export const relate = (task: Task, related: Task, command: RelateTasks, edges: readonly RelationEdge[]) => {
  const refusal = relationRefusal(command, edges)

  return refusal === undefined ? Result.succeed(sides(TaskRelated, task, related, command)) : Result.fail(refusal)
}

export const unrelate = (task: Task, related: Task, command: UnrelateTasks) =>
  sides(TaskUnrelated, task, related, command)
