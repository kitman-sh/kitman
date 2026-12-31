import {
  MissionGate,
  MissionGateEnsure,
  MeasureAdd,
  MeasureList,
  MeasureRecord,
  MeasureRecording,
  MeasureUpdate,
  MeasureView,
  VisionMeasures,
  VisionCommands,
  VisionCreate,
  VisionList,
  VisionQueries,
  VisionUpdate,
  VisionView,
  Member,
  MayCompleteMissions,
  MissionCommands,
  MissionCreate,
  MissionList,
  MissionProgressView,
  MissionQueries,
  MissionEdit,
  MissionTaskList,
  MissionUpdateDraftList,
  MissionAutoPostSet,
  MissionAutoPostView,
  MissionDeliveryGrantActList,
  MissionDeliveryGrantSet,
  MissionDeliveryGrantView,
  MissionUpdateList,
  MissionUpdatePost,
  MissionUpdateView,
  MissionView,
  LabelCommands,
  LabelCreate,
  LabelList,
  LabelQueries,
  LabelUpdate,
  LabelView,
  MovePreview,
  MilestoneCreate,
  MilestoneOrder,
  MilestoneUpdate,
  MyTaskList,
  SavedViewCommands,
  SavedViewCreate,
  SavedViewRun,
  SavedViewList,
  SavedViewQueries,
  SavedViewStar,
  SavedViewUpdate,
  SavedViewView,
  type MyTasksRelation,
  SubTaskList,
  TaskAssignment,
  TaskBatch,
  TaskCommands,
  TaskCreate,
  TaskDuplicateMark,
  TaskEdit,
  TaskHistory,
  TaskLabelsChange,
  TaskBoard,
  TaskList,
  TaskListQuery,
  TaskPage,
  TaskParentChange,
  TaskPlan,
  TaskPriorityChange,
  TaskRepositoryChange,
  TaskQueries,
  TaskRelationAdd,
  TaskRelationList,
  TaskReorder,
  TaskSearchQuery,
  TaskSearchResults,
  TaskStateChange,
  TaskTemplateCommands,
  TaskTemplateCreate,
  TaskTemplateList,
  TaskTemplateQueries,
  TaskTemplateUpdate,
  TaskTemplateView,
  TaskTypeChange,
  TaskTypeCommands,
  TaskTypeCreate,
  TaskTypeList,
  TaskTypeQueries,
  TaskTypeRemoval,
  TaskTypeUpdate,
  TaskTypeView,
  TasksTypeChange,
  TaskTeamMove,
  TaskView,
  TriageAccept,
  TriageDecline,
  TriageList,
  TriageListQuery,
  TriageSnooze
} from '@kitman/tasks/application'
import {
  VisionId,
  MeasureId,
  MissionId,
  MissionUpdateId,
  LabelId,
  presetQuery,
  SavedViewId,
  MilestoneId,
  type TaskId,
  TaskRelationId,
  TaskTemplateId,
  TaskTypeId,
  TeamId,
  UserId,
  type RelationError,
  type Task,
  type TaskChangeCause,
  type TaskError,
  type TaskNotFound
} from '@kitman/tasks/domain'
import { MissionReleases, ProgramRunStore, RunOperations, type PmSubject } from '@kitman/application'
import {
  createId,
  EntityRef,
  MissionActivity,
  MissionDelivery,
  PersonsDecision,
  proposalDecision,
  ProposalDecisionView,
  ReadPmFact,
  TaskThreadEntry,
  TaskThreadReactionSet
} from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { standardSchemaV1 } from '@kitman/core/schema'
import { Elysia } from 'elysia'
import { taskActor, taskViewer, type ActorContext } from '../auth/actor-context'
import { personDeciding } from '../auth/person-deciding'
import { ForbiddenError, NotFoundError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { TaskThreadService } from '../services/task-thread.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'
import { TaskRef } from './task-ref'

type TaskServices =
  | TaskCommands
  | TaskQueries
  | LabelCommands
  | LabelQueries
  | TaskTypeCommands
  | TaskTypeQueries
  | MissionCommands
  | MissionGate
  | MissionQueries
  | VisionCommands
  | VisionQueries
  | VisionMeasures
  | SavedViewCommands
  | SavedViewQueries
  | TaskTemplateCommands
  | TaskTemplateQueries
  | RunOperations
  | ProgramRunStore
  | TaskThreadService
  | WorkspaceAccessService
  | MissionReleases

type TaskRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<TaskServices>
}

const parseTaskRouteContext = createAuthenticatedRouteContextParser<TaskRouteContext>()

const standard = <S extends Schema.ConstraintDecoder<unknown>>(schema: S) =>
  Schema.toStandardJSONSchemaV1(standardSchemaV1(schema))

const WorkspaceParams = standard(Schema.Struct({ workspaceId: Schema.String }))

const TaskParams = standard(Schema.Struct({ workspaceId: Schema.String, taskId: TaskRef }))

const RelationParams = standard(
  Schema.Struct({ workspaceId: Schema.String, taskId: TaskRef, relationId: TaskRelationId })
)

const LabelParams = standard(Schema.Struct({ workspaceId: Schema.String, labelId: LabelId }))

const TaskTypeParams = standard(Schema.Struct({ workspaceId: Schema.String, typeId: TaskTypeId }))

const TaskTemplateParams = standard(Schema.Struct({ workspaceId: Schema.String, templateId: TaskTemplateId }))

/** A template's Loop has to be one a Task made from it can start. */
const deployed = (workspaceId: string, loop: string | null | undefined) =>
  loop === undefined || loop === null
    ? Effect.void
    : Effect.flatMap(RunOperations, operations => operations.requireDeployedLoop({ workspaceId, loop }))

const ProjectParams = standard(
  Schema.Struct({ workspaceId: Schema.String, projectId: MissionId }).pipe(
    Schema.encodeKeys({ projectId: 'missionId' })
  )
)

const DraftParams = standard(
  Schema.Struct({ workspaceId: Schema.String, projectId: MissionId, draftId: MissionUpdateId }).pipe(
    Schema.encodeKeys({ projectId: 'missionId' })
  )
)

const MilestoneParams = standard(
  Schema.Struct({ workspaceId: Schema.String, projectId: MissionId, milestoneId: MilestoneId }).pipe(
    Schema.encodeKeys({ projectId: 'missionId' })
  )
)

const VisionParams = standard(Schema.Struct({ workspaceId: Schema.String, visionId: VisionId }))

const ProjectMemberParams = standard(
  Schema.Struct({ workspaceId: Schema.String, projectId: MissionId, userId: UserId }).pipe(
    Schema.encodeKeys({ projectId: 'missionId' })
  )
)

const MeasureParams = standard(Schema.Struct({ workspaceId: Schema.String, visionId: VisionId, measureId: MeasureId }))

const VisionMemberParams = standard(Schema.Struct({ workspaceId: Schema.String, visionId: VisionId, userId: UserId }))

const VisionProjectParams = standard(
  Schema.Struct({ workspaceId: Schema.String, visionId: VisionId, projectId: MissionId }).pipe(
    Schema.encodeKeys({ projectId: 'missionId' })
  )
)

const TeamParams = standard(Schema.Struct({ workspaceId: Schema.String, teamId: TeamId }))

const ListQuery = standard(TaskListQuery)

const SavedViewParams = standard(Schema.Struct({ workspaceId: Schema.String, viewId: SavedViewId }))

/** A Project as its page shows it: the Project, and where its work is in each repository. */
const ProjectDetail = Schema.Struct({ ...MissionView.fields, ...MissionDelivery.fields })

const View = { 200: standard(TaskView) }

const PageQuery = standard(
  Schema.Struct({
    cursor: Schema.optionalKey(Schema.String),
    limit: Schema.optionalKey(
      Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 200 }))
    )
  })
)

/** What a delivery grant does not cover, as every one of its routes says. */
const deliveryGrantBoundary =
  "A Mission delivery grant bounds Kitman's own merge, tag publish and `deploy` command steps. It does not bound external CI pipelines that a merge or tag push triggers automatically, such as a deploy job in the repository's own CI."

const asMember = <A, E, HandlerContext extends object>(
  context: HandlerContext,
  workspaceId: string,
  effect: (actor: ActorContext) => Effect.Effect<A, E, TaskServices>
) => {
  const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
  const { actor, run } = parseTaskRouteContext(actorCandidate, runCandidate)

  return run(
    Effect.gen(function* () {
      yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, workspaceId)

      return yield* effect(actor)
    }).pipe(
      // No converse Step can be granted a change to a Mission.
      Effect.provideService(MayCompleteMissions, actor.actorType !== 'human' || actor.converse === undefined)
    )
  )
}

/** A person's change, or one a delegated tool makes for its person; any other agent's is the system's. */
const taskCause = (actor: ActorContext): TaskChangeCause => {
  switch (actor.actorType) {
    case 'human':
      return { kind: 'person', userId: actor.userId }
    case 'delegated_agent':
      return { kind: 'person', userId: actor.delegatedByUserId }
    case 'agent':
      return { kind: 'system' }
  }
}

/** The person an actor acts as; an agent acting for nobody is none. */
const personBehind = (actor: ActorContext) => {
  switch (actor.actorType) {
    case 'human':
      return UserId.make(actor.userId)
    case 'delegated_agent':
      return UserId.make(actor.delegatedByUserId)
    case 'agent':
      return undefined
  }
}

const personOf = (actor: ActorContext, refusal = 'My tasks belong to a person') => {
  const person = personBehind(actor)

  return person === undefined ? Effect.fail(new ForbiddenError(refusal)) : Effect.succeed(person)
}

/** A person signed in as themselves sends no body. */
const DecisionBody = Schema.UndefinedOr(PersonsDecision)

type DecisionBody = typeof DecisionBody.Type

/** The person whose decision this is, as a command's actor, and the agent they made it through. */
const decidingActor = (actor: ActorContext, decision: DecisionBody, refusal: string) =>
  personDeciding(actor, decision?.personsWords, new ForbiddenError(refusal)).pipe(
    Effect.map(({ personId, through }) => ({
      actor: { type: 'human' as const, id: personId },
      through
    }))
  )

const pmPersonOf = (actor: ActorContext, decision: DecisionBody) =>
  personDeciding(actor, decision?.personsWords, new ForbiddenError('Only a person turns a PM on or off'))

const deliveryGrantDeciderOf = (actor: ActorContext, decision: DecisionBody) =>
  decidingActor(
    actor,
    decision,
    "Only a person gives, changes or ends a Mission's delivery grant: its lead or a Workspace admin"
  )

const measureChangerOf = (actor: ActorContext, decision: DecisionBody) =>
  decidingActor(actor, decision, "Only a person changes a Vision's measures: its owner or a Workspace admin")

const PmStartBody = Schema.Struct({
  ...PersonsDecision.fields,
  idempotencyKey: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)).annotate({
      description: 'A retry with the same key from the same person returns the PM Run the first turn on started.'
    })
  )
})

const MeasureAddBody = Schema.Struct({ ...MeasureAdd.fields, ...PersonsDecision.fields })

const MeasureUpdateBody = Schema.Struct({ ...MeasureUpdate.fields, ...PersonsDecision.fields })

const MissionDeliveryGrantSetBody = Schema.Struct({ ...MissionDeliveryGrantSet.fields, ...PersonsDecision.fields })

const PmRunView = Schema.Struct({ runId: Schema.String, status: Schema.String })

const startPm = (actor: ActorContext, workspaceId: string, subject: PmSubject, start: typeof PmStartBody.Type) =>
  Effect.gen(function* () {
    const { personId, through } = yield* pmPersonOf(actor, start)

    return yield* (yield* ProgramRunStore).startPm({
      workspaceId,
      subject,
      personId,
      through,
      idempotencyKey: start.idempotencyKey ?? createId()
    })
  })

const ProposalsRequested = Schema.Struct({ eventId: Schema.String })

const requestProposals = (actor: ActorContext, workspaceId: string, visionId: string, decision: DecisionBody) =>
  Effect.gen(function* () {
    const { personId, through } = yield* personDeciding(
      actor,
      decision?.personsWords,
      new ForbiddenError("Only a person asks a Vision's PM to shape")
    )

    return yield* (yield* ProgramRunStore).requestProposals({ workspaceId, visionId, personId, through })
  })

const stopPm = (actor: ActorContext, workspaceId: string, subject: PmSubject, decision: DecisionBody) =>
  Effect.gen(function* () {
    const { personId, through } = yield* pmPersonOf(actor, decision)

    return yield* (yield* ProgramRunStore).stopPm({ workspaceId, subject, personId, through })
  })

const PmTokens = Schema.Struct({ input: Schema.String, output: Schema.String, cached: Schema.String })

const PmShowView = Schema.Struct({
  state: Schema.Literals(['off', 'running', 'paused']),
  runId: Schema.NullOr(Schema.String),
  runs: Schema.Array(
    Schema.Struct({
      runId: Schema.String,
      loop: Schema.String,
      missionId: Schema.optionalKey(Schema.String),
      version: Schema.optionalKey(Schema.String),
      latestVersion: Schema.optionalKey(Schema.String),
      behind: Schema.Boolean,
      heldBack: Schema.optionalKey(Schema.String)
    })
  ),
  actions: Schema.Struct({
    items: Schema.Array(
      Schema.Struct({
        v: Schema.Int,
        at: Schema.String,
        kind: Schema.String,
        subject: Schema.Struct({ type: Schema.String, id: Schema.String }),
        /** The PM agent's own words for it; empty when it gave none. */
        reason: Schema.String,
        fact: ReadPmFact,
        refs: Schema.Array(EntityRef),
        failure: Schema.optionalKey(
          Schema.Struct({ runId: Schema.optionalKey(Schema.String), summary: Schema.optionalKey(Schema.String) })
        ),
        runId: Schema.String
      })
    ),
    nextCursor: Schema.optionalKey(Schema.String)
  }),
  undrivenMissions: Schema.Array(
    Schema.Struct({ missionId: Schema.String, name: Schema.String, since: Schema.String })
  ),
  lapsedTurns: Schema.Array(
    Schema.Struct({
      questionId: Schema.String,
      runId: Schema.String,
      askedAt: Schema.String,
      lapsedAt: Schema.String,
      ageSeconds: Schema.Int
    })
  ),
  spend: Schema.Struct({
    tokens: PmTokens,
    unreportedAttempts: Schema.Int,
    releasedTasks: Schema.Int,
    perTask: Schema.Union([
      Schema.Struct({ ...PmTokens.fields, incomplete: Schema.Boolean }),
      Schema.Literal('none yet')
    ])
  }),
  interruptions: Schema.Struct({ asked: Schema.Int, rated: Schema.Int, mine: Schema.Int })
})

const showPm = (
  workspaceId: string,
  subject: PmSubject,
  page: { readonly cursor?: string | undefined; readonly limit?: number | undefined }
) => Effect.flatMap(ProgramRunStore, store => store.showPm({ workspaceId, subject, ...page }))

const viewerOf = (actor: ActorContext) => personOf(actor, 'Saved Views belong to a person')

/** A Team view's query: its own, else its tab's, run for the person behind the actor. */
const teamQuery = (actor: ActorContext, query: typeof TaskListQuery.Type) => {
  const person = personBehind(actor)

  return {
    query: query.query ?? presetQuery(query.tab ?? 'active'),
    ...(person === undefined ? undefined : { person })
  }
}

const myTasks = (relation: MyTasksRelation) =>
  [
    `/workspaces/:workspaceId/my-tasks/${relation}`,
    ({ params, query, ...context }: { params: { workspaceId: string }; query: typeof PageQuery.Type }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(personOf(actor), userId =>
          Effect.flatMap(TaskQueries, queries =>
            queries.mine({ ...query, workspaceId: params.workspaceId, userId, relation })
          )
        )
      ),
    { params: WorkspaceParams, query: PageQuery, response: { 200: standard(MyTaskList) } }
  ] as const

const view = (workspaceId: string, ref: string) =>
  Effect.flatMap(TaskQueries, queries => queries.get({ workspaceId, ref }))

const views = (workspaceId: string, changed: readonly Task[]) =>
  Effect.flatMap(TaskQueries, queries => queries.presentAll({ workspaceId, tasks: changed }))

const taskIdOf = (workspaceId: string, ref: string) =>
  Effect.flatMap(TaskQueries, queries => queries.resolve({ workspaceId, ref }))

const relationsOf = (workspaceId: string, taskId: TaskId) =>
  Effect.flatMap(TaskQueries, queries => queries.relations({ workspaceId, taskId }))

/** Runs a TaskCommands change on the Task in the route, and answers with the Task after it. */
const change =
  <Body>(
    run: (
      commands: typeof TaskCommands.Service,
      input: {
        readonly workspaceId: string
        readonly taskId: TaskId
        readonly actor: ReturnType<typeof taskActor>
        readonly cause: TaskChangeCause
      } & Body
    ) => Effect.Effect<Task, TaskNotFound | TaskError | RelationError>
  ) =>
  ({ params, body, ...context }: { params: { workspaceId: string; taskId: string }; body: Body }) =>
    asMember(context, params.workspaceId, actor =>
      Effect.gen(function* () {
        const task = yield* run(yield* TaskCommands, {
          ...body,
          workspaceId: params.workspaceId,
          taskId: yield* taskIdOf(params.workspaceId, params.taskId),
          actor: taskActor(actor),
          cause: taskCause(actor)
        })

        return yield* Effect.flatMap(TaskQueries, queries => queries.present(task))
      })
    )

export const TeamTaskRoutes = new Elysia({ tags: ['Tasks'] })
  .post(
    '/workspaces/:workspaceId/tasks',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.gen(function* () {
          const task = yield* (yield* TaskCommands).create({
            ...body,
            workspaceId: params.workspaceId,
            origin: { kind: 'manual' },
            actor: taskActor(actor),
            cause: taskCause(actor)
          })

          return yield* Effect.flatMap(TaskQueries, queries => queries.present(task))
        })
      ),
    { params: WorkspaceParams, body: standard(TaskCreate), response: View }
  )
  .get(
    '/workspaces/:workspaceId/tasks',
    ({ params, query, ...context }) =>
      asMember(context, params.workspaceId, () =>
        Effect.flatMap(TaskQueries, queries => queries.search({ workspaceId: params.workspaceId, query: query.query }))
      ),
    { params: WorkspaceParams, query: standard(TaskSearchQuery), response: { 200: standard(TaskSearchResults) } }
  )
  .get(
    '/workspaces/:workspaceId/tasks/:taskId',
    ({ params, ...context }) => asMember(context, params.workspaceId, () => view(params.workspaceId, params.taskId)),
    { params: TaskParams, response: View }
  )
  .patch(
    '/workspaces/:workspaceId/tasks/:taskId',
    change<typeof TaskEdit.Type>((commands, input) => commands.edit(input)),
    { params: TaskParams, body: standard(TaskEdit), response: View }
  )
  .post(
    '/workspaces/:workspaceId/tasks/:taskId/state',
    change<typeof TaskStateChange.Type>((commands, input) => commands.changeState(input)),
    { params: TaskParams, body: standard(TaskStateChange), response: View }
  )
  .post(
    '/workspaces/:workspaceId/tasks/:taskId/priority',
    change<typeof TaskPriorityChange.Type>((commands, input) => commands.setPriority(input)),
    { params: TaskParams, body: standard(TaskPriorityChange), response: View }
  )
  .put(
    '/workspaces/:workspaceId/tasks/:taskId/assignee',
    change<typeof TaskAssignment.Type>((commands, input) => commands.assign(input)),
    { params: TaskParams, body: standard(TaskAssignment), response: View }
  )
  .delete(
    '/workspaces/:workspaceId/tasks/:taskId/assignee',
    ({ params, ...context }) =>
      change<object>((commands, input) => commands.unassign(input))({ ...context, params, body: {} }),
    { params: TaskParams, response: View }
  )
  .put(
    '/workspaces/:workspaceId/tasks/:taskId/repository',
    change<typeof TaskRepositoryChange.Type>((commands, input) => commands.setRepository(input)),
    { params: TaskParams, body: standard(TaskRepositoryChange), response: View }
  )
  .post(
    '/workspaces/:workspaceId/tasks/:taskId/labels/add',
    change<typeof TaskLabelsChange.Type>((commands, input) => commands.addLabels(input)),
    { params: TaskParams, body: standard(TaskLabelsChange), response: View }
  )
  .post(
    '/workspaces/:workspaceId/tasks/:taskId/labels/remove',
    change<typeof TaskLabelsChange.Type>((commands, input) => commands.removeLabels(input)),
    { params: TaskParams, body: standard(TaskLabelsChange), response: View }
  )
  .put(
    '/workspaces/:workspaceId/tasks/:taskId/type',
    change<typeof TaskTypeChange.Type>((commands, input) => commands.setType(input)),
    { params: TaskParams, body: standard(TaskTypeChange), response: View }
  )
  .post(
    '/workspaces/:workspaceId/tasks/type',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.gen(function* () {
          const changed = yield* (yield* TaskCommands).setTypes({
            ...body,
            workspaceId: params.workspaceId,
            actor: taskActor(actor),
            cause: taskCause(actor)
          })

          return { items: yield* views(params.workspaceId, changed) }
        })
      ),
    {
      params: WorkspaceParams,
      body: standard(TasksTypeChange),
      response: { 200: standard(Schema.Struct({ items: Schema.Array(TaskView) })) }
    }
  )
  .post(
    '/workspaces/:workspaceId/tasks/batch',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.gen(function* () {
          const changed = yield* (yield* TaskCommands).batch({
            ...body,
            workspaceId: params.workspaceId,
            actor: taskActor(actor),
            cause: taskCause(actor)
          })

          return { items: yield* views(params.workspaceId, changed) }
        })
      ),
    {
      params: WorkspaceParams,
      body: standard(TaskBatch),
      response: { 200: standard(Schema.Struct({ items: Schema.Array(TaskView) })) }
    }
  )
  .get(
    '/workspaces/:workspaceId/tasks/:taskId/team-move',
    ({ params, query, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.gen(function* () {
          const queries = yield* TaskQueries

          return yield* queries.previewMove({
            workspaceId: params.workspaceId,
            taskId: yield* taskIdOf(params.workspaceId, params.taskId),
            teamId: query.teamId,
            actor: taskActor(actor),
            cause: taskCause(actor)
          })
        })
      ),
    { params: TaskParams, query: standard(TaskTeamMove), response: { 200: standard(MovePreview) } }
  )
  .post(
    '/workspaces/:workspaceId/tasks/:taskId/team',
    change<typeof TaskTeamMove.Type>((commands, input) => commands.moveToTeam(input)),
    { params: TaskParams, body: standard(TaskTeamMove), response: View }
  )
  .put(
    '/workspaces/:workspaceId/tasks/:taskId/plan',
    change<typeof TaskPlan.Type>((commands, input) => commands.plan(input)),
    { params: TaskParams, body: standard(TaskPlan), response: View }
  )
  .post(
    '/workspaces/:workspaceId/tasks/:taskId/reorder',
    change<typeof TaskReorder.Type>((commands, input) => commands.reorder(input)),
    { params: TaskParams, body: standard(TaskReorder), response: View }
  )
  .put(
    '/workspaces/:workspaceId/tasks/:taskId/parent',
    change<typeof TaskParentChange.Type>((commands, input) => commands.setParent(input)),
    { params: TaskParams, body: standard(TaskParentChange), response: View }
  )
  .get(
    '/workspaces/:workspaceId/tasks/:taskId/sub-tasks',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, () =>
        Effect.gen(function* () {
          const queries = yield* TaskQueries

          return yield* queries.subTasks({
            workspaceId: params.workspaceId,
            taskId: yield* taskIdOf(params.workspaceId, params.taskId)
          })
        })
      ),
    { params: TaskParams, response: { 200: standard(SubTaskList) } }
  )
  .get(
    '/workspaces/:workspaceId/tasks/:taskId/relations',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, () =>
        Effect.flatMap(taskIdOf(params.workspaceId, params.taskId), taskId => relationsOf(params.workspaceId, taskId))
      ),
    { params: TaskParams, response: { 200: standard(TaskRelationList) } }
  )
  .post(
    '/workspaces/:workspaceId/tasks/:taskId/relations',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.gen(function* () {
          const taskId = yield* taskIdOf(params.workspaceId, params.taskId)

          yield* (yield* TaskCommands).addRelation({
            ...body,
            workspaceId: params.workspaceId,
            taskId,
            actor: taskActor(actor),
            cause: taskCause(actor)
          })

          return yield* relationsOf(params.workspaceId, taskId)
        })
      ),
    { params: TaskParams, body: standard(TaskRelationAdd), response: { 200: standard(TaskRelationList) } }
  )
  .delete(
    '/workspaces/:workspaceId/tasks/:taskId/relations/:relationId',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.gen(function* () {
          const taskId = yield* taskIdOf(params.workspaceId, params.taskId)

          yield* (yield* TaskCommands).removeRelation({
            workspaceId: params.workspaceId,
            taskId,
            relationId: params.relationId,
            actor: taskActor(actor),
            cause: taskCause(actor)
          })

          return yield* relationsOf(params.workspaceId, taskId)
        })
      ),
    { params: RelationParams, response: { 200: standard(TaskRelationList) } }
  )
  .get(
    '/workspaces/:workspaceId/triage',
    ({ params, query, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(TaskQueries, queries => {
          const person = taskViewer(actor)

          return queries.triage({
            workspaceId: params.workspaceId,
            ...(person === undefined ? undefined : { person }),
            ...(query.teamId === undefined ? undefined : { teamId: query.teamId }),
            includeSnoozed: query.includeSnoozed === 'true'
          })
        })
      ),
    { params: WorkspaceParams, query: standard(TriageListQuery), response: { 200: standard(TriageList) } }
  )
  .post(
    '/workspaces/:workspaceId/tasks/:taskId/triage/accept',
    change<typeof TriageAccept.Type>((commands, input) => commands.accept(input)),
    { params: TaskParams, body: standard(TriageAccept), response: View }
  )
  .post(
    '/workspaces/:workspaceId/tasks/:taskId/triage/decline',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.gen(function* () {
          const taskId = yield* taskIdOf(params.workspaceId, params.taskId)

          yield* (yield* TaskCommands).decline({
            ...body,
            workspaceId: params.workspaceId,
            taskId,
            actor: taskActor(actor),
            cause: taskCause(actor)
          })

          const reason = body.reason?.trim()

          if (reason !== undefined && reason !== '')
            yield* (yield* TaskThreadService).create(actor, taskId, {
              kind: 'note',
              content: `Declined: ${reason}`
            })

          return yield* view(params.workspaceId, taskId)
        })
      ),
    { params: TaskParams, body: standard(TriageDecline), response: View }
  )
  .post(
    '/workspaces/:workspaceId/tasks/:taskId/triage/snooze',
    change<typeof TriageSnooze.Type>((commands, input) => commands.snooze(input)),
    { params: TaskParams, body: standard(TriageSnooze), response: View }
  )
  .delete(
    '/workspaces/:workspaceId/tasks/:taskId/triage/snooze',
    ({ params, ...context }) =>
      change<object>((commands, input) => commands.unsnooze(input))({ ...context, params, body: {} }),
    { params: TaskParams, response: View }
  )
  .post(
    '/workspaces/:workspaceId/tasks/:taskId/duplicate',
    change<typeof TaskDuplicateMark.Type>((commands, input) => commands.markDuplicate(input)),
    { params: TaskParams, body: standard(TaskDuplicateMark), response: View }
  )
  .get(
    '/workspaces/:workspaceId/tasks/:taskId/history',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, () =>
        Effect.gen(function* () {
          const queries = yield* TaskQueries

          return yield* queries.history({
            workspaceId: params.workspaceId,
            taskId: yield* taskIdOf(params.workspaceId, params.taskId)
          })
        })
      ),
    { params: TaskParams, response: { 200: standard(TaskHistory) } }
  )
  .put(
    '/workspaces/:workspaceId/tasks/:taskId/thread-entries/:entryId/reactions',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.gen(function* () {
          const taskId = yield* taskIdOf(params.workspaceId, params.taskId)

          return yield* (yield* TaskThreadService).react(actor, taskId, params.entryId, body)
        })
      ),
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String, taskId: TaskRef, entryId: Schema.String })),
      body: standard(TaskThreadReactionSet),
      response: { 200: standard(TaskThreadEntry) }
    }
  )
  .get(
    '/workspaces/:workspaceId/teams/:teamId/tasks',
    ({ params, query, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(TaskQueries, queries =>
          queries.list({
            ...(query.stateId === undefined ? undefined : { stateId: query.stateId }),
            ...(query.cursor === undefined ? undefined : { cursor: query.cursor }),
            ...(query.limit === undefined ? undefined : { limit: query.limit }),
            ...teamQuery(actor, query),
            workspaceId: params.workspaceId,
            teamId: params.teamId
          })
        )
      ),
    { params: TeamParams, query: ListQuery, response: { 200: standard(TaskList) } }
  )
  .get(
    '/workspaces/:workspaceId/teams/:teamId/board',
    ({ params, query, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(TaskQueries, queries =>
          queries.board({ ...teamQuery(actor, query), workspaceId: params.workspaceId, teamId: params.teamId })
        )
      ),
    { params: TeamParams, query: ListQuery, response: { 200: standard(TaskBoard) } }
  )
  .get(
    '/workspaces/:workspaceId/saved-views',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(viewerOf(actor), person =>
          Effect.flatMap(SavedViewQueries, views => views.list({ workspaceId: params.workspaceId, person }))
        )
      ),
    { params: WorkspaceParams, response: { 200: standard(SavedViewList) } }
  )
  .post(
    '/workspaces/:workspaceId/saved-views',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(viewerOf(actor), person =>
          Effect.flatMap(SavedViewCommands, commands =>
            commands.create({ ...body, workspaceId: params.workspaceId, person })
          )
        )
      ),
    { params: WorkspaceParams, body: standard(SavedViewCreate), response: { 200: standard(SavedViewView) } }
  )
  .get(
    '/workspaces/:workspaceId/saved-views/:viewId',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(viewerOf(actor), person =>
          Effect.flatMap(SavedViewQueries, views => views.get({ ...params, person }))
        )
      ),
    { params: SavedViewParams, response: { 200: standard(SavedViewView) } }
  )
  .patch(
    '/workspaces/:workspaceId/saved-views/:viewId',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(viewerOf(actor), person =>
          Effect.flatMap(SavedViewCommands, commands => commands.update({ ...body, ...params, person }))
        )
      ),
    { params: SavedViewParams, body: standard(SavedViewUpdate), response: { 200: standard(SavedViewView) } }
  )
  .delete(
    '/workspaces/:workspaceId/saved-views/:viewId',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.gen(function* () {
          const person = yield* viewerOf(actor)

          yield* (yield* SavedViewCommands).delete({ ...params, person })

          return yield* (yield* SavedViewQueries).list({ workspaceId: params.workspaceId, person })
        })
      ),
    { params: SavedViewParams, response: { 200: standard(SavedViewList) } }
  )
  .put(
    '/workspaces/:workspaceId/saved-views/:viewId/star',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(viewerOf(actor), person =>
          Effect.flatMap(SavedViewCommands, commands => commands.star({ ...body, ...params, person }))
        )
      ),
    { params: SavedViewParams, body: standard(SavedViewStar), response: { 200: standard(SavedViewView) } }
  )
  .get(
    '/workspaces/:workspaceId/saved-views/:viewId/tasks',
    ({ params, query, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(viewerOf(actor), person =>
          Effect.flatMap(SavedViewQueries, views => views.run({ ...params, ...query, person }))
        )
      ),
    { params: SavedViewParams, query: standard(SavedViewRun), response: { 200: standard(TaskPage) } }
  )
  .get(
    '/workspaces/:workspaceId/labels',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, () =>
        Effect.flatMap(LabelQueries, queries => queries.list({ workspaceId: params.workspaceId }))
      ),
    { params: WorkspaceParams, response: { 200: standard(LabelList) } }
  )
  .post(
    '/workspaces/:workspaceId/labels',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(LabelCommands, commands =>
          commands.create({ ...body, workspaceId: params.workspaceId, actor: taskActor(actor) })
        )
      ),
    { params: WorkspaceParams, body: standard(LabelCreate), response: { 200: standard(LabelView) } }
  )
  .patch(
    '/workspaces/:workspaceId/labels/:labelId',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(LabelCommands, commands =>
          commands.update({
            ...body,
            workspaceId: params.workspaceId,
            labelId: params.labelId,
            actor: taskActor(actor)
          })
        )
      ),
    { params: LabelParams, body: standard(LabelUpdate), response: { 200: standard(LabelView) } }
  )
  .delete(
    '/workspaces/:workspaceId/labels/:labelId',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.gen(function* () {
          yield* (yield* LabelCommands).delete({
            workspaceId: params.workspaceId,
            labelId: params.labelId,
            actor: taskActor(actor)
          })

          return yield* (yield* LabelQueries).list({ workspaceId: params.workspaceId })
        })
      ),
    { params: LabelParams, response: { 200: standard(LabelList) } }
  )
  .get(
    '/workspaces/:workspaceId/task-types',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, () =>
        Effect.flatMap(TaskTypeQueries, queries => queries.list({ workspaceId: params.workspaceId }))
      ),
    { params: WorkspaceParams, response: { 200: standard(TaskTypeList) } }
  )
  .post(
    '/workspaces/:workspaceId/task-types',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(TaskTypeCommands, commands =>
          commands.create({ ...body, workspaceId: params.workspaceId, actor: taskActor(actor) })
        )
      ),
    { params: WorkspaceParams, body: standard(TaskTypeCreate), response: { 200: standard(TaskTypeView) } }
  )
  .patch(
    '/workspaces/:workspaceId/task-types/:typeId',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(TaskTypeCommands, commands =>
          commands.update({ ...body, workspaceId: params.workspaceId, typeId: params.typeId, actor: taskActor(actor) })
        )
      ),
    { params: TaskTypeParams, body: standard(TaskTypeUpdate), response: { 200: standard(TaskTypeView) } }
  )
  .post(
    '/workspaces/:workspaceId/task-types/:typeId/default',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(TaskTypeCommands, commands =>
          commands.setDefault({ workspaceId: params.workspaceId, typeId: params.typeId, actor: taskActor(actor) })
        )
      ),
    { params: TaskTypeParams, response: { 200: standard(TaskTypeView) } }
  )
  .post(
    '/workspaces/:workspaceId/task-types/:typeId/remove',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.gen(function* () {
          yield* (yield* TaskTypeCommands).remove({
            ...body,
            workspaceId: params.workspaceId,
            typeId: params.typeId,
            actor: taskActor(actor),
            cause: taskCause(actor)
          })

          return yield* (yield* TaskTypeQueries).list({ workspaceId: params.workspaceId })
        })
      ),
    { params: TaskTypeParams, body: standard(TaskTypeRemoval), response: { 200: standard(TaskTypeList) } }
  )
  .get(
    '/workspaces/:workspaceId/task-templates',
    ({ params, query, ...context }) =>
      asMember(context, params.workspaceId, () =>
        Effect.flatMap(TaskTemplateQueries, queries =>
          queries.list({ workspaceId: params.workspaceId, ...(query.teamId === undefined ? undefined : query) })
        )
      ),
    {
      params: WorkspaceParams,
      query: standard(Schema.Struct({ teamId: Schema.optionalKey(TeamId) })),
      response: { 200: standard(TaskTemplateList) }
    }
  )
  .post(
    '/workspaces/:workspaceId/task-templates',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.gen(function* () {
          yield* deployed(params.workspaceId, body.loop)

          return yield* (yield* TaskTemplateCommands).create({
            ...body,
            workspaceId: params.workspaceId,
            actor: taskActor(actor)
          })
        })
      ),
    { params: WorkspaceParams, body: standard(TaskTemplateCreate), response: { 200: standard(TaskTemplateView) } }
  )
  .patch(
    '/workspaces/:workspaceId/task-templates/:templateId',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.gen(function* () {
          yield* deployed(params.workspaceId, body.loop)

          return yield* (yield* TaskTemplateCommands).update({
            ...body,
            workspaceId: params.workspaceId,
            templateId: params.templateId,
            actor: taskActor(actor)
          })
        })
      ),
    { params: TaskTemplateParams, body: standard(TaskTemplateUpdate), response: { 200: standard(TaskTemplateView) } }
  )
  .delete(
    '/workspaces/:workspaceId/task-templates/:templateId',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.gen(function* () {
          yield* (yield* TaskTemplateCommands).delete({
            workspaceId: params.workspaceId,
            templateId: params.templateId,
            actor: taskActor(actor)
          })

          return yield* (yield* TaskTemplateQueries).list({ workspaceId: params.workspaceId })
        })
      ),
    { params: TaskTemplateParams, response: { 200: standard(TaskTemplateList) } }
  )
  .get(
    '/workspaces/:workspaceId/missions',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, () =>
        Effect.flatMap(MissionQueries, queries => queries.list({ workspaceId: params.workspaceId }))
      ),
    { params: WorkspaceParams, response: { 200: standard(MissionList) } }
  )
  .post(
    '/workspaces/:workspaceId/missions',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(MissionCommands, commands =>
          commands.create({ ...body, workspaceId: params.workspaceId, actor: taskActor(actor) })
        )
      ),
    { params: WorkspaceParams, body: standard(MissionCreate), response: { 200: standard(MissionView) } }
  )
  .get(
    '/workspaces/:workspaceId/missions/:missionId',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.gen(function* () {
          const project = yield* (yield* MissionQueries).get(params)
          const access = yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, params.workspaceId)
          const reader = { workspaceId: params.workspaceId, hiddenTeamIds: access.hiddenTeamIds ?? new Set<string>() }
          const delivery = yield* (yield* MissionReleases).delivery(reader, params.projectId)

          return { ...project, repositories: delivery?.repositories ?? [] }
        })
      ),
    {
      params: ProjectParams,
      response: { 200: standard(ProjectDetail) },
      detail: {
        description:
          "A Project with its ordered Milestones, progress, health and Teams, and, per repository the reader may read, where its work is: targetBranch (null merges into the default branch) and branch, the one its Releases tag; delivering, the open ChangeRequest from its target branch into the default branch, with state level, behind, conflicted or unknown as the forge's Events last told Kitman; unreleased, its Tasks whose merges Kitman recorded on branch, directly or through a delivered epic or Milestone branch, that no full Release contains; releases, those that contain its work or that its Release Runs cut, newest first; latestRun, its latest Release Run, whether it failed and what it published; and inputDefaults, for each of Release's When Clauses the Project's close would start, in the Team it would run in, the Input values its Release takes beyond what the clause binds and the layer each comes from; and releaseRefused, why the close would start no release-role Loop there, as when it would start two. A repository, Task or ChangeRequest the reader may not see is left out."
      }
    }
  )
  .patch(
    '/workspaces/:workspaceId/missions/:missionId',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(MissionCommands, commands => commands.update({ ...body, ...params, actor: taskActor(actor) }))
      ),
    { params: ProjectParams, body: standard(MissionEdit), response: { 200: standard(MissionView) } }
  )
  .post(
    '/workspaces/:workspaceId/missions/:missionId/gate',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.gen(function* () {
          const gate = yield* (yield* MissionGate).ensure({
            ...body,
            workspaceId: params.workspaceId,
            missionId: params.projectId,
            actor: taskActor(actor),
            cause: taskCause(actor)
          })

          return yield* (yield* TaskQueries).get({ workspaceId: params.workspaceId, ref: gate.id })
        })
      ),
    { params: ProjectParams, body: standard(MissionGateEnsure), response: { 200: standard(TaskView) } }
  )
  .delete(
    '/workspaces/:workspaceId/missions/:missionId',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.gen(function* () {
          yield* (yield* MissionCommands).delete({ ...params, actor: taskActor(actor) })

          return yield* (yield* MissionQueries).list({ workspaceId: params.workspaceId })
        })
      ),
    { params: ProjectParams, response: { 200: standard(MissionList) } }
  )
  .post(
    '/workspaces/:workspaceId/missions/:missionId/members',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(MissionCommands, commands => commands.addMember({ ...body, ...params, actor: taskActor(actor) }))
      ),
    {
      params: ProjectParams,
      body: standard(Member),
      response: { 200: standard(MissionView) },
      detail: { description: 'Invite a Workspace member to the Project; a private Project shows only to its members.' }
    }
  )
  .delete(
    '/workspaces/:workspaceId/missions/:missionId/members/:userId',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(MissionCommands, commands => commands.removeMember({ ...params, actor: taskActor(actor) }))
      ),
    {
      params: ProjectMemberParams,
      response: { 200: standard(MissionView) },
      detail: { description: 'Take a member out of the Project; a private Project keeps its last member.' }
    }
  )
  .get(
    '/workspaces/:workspaceId/missions/:missionId/progress',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, () => Effect.flatMap(MissionQueries, queries => queries.progress(params))),
    { params: ProjectParams, response: { 200: standard(MissionProgressView) } }
  )
  .get(
    '/workspaces/:workspaceId/missions/:missionId/tasks',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, () => Effect.flatMap(MissionQueries, queries => queries.tasks(params))),
    { params: ProjectParams, response: { 200: standard(MissionTaskList) } }
  )
  .get(
    '/workspaces/:workspaceId/missions/:missionId/updates',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, () => Effect.flatMap(MissionQueries, queries => queries.updates(params))),
    { params: ProjectParams, response: { 200: standard(MissionUpdateList) } }
  )
  .post(
    '/workspaces/:workspaceId/missions/:missionId/updates',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(MissionCommands, commands =>
          commands.postUpdate({ ...body, ...params, actor: taskActor(actor) })
        )
      ),
    { params: ProjectParams, body: standard(MissionUpdatePost), response: { 200: standard(MissionUpdateView) } }
  )
  .get(
    '/workspaces/:workspaceId/missions/:missionId/updates/autopost',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, () => Effect.flatMap(MissionQueries, queries => queries.autoPost(params))),
    {
      params: ProjectParams,
      response: { 200: standard(MissionAutoPostView) },
      detail: { description: "Whether the Mission's PM posts its Updates without approval, and who allowed it." }
    }
  )
  .put(
    '/workspaces/:workspaceId/missions/:missionId/updates/autopost',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(MissionCommands, commands =>
          commands.setAutoPost({ ...body, ...params, actor: taskActor(actor) })
        )
      ),
    {
      params: ProjectParams,
      body: standard(MissionAutoPostSet),
      response: { 200: standard(MissionAutoPostView) },
      detail: {
        description:
          "Let the Mission's current PM Runs post their Updates at once, without approval (on), or make them wait for approval again (off). For its lead or a Workspace admin who can see it, in person: an agent is refused with PeopleOnly. The grant lapses when the lead changes; turning it off leaves posted Updates as they are."
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/missions/:missionId/delivery-grant',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, () =>
        Effect.flatMap(MissionQueries, queries => queries.deliveryGrant(params))
      ),
    {
      params: ProjectParams,
      response: { 200: standard(MissionDeliveryGrantView) },
      detail: {
        description: `How far the Mission's PM may deliver its work without asking (\`merge\`, \`tag\` or \`deploy\`), on which Deploy targets, until when, and who allowed it; \`active: false\` once it is revoked or expired or the Mission ended. ${deliveryGrantBoundary}`
      }
    }
  )
  .put(
    '/workspaces/:workspaceId/missions/:missionId/delivery-grant',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.gen(function* () {
          const { personsWords: _words, ...grant } = body
          const decider = yield* deliveryGrantDeciderOf(actor, body)

          return yield* (yield* MissionCommands).setDeliveryGrant({ ...grant, ...params, ...decider })
        })
      ),
    {
      params: ProjectParams,
      body: standard(MissionDeliveryGrantSetBody),
      response: { 200: standard(MissionDeliveryGrantView) },
      detail: {
        description: `Let the Mission's PM deliver its work without asking up to \`ceiling\`, replacing the grant it has. \`deploy\` names at least one of \`deployTargets\`, \`merge\` and \`tag\` none; \`expiresAt\` is later than now, or left out. For its lead or a Workspace admin who can see it, in person or through their own agent with \`personsWords\`; every other agent is refused, a PM above all. The grant ends when the Mission completes or is canceled, and when its lead changes or leaves. ${deliveryGrantBoundary}`
      }
    }
  )
  .delete(
    '/workspaces/:workspaceId/missions/:missionId/delivery-grant',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.gen(function* () {
          const decider = yield* deliveryGrantDeciderOf(actor, body)

          return yield* (yield* MissionCommands).revokeDeliveryGrant({ ...params, ...decider })
        })
      ),
    {
      params: ProjectParams,
      body: standard(DecisionBody),
      response: { 200: standard(MissionDeliveryGrantView) },
      detail: {
        description: `End the Mission's delivery grant; a Mission with none stays without one. For its lead or a Workspace admin who can see it, in person or through their own agent with \`personsWords\`. Its history and acts stay. ${deliveryGrantBoundary}`
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/missions/:missionId/delivery-grant/acts',
    ({ params, query, ...context }) =>
      asMember(context, params.workspaceId, () =>
        Effect.flatMap(MissionQueries, queries => queries.deliveryGrantActs({ ...query, ...params }))
      ),
    {
      params: ProjectParams,
      query: PageQuery,
      response: { 200: standard(MissionDeliveryGrantActList) },
      detail: {
        description: `The merges, tags and deploys done or refused under the Mission's past and active delivery grants, newest first, \`limit\` (50) a page; pass \`nextCursor\` back as \`cursor\` for the next. A refused act with no \`grantId\` had no live grant. ${deliveryGrantBoundary}`
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/missions/:missionId/drafts',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(personOf(actor, 'Draft Updates belong to a person'), addresseeId =>
          Effect.flatMap(MissionQueries, queries => queries.drafts({ ...params, addresseeId }))
        )
      ),
    { params: ProjectParams, response: { 200: standard(MissionUpdateDraftList) } }
  )
  .get(
    '/workspaces/:workspaceId/missions/:missionId/drafts/:draftId/decision',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.gen(function* () {
          const addresseeId = yield* personOf(actor, 'Draft Updates belong to a person')
          const queries = yield* MissionQueries

          const list = yield* queries.drafts({
            workspaceId: params.workspaceId,
            projectId: params.projectId,
            addresseeId
          })

          const draft = list.items.find(item => item.id === params.draftId)

          if (draft === undefined) return yield* new NotFoundError('Draft not found')

          const mission = yield* queries.get({ workspaceId: params.workspaceId, projectId: params.projectId })

          return proposalDecision(
            { kind: 'mission_draft', draft, missionName: mission.name, askerWriting: false },
            { userId: addresseeId, canDecide: true }
          )
        })
      ),
    { params: DraftParams, response: { 200: standard(ProposalDecisionView) } }
  )
  .post(
    '/workspaces/:workspaceId/missions/:missionId/drafts/:draftId/post',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(MissionCommands, commands => commands.postDraft({ ...body, ...params, actor: taskActor(actor) }))
      ),
    { params: DraftParams, body: standard(MissionUpdatePost), response: { 200: standard(MissionUpdateView) } }
  )
  .delete(
    '/workspaces/:workspaceId/missions/:missionId/drafts/:draftId',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.gen(function* () {
          yield* (yield* MissionCommands).discardDraft({ ...params, actor: taskActor(actor) })

          return yield* (yield* MissionQueries).drafts({
            ...params,
            addresseeId: yield* personOf(actor, 'Draft Updates belong to a person')
          })
        })
      ),
    { params: DraftParams, response: { 200: standard(MissionUpdateDraftList) } }
  )
  .post(
    '/workspaces/:workspaceId/missions/:missionId/milestones',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(MissionCommands, commands =>
          commands.addMilestone({ ...body, ...params, actor: taskActor(actor) })
        )
      ),
    { params: ProjectParams, body: standard(MilestoneCreate), response: { 200: standard(MissionView) } }
  )
  .post(
    '/workspaces/:workspaceId/missions/:missionId/milestones/reorder',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(MissionCommands, commands =>
          commands.reorderMilestones({ ...body, ...params, actor: taskActor(actor) })
        )
      ),
    { params: ProjectParams, body: standard(MilestoneOrder), response: { 200: standard(MissionView) } }
  )
  .patch(
    '/workspaces/:workspaceId/missions/:missionId/milestones/:milestoneId',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(MissionCommands, commands =>
          commands.updateMilestone({ ...body, ...params, actor: taskActor(actor) })
        )
      ),
    { params: MilestoneParams, body: standard(MilestoneUpdate), response: { 200: standard(MissionView) } }
  )
  .delete(
    '/workspaces/:workspaceId/missions/:missionId/milestones/:milestoneId',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(MissionCommands, commands => commands.deleteMilestone({ ...params, actor: taskActor(actor) }))
      ),
    { params: MilestoneParams, response: { 200: standard(MissionView) } }
  )
  .get(
    '/workspaces/:workspaceId/visions',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, () =>
        Effect.flatMap(VisionQueries, queries => queries.list({ workspaceId: params.workspaceId }))
      ),
    { params: WorkspaceParams, response: { 200: standard(VisionList) } }
  )
  .post(
    '/workspaces/:workspaceId/visions',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(VisionCommands, commands =>
          commands.create({ ...body, workspaceId: params.workspaceId, actor: taskActor(actor) })
        )
      ),
    { params: WorkspaceParams, body: standard(VisionCreate), response: { 200: standard(VisionView) } }
  )
  .get(
    '/workspaces/:workspaceId/visions/:visionId',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, () => Effect.flatMap(VisionQueries, queries => queries.get(params))),
    { params: VisionParams, response: { 200: standard(VisionView) } }
  )
  .patch(
    '/workspaces/:workspaceId/visions/:visionId',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(VisionCommands, commands => commands.update({ ...body, ...params, actor: taskActor(actor) }))
      ),
    { params: VisionParams, body: standard(VisionUpdate), response: { 200: standard(VisionView) } }
  )
  .delete(
    '/workspaces/:workspaceId/visions/:visionId',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.gen(function* () {
          yield* (yield* VisionCommands).delete({ ...params, actor: taskActor(actor) })

          return yield* (yield* VisionQueries).list({ workspaceId: params.workspaceId })
        })
      ),
    { params: VisionParams, response: { 200: standard(VisionList) } }
  )
  .post(
    '/workspaces/:workspaceId/visions/:visionId/members',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(VisionCommands, commands => commands.addMember({ ...body, ...params, actor: taskActor(actor) }))
      ),
    {
      params: VisionParams,
      body: standard(Member),
      response: { 200: standard(VisionView) },
      detail: {
        description: 'Invite a Workspace member to the Vision; a private Vision shows only to its members.'
      }
    }
  )
  .delete(
    '/workspaces/:workspaceId/visions/:visionId/members/:userId',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(VisionCommands, commands => commands.removeMember({ ...params, actor: taskActor(actor) }))
      ),
    {
      params: VisionMemberParams,
      response: { 200: standard(VisionView) },
      detail: { description: 'Take a member out of the Vision; a private Vision keeps its last member.' }
    }
  )
  .get(
    '/workspaces/:workspaceId/visions/:visionId/measures',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, () => Effect.flatMap(VisionMeasures, measures => measures.list(params))),
    {
      params: VisionParams,
      response: { 200: standard(MeasureList) },
      detail: {
        description:
          "The Vision's measures, each with its latest value, or why it has none, and its values since the Vision first became active. A catalog measure also says what it counts."
      }
    }
  )
  .post(
    '/workspaces/:workspaceId/visions/:visionId/measures',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.gen(function* () {
          const { personsWords: _words, ...measure } = body
          const changer = yield* measureChangerOf(actor, body)

          return yield* (yield* VisionMeasures).add({ ...measure, ...params, ...changer })
        })
      ),
    {
      params: VisionParams,
      body: standard(MeasureAddBody),
      response: { 200: standard(MeasureView) },
      detail: {
        description:
          'Add a measure to the Vision. Its owner or a Workspace admin only, in person or through their own agent with `personsWords`.'
      }
    }
  )
  .patch(
    '/workspaces/:workspaceId/visions/:visionId/measures/:measureId',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.gen(function* () {
          const { personsWords: _words, ...change } = body
          const changer = yield* measureChangerOf(actor, body)

          return yield* (yield* VisionMeasures).update({ ...change, ...params, ...changer })
        })
      ),
    {
      params: MeasureParams,
      body: standard(MeasureUpdateBody),
      response: { 200: standard(MeasureView) },
      detail: {
        description:
          "Change a measure; a null baseline removes it. The Vision's owner or a Workspace admin only, in person or through their own agent with `personsWords`."
      }
    }
  )
  .delete(
    '/workspaces/:workspaceId/visions/:visionId/measures/:measureId',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.gen(function* () {
          const measures = yield* VisionMeasures

          yield* measures.remove({ ...params, ...(yield* measureChangerOf(actor, body)) })

          return yield* measures.list(params)
        })
      ),
    {
      params: MeasureParams,
      body: standard(DecisionBody),
      response: { 200: standard(MeasureList) },
      detail: {
        description:
          "Remove a measure and its values. The Vision's owner or a Workspace admin only, in person or through their own agent with `personsWords`."
      }
    }
  )
  .post(
    '/workspaces/:workspaceId/visions/:visionId/measures/:measureId/values',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(VisionMeasures, measures => measures.record({ ...body, ...params, actor: taskActor(actor) }))
      ),
    {
      params: MeasureParams,
      body: standard(MeasureRecord),
      response: { 200: standard(MeasureRecording) },
      detail: {
        description:
          'Record a value of a measure as at a time no later than now, now when left out. A newest value that differs from the one before it records vision.measure_moved.'
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/visions/:visionId/pm',
    ({ params, query, ...context }) =>
      asMember(context, params.workspaceId, () =>
        showPm(params.workspaceId, { kind: 'vision', id: params.visionId }, query)
      ),
    {
      params: VisionParams,
      query: PageQuery,
      response: { 200: standard(PmShowView) },
      detail: {
        description:
          "The Vision's PM: off, running or paused and its Run; its actions as typed facts with the name of each id in them, newest first, from every PM Run it has had and their Child Runs; and its token spend, total and per Task released while a PM was on, both over the Missions you can see."
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/missions/:missionId/pm',
    ({ params, query, ...context }) =>
      asMember(context, params.workspaceId, () =>
        showPm(params.workspaceId, { kind: 'mission', id: params.projectId }, query)
      ),
    {
      params: ProjectParams,
      query: PageQuery,
      response: { 200: standard(PmShowView) },
      detail: {
        description:
          "The Mission's PM: off, running or paused and its Run, its own or its Vision's; its actions as typed facts with the name of each id in them, newest first, from its PM Runs and the Child Runs that drove it; and its token spend, total and per Task released into it while a PM was on."
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/missions/:missionId/activity',
    ({ params, query, ...context }) =>
      asMember(context, params.workspaceId, () =>
        Effect.flatMap(ProgramRunStore, store =>
          store.missionActivity({ workspaceId: params.workspaceId, missionId: params.projectId, ...query })
        )
      ),
    {
      params: ProjectParams,
      query: PageQuery,
      response: { 200: standard(MissionActivity) },
      detail: {
        description:
          "The Events about the Mission you can see, newest first: each with its type, when it happened, its data, and the kind and name of each id in that data. An id you may not see has a null name and 'hidden'."
      }
    }
  )
  .post(
    '/workspaces/:workspaceId/visions/:visionId/pm',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        startPm(actor, params.workspaceId, { kind: 'vision', id: params.visionId }, body)
      ),
    {
      params: VisionParams,
      body: standard(PmStartBody),
      response: { 200: standard(PmRunView) },
      detail: {
        description:
          "Turn on the Vision's PM: one PM Run, owned by you, that drives each of its active Missions as a Child Run. For its owner or a Workspace admin, in person or through their own agent with `personsWords`. Refused with PmAlreadyOn naming the PM Run it has, and with PmSubjectClosed for a completed or canceled Vision."
      }
    }
  )
  .delete(
    '/workspaces/:workspaceId/visions/:visionId/pm',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        stopPm(actor, params.workspaceId, { kind: 'vision', id: params.visionId }, body)
      ),
    {
      params: VisionParams,
      body: standard(DecisionBody),
      response: { 200: standard(PmRunView) },
      detail: {
        description:
          "Turn off the Vision's PM: cancels its PM Run and the Child Runs driving its Missions, as abandoned. For its owner or a Workspace admin, in person or through their own agent with `personsWords`."
      }
    }
  )
  .post(
    '/workspaces/:workspaceId/visions/:visionId/pm/shape',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        requestProposals(actor, params.workspaceId, params.visionId, body)
      ),
    {
      params: VisionParams,
      body: standard(DecisionBody),
      response: { 200: standard(ProposalsRequested) },
      detail: {
        description:
          "Ask the Vision's PM to shape: it proposes, ranked, the Missions it judges serve the Vision's measures. Records a vision.shape_requested Event its PM reads, now or once it resumes. For its owner or a Workspace admin, in person or through their own agent with `personsWords`; refused with PmNotAllowed for anyone else."
      }
    }
  )
  .post(
    '/workspaces/:workspaceId/missions/:missionId/pm',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        startPm(actor, params.workspaceId, { kind: 'mission', id: params.projectId }, body)
      ),
    {
      params: ProjectParams,
      body: standard(PmStartBody),
      response: { 200: standard(PmRunView) },
      detail: {
        description:
          'Turn on the PM of a Mission that serves no Vision: one PM Run, owned by you, that drives it as a Child Run. For its lead or a Workspace admin, in person or through their own agent with `personsWords`. Refused with PmMissionInVision naming the Vision it serves, PmAlreadyOn naming the PM Run it has, and PmSubjectClosed for a completed or canceled Mission.'
      }
    }
  )
  .delete(
    '/workspaces/:workspaceId/missions/:missionId/pm',
    ({ params, body, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        stopPm(actor, params.workspaceId, { kind: 'mission', id: params.projectId }, body)
      ),
    {
      params: ProjectParams,
      body: standard(DecisionBody),
      response: { 200: standard(PmRunView) },
      detail: {
        description:
          "Turn off the Mission's own PM: cancels its PM Run and its Child Run, as abandoned. For its lead or a Workspace admin, in person or through their own agent with `personsWords`."
      }
    }
  )
  .put(
    '/workspaces/:workspaceId/visions/:visionId/missions/:missionId',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(VisionCommands, commands => commands.linkProject({ ...params, actor: taskActor(actor) }))
      ),
    { params: VisionProjectParams, response: { 200: standard(VisionView) } }
  )
  .delete(
    '/workspaces/:workspaceId/visions/:visionId/missions/:missionId',
    ({ params, ...context }) =>
      asMember(context, params.workspaceId, actor =>
        Effect.flatMap(VisionCommands, commands => commands.unlinkProject({ ...params, actor: taskActor(actor) }))
      ),
    { params: VisionProjectParams, response: { 200: standard(VisionView) } }
  )
  .get(...myTasks('assigned'))
  .get(...myTasks('created'))
  .get(...myTasks('subscribed'))
