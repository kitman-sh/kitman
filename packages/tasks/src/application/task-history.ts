import * as Schema from 'effect/Schema'
import {
  RecordedActor,
  MissionId,
  LabelId,
  MilestoneId,
  Priority,
  RelationKind,
  TaskChangeCause,
  TaskDomain,
  TaskId,
  TaskRelationId,
  TaskTypeId,
  TeamId,
  TriageAction,
  TriageRuleId,
  UserId,
  WorkflowStateId,
  type TaskEvent
} from '../domain'

/** What one history entry changed, by the event that changed it. */
export const TaskChange = Schema.Union([
  Schema.Struct({
    event: Schema.Literal('TaskCreated'),
    title: Schema.String,
    stateId: WorkflowStateId
  }),
  Schema.Struct({
    event: Schema.Literal('TaskEdited'),
    title: Schema.optionalKey(Schema.String),
    /** Empty when the description was removed. */
    description: Schema.optionalKey(Schema.String),
    acceptanceCriteria: Schema.optionalKey(Schema.Array(Schema.String)),
    /** Empty when the Promise was removed. */
    promise: Schema.optionalKey(Schema.String),
    outOfScope: Schema.optionalKey(Schema.Array(Schema.String)),
    /** Null when the domain was removed. */
    domain: Schema.optionalKey(Schema.NullOr(TaskDomain))
  }),
  Schema.Struct({
    event: Schema.Literal('TaskStateChanged'),
    fromStateId: WorkflowStateId,
    toStateId: WorkflowStateId,
    /** Why it was declined out of Triage. */
    reason: Schema.optionalKey(Schema.String)
  }),
  Schema.Struct({
    event: Schema.Literal('TaskPrioritySet'),
    from: Priority,
    to: Priority
  }),
  Schema.Struct({
    event: Schema.Literal('TaskAssigned'),
    assigneeId: UserId,
    previousAssigneeId: Schema.optionalKey(UserId)
  }),
  Schema.Struct({
    event: Schema.Literal('TaskUnassigned'),
    previousAssigneeId: UserId
  }),
  Schema.Struct({
    event: Schema.Literal('TaskRepositorySet'),
    repoBindingId: Schema.optionalKey(Schema.String),
    previousRepoBindingId: Schema.optionalKey(Schema.String)
  }),
  Schema.Struct({
    event: Schema.Literal('TaskLabelsChanged'),
    added: Schema.Array(LabelId),
    removed: Schema.Array(LabelId)
  }),
  Schema.Struct({
    event: Schema.Literal('TaskTypeChanged'),
    typeId: TaskTypeId,
    previousTypeId: TaskTypeId
  }),
  Schema.Struct({
    event: Schema.Literal('TaskPlanned'),
    projectId: Schema.optionalKey(MissionId),
    milestoneId: Schema.optionalKey(MilestoneId),
    previousProjectId: Schema.optionalKey(MissionId),
    previousMilestoneId: Schema.optionalKey(MilestoneId)
  }),
  Schema.Struct({
    event: Schema.Literal('TaskParentSet'),
    parentId: Schema.optionalKey(TaskId),
    previousParentId: Schema.optionalKey(TaskId)
  }),
  Schema.Struct({
    event: Schema.Literal('TaskReordered'),
    sortKey: Schema.String
  }),
  Schema.Struct({
    event: Schema.Literals(['TaskRelated', 'TaskUnrelated']),
    relationId: TaskRelationId,
    kind: RelationKind,
    otherTask: Schema.Struct({ id: TaskId, key: Schema.String }),
    /** Seen from the related Task: blocked by, or duplicated by, the other. */
    inverse: Schema.Boolean
  }),
  Schema.Struct({ event: Schema.Literal('TaskSnoozed'), until: Schema.String }),
  Schema.Struct({ event: Schema.Literal('TaskUnsnoozed') }),
  Schema.Struct({
    event: Schema.Literal('TaskMovedTeam'),
    fromTeamId: TeamId,
    toTeamId: TeamId,
    fromKey: Schema.String,
    toKey: Schema.String,
    fromStateId: WorkflowStateId,
    toStateId: WorkflowStateId
  }),
  Schema.Struct({
    event: Schema.Literal('TriageRuleApplied'),
    ruleId: TriageRuleId,
    ruleName: Schema.String,
    teamId: TeamId,
    actions: Schema.Array(TriageAction)
  })
])

export type TaskChange = typeof TaskChange.Type

/** An id a history entry holds with the name to show for it, as `EntityRef` of `@kitman/core` gives it. */
const HistoryRef = Schema.Union([
  Schema.Struct({
    id: Schema.String,
    kind: Schema.Literals([
      'person',
      'agent',
      'task',
      'mission',
      'vision',
      'workflow_state',
      'runner',
      'run',
      'release'
    ]),
    name: Schema.Null,
    hidden: Schema.Literal(true)
  }),
  Schema.Struct({ id: Schema.String, kind: Schema.Literal('task'), key: Schema.String, name: Schema.String }),
  Schema.Struct({
    id: Schema.String,
    kind: Schema.Literal('run'),
    name: Schema.String,
    taskKey: Schema.optionalKey(Schema.String)
  }),
  Schema.Struct({
    id: Schema.String,
    kind: Schema.Literals(['person', 'agent', 'mission', 'vision', 'workflow_state', 'runner', 'release']),
    name: Schema.String
  })
])

export const TaskHistoryEntry = Schema.Struct({
  id: Schema.String,
  sequence: Schema.Int,
  actor: RecordedActor,
  cause: TaskChangeCause,
  occurredAt: Schema.String,
  change: TaskChange,
  /** What each id in it names, its actor's and cause's too. */
  refs: Schema.Array(HistoryRef)
})

export type TaskHistoryEntry = typeof TaskHistoryEntry.Type

export const TaskHistory = Schema.Struct({
  items: Schema.Array(TaskHistoryEntry)
})

export type TaskHistory = typeof TaskHistory.Type

/** The change an event records in the Task's history. */
export const taskChange = (event: TaskEvent): TaskChange => {
  switch (event._tag) {
    case 'TaskCreated':
      return {
        event: event._tag,
        title: event.task.title,
        stateId: event.task.stateId
      }
    case 'TaskEdited':
      return {
        event: event._tag,
        ...(event.title === undefined ? undefined : { title: event.title }),
        ...(event.description === undefined ? undefined : { description: event.description }),
        ...(event.acceptanceCriteria === undefined ? undefined : { acceptanceCriteria: event.acceptanceCriteria }),
        ...(event.promise === undefined ? undefined : { promise: event.promise }),
        ...(event.outOfScope === undefined ? undefined : { outOfScope: event.outOfScope }),
        ...(event.domain === undefined ? undefined : { domain: event.domain })
      }
    case 'TaskStateChanged':
      return {
        event: event._tag,
        fromStateId: event.fromStateId,
        toStateId: event.toStateId,
        ...(event.reason === undefined ? undefined : { reason: event.reason })
      }
    case 'TaskPrioritySet':
      return { event: event._tag, from: event.from, to: event.to }
    case 'TaskAssigned':
      return {
        event: event._tag,
        assigneeId: event.assigneeId,
        ...(event.previousAssigneeId === undefined ? undefined : { previousAssigneeId: event.previousAssigneeId })
      }
    case 'TaskUnassigned':
      return {
        event: event._tag,
        previousAssigneeId: event.previousAssigneeId
      }
    case 'TaskRepositorySet':
      return {
        event: event._tag,
        ...(event.repoBindingId === undefined ? undefined : { repoBindingId: event.repoBindingId }),
        ...(event.previousRepoBindingId === undefined
          ? undefined
          : { previousRepoBindingId: event.previousRepoBindingId })
      }
    case 'TaskLabelsChanged':
      return { event: event._tag, added: event.added, removed: event.removed }
    case 'TaskTypeChanged':
      return { event: event._tag, typeId: event.typeId, previousTypeId: event.previousTypeId }
    case 'TaskPlanned':
      return {
        event: event._tag,
        ...(event.projectId === undefined ? undefined : { projectId: event.projectId }),
        ...(event.milestoneId === undefined ? undefined : { milestoneId: event.milestoneId }),
        ...(event.previousProjectId === undefined ? undefined : { previousProjectId: event.previousProjectId }),
        ...(event.previousMilestoneId === undefined ? undefined : { previousMilestoneId: event.previousMilestoneId })
      }
    case 'TaskParentSet':
      return {
        event: event._tag,
        ...(event.parentId === undefined ? undefined : { parentId: event.parentId }),
        ...(event.previousParentId === undefined ? undefined : { previousParentId: event.previousParentId })
      }
    case 'TaskReordered':
      return { event: event._tag, sortKey: event.sortKey }
    case 'TaskRelated':
    case 'TaskUnrelated':
      return {
        event: event._tag,
        relationId: event.relationId,
        kind: event.kind,
        otherTask: event.otherTask,
        inverse: event.inverse
      }
    case 'TaskSnoozed':
      return { event: event._tag, until: event.until.toISOString() }
    case 'TaskUnsnoozed':
      return { event: event._tag }
    case 'TaskMovedTeam':
      return {
        event: event._tag,
        fromTeamId: event.fromTeamId,
        toTeamId: event.task.teamId,
        fromKey: event.fromKey,
        toKey: event.task.key,
        fromStateId: event.fromStateId,
        toStateId: event.toStateId
      }
    case 'TriageRuleApplied':
      return {
        event: event._tag,
        ruleId: event.ruleId,
        ruleName: event.ruleName,
        teamId: event.teamId,
        actions: event.actions
      }
  }
}
