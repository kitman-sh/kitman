import { toOpenAPISchema } from '@elysia/openapi'
import type { TaskThreadEntryCreate, TaskThreadReactionSet } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { shownMissionStatus } from '@kitman/core/mission-status.test-support'
import { shownTaskStatus } from '@kitman/core/task-status.test-support'
import { agentSessionHeader } from '@kitman/core/persons-decision'
import { toDate } from '@kitman/core/time'
import type { JsonValue } from '@kitman/core/runtime-type'
import {
  VisionCommands,
  VisionQueries,
  MissionCommands,
  MissionQueries,
  LabelCommands,
  LabelQueries,
  SavedViewCommands,
  SavedViewQueries,
  TaskCommands,
  TaskQueries,
  TaskTemplateCommands,
  TaskTemplateQueries,
  TaskTypeCommands,
  TaskTypeQueries,
  type VisionView,
  type MissionView,
  type SavedViewView,
  type TaskTypeView,
  type TaskView
} from '@kitman/tasks/application'
import {
  VisionId,
  VisionNotFound,
  MissionId,
  MissionNotFound,
  DeliveryGrantNotAllowed,
  InvalidDeliveryGrant,
  PeopleOnly,
  LabelId,
  LabelNameTaken,
  LabelNotFound,
  MemberNotInWorkspace,
  MilestoneId,
  MilestoneNotInMission,
  presetQuery,
  RepositoryNotFound,
  SavedViewId,
  SavedViewNotFound,
  StateNotInTeam,
  BlockingCycle,
  ParentCycle,
  RelationExists,
  TaskChanged,
  TaskId,
  TaskNotFound,
  TaskRelationId,
  TaskRelationNotFound,
  TaskTemplateId,
  TaskTypeId,
  TaskTypeNameTaken,
  TaskTypeNotFound,
  TaskTypeReplacementInvalid,
  TeamId,
  TeamKey,
  TeamNotFound,
  TriageRefused,
  MissionUpdateId,
  UserId,
  WorkflowStateId,
  TaskBatchFailed
} from '@kitman/tasks/domain'
import { ApplicationError, MissionReleases, RunOperations } from '@kitman/application'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { createApp } from '../app'
import { kitmanApiContract } from '../contract'
import type { ActorContext } from '../auth/actor-context'
import { AgentBindings } from '../auth/agent-actor'
import { StepCredentialHeader } from './step-attempts'
import { ForbiddenError } from '../http-error'
import type { AppConfigValue } from '../infra/config'
import { TaskThreadService } from '../services/task-thread.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'

const testConfig: AppConfigValue = {
  // SAFETY: test double; only the members this test exercises are provided.
  postgresUrl: '<redacted>' as never,
  // SAFETY: test double; only the members this test exercises are provided.
  betterAuthSecret: '<redacted>' as never,
  betterAuthUrl: 'http://localhost:3000',
  cliOauthClientId: 'kitman-cli',
  corsOrigins: [],
  port: 3000
}

const task: TaskView = {
  id: TaskId.make('task-1'),
  key: 'PLA-1',
  workspaceId: 'ws_1',
  team: { id: TeamId.make('team-1'), key: TeamKey.make('PLA'), name: 'Platform' },
  number: 1,
  title: 'Ship it',
  acceptanceCriteria: [],
  type: {
    id: TaskTypeId.make('type-feature'),
    name: 'Feature',
    color: '#5e6ad2',
    outcome: 'feature',
    defaultLoop: 'build'
  },
  state: {
    id: WorkflowStateId.make('s2'),
    name: 'Backlog',
    category: 'backlog',
    position: 1,
    color: '#94a3b8',
    agentPickup: false
  },
  projectedStatus: shownTaskStatus({ name: 'Backlog', category: 'backlog' }),
  priority: 'none',
  creator: { type: 'human', id: 'user_1' },
  origin: { kind: 'manual' },
  labels: [],
  sortKey: '0000000001',
  createdAt: '2026-10-13T00:00:00.000Z',
  updatedAt: '2026-10-13T00:00:00.000Z',
  revision: 1
}

const bug = { id: LabelId.make('label-bug'), name: 'Bug', color: '#eb5757' }

const query: TaskTypeView = {
  id: TaskTypeId.make('type-query'),
  name: 'Query',
  color: '#26b5ce',
  defaultLoop: 'monitoring-query',
  isDefault: false,
  taskCount: 0
}

const unused = () => Effect.die('not used')

const snoozeEnd = toDate('2026-10-16T09:00:00.000Z')

const launch: MissionView = {
  id: MissionId.make('launch'),
  name: 'Launch',
  leadId: UserId.make('user_1'),
  status: 'active',
  projectedStatus: shownMissionStatus('active', { completed: 1, total: 2 }),
  milestones: [{ id: MilestoneId.make('alpha'), name: 'Alpha', position: 0 }],
  progress: { completed: 1, total: 2 },
  teams: [],
  removedVisionLinks: [],
  visibility: 'workspace',
  memberIds: [UserId.make('user_1')],
  revision: 2
}

const growth: VisionView = {
  id: VisionId.make('growth'),
  name: 'Growth',
  ownerId: UserId.make('user_1'),
  status: 'active',
  progress: { completed: 1, total: 2 },
  health: { off_track: 0, at_risk: 0, on_track: 0, no_update: 1 },
  projects: [
    {
      id: MissionId.make('launch'),
      name: 'Launch',
      status: 'active',
      progress: { completed: 1, total: 2 },
      projectedStatus: shownMissionStatus('active', { completed: 1, total: 2 })
    }
  ],
  removedVisionLinks: [],
  visibility: 'workspace',
  memberIds: [UserId.make('user_1')],
  revision: 1
}

const launchProgress = {
  overall: { completed: 1, total: 2 },
  milestones: [{ milestoneId: MilestoneId.make('alpha'), completed: 1, total: 2 }],
  teams: [{ teamId: TeamId.make('team-1'), name: 'Engineering', completed: 1, total: 2 }]
}

const relations = {
  items: [
    {
      id: TaskRelationId.make('relation-1'),
      kind: 'blocks' as const,
      inverse: true,
      task: { id: task.id, key: task.key, title: task.title, team: task.team, state: task.state }
    }
  ]
}

const savedView: SavedViewView = {
  id: SavedViewId.make('view-1'),
  name: 'Mine',
  scope: { kind: 'workspace' },
  query: presetQuery('active'),
  createdBy: UserId.make('user_1'),
  createdAt: '2026-10-15T00:00:00.000Z',
  updatedAt: '2026-10-15T00:00:00.000Z'
}

function testApp(
  commands: Partial<typeof TaskCommands.Service> = {},
  labelCommands: Partial<typeof LabelCommands.Service> = {},
  projectCommands: Partial<typeof MissionCommands.Service> = {},
  typeCommands: Partial<typeof TaskTypeCommands.Service> = {},
  options: {
    readonly missionQueries?: Partial<typeof MissionQueries.Service>
    readonly visionCommands?: Partial<typeof VisionCommands.Service>
    readonly member?: boolean
    /** Calls as this agent instead of as the person signed in. */
    readonly agent?: 'delegated' | 'step' | 'autonomous'
  } = {}
) {
  const received: unknown[] = []
  const comments: (readonly [string, TaskThreadEntryCreate])[] = []
  const reactions: unknown[] = []

  const context = Context.empty().pipe(
    Context.add(
      TaskQueries,
      TaskQueries.of({
        present: () => Effect.succeed(task),
        presentAll: input => Effect.succeed(input.tasks.flatMap(found => (found.id === task.id ? [task] : []))),
        get: input =>
          input.ref === task.id || input.ref === task.key || input.ref === 'OLD-1'
            ? Effect.succeed(task)
            : Effect.fail(
                new TaskNotFound(input.ref === 'PLA-0' ? { taskId: input.ref, deleted: true } : { taskId: input.ref })
              ),
        resolve: input =>
          Effect.succeed(input.ref === task.key || input.ref === 'OLD-1' ? task.id : TaskId.make(input.ref)),
        getAll: input => Effect.succeed(input.taskIds.flatMap(taskId => (taskId === task.id ? [task] : []))),
        projectedStatuses: unused,
        list: input =>
          input.teamId === task.team.id
            ? Effect.sync(() => {
                received.push(input)

                return { states: [task.state], items: [task] }
              })
            : Effect.fail(new TeamNotFound({ teamId: input.teamId })),
        board: input =>
          Effect.sync(() => {
            received.push(input)

            return { columns: [{ state: task.state, items: [task] }] }
          }),
        query: unused,
        history: () => Effect.succeed({ items: [] }),
        relations: () => Effect.succeed(relations),
        subTasks: () => Effect.succeed({ items: [task], completed: 0, total: 1 }),
        search: input =>
          Effect.sync(() => {
            received.push(input)

            return { items: relations.items.map(item => item.task) }
          }),
        mine: input =>
          Effect.sync(() => {
            received.push(input)

            return { items: [task] }
          }),
        triage: input =>
          Effect.sync(() => {
            received.push(input)

            return {
              items: [{ ...task, appliedRules: ['Route security'] }],
              onDuty: [{ teamId: task.team.id, userId: UserId.make('user_1') }]
            }
          }),
        previewMove: input =>
          Effect.sync(() => {
            received.push(input)

            return { key: 'OPS-4', state: task.state, triage: false }
          })
      })
    ),
    Context.add(
      TaskCommands,
      TaskCommands.of({
        create: unused,
        edit: unused,
        changeState: unused,
        setPriority: unused,
        assign: unused,
        unassign: unused,
        setRepository: unused,
        addLabels: unused,
        removeLabels: unused,
        park: unused,
        setType: unused,
        setTypes: unused,
        plan: unused,
        reorder: unused,
        setParent: unused,
        addRelation: unused,
        pickUpMade: unused,
        removeRelation: unused,
        markDuplicate: unused,
        accept: unused,
        decline: unused,
        snooze: unused,
        unsnooze: unused,
        chooseTeam: unused,
        moveToTeam: unused,
        batch: unused,
        ...commands
      })
    ),
    Context.add(LabelQueries, LabelQueries.of({ list: () => Effect.succeed({ items: [bug] }) })),
    Context.add(LabelCommands, LabelCommands.of({ create: unused, update: unused, delete: unused, ...labelCommands })),
    Context.add(TaskTypeQueries, TaskTypeQueries.of({ list: () => Effect.succeed({ items: [query] }) })),
    Context.add(
      TaskTypeCommands,
      TaskTypeCommands.of({ create: unused, update: unused, setDefault: unused, remove: unused, ...typeCommands })
    ),
    Context.add(
      MissionQueries,
      MissionQueries.of({
        list: () => Effect.succeed({ items: [launch] }),
        get: input =>
          input.projectId === launch.id
            ? Effect.succeed(launch)
            : Effect.fail(new MissionNotFound({ projectId: input.projectId })),
        progress: () => Effect.succeed(launchProgress),
        tasks: () => Effect.succeed({ items: [task] }),
        updates: unused,
        drafts: unused,
        autoPost: unused,
        deliveryGrant: unused,
        deliveryGrantActs: unused,
        ...options.missionQueries
      })
    ),
    Context.add(
      MissionCommands,
      MissionCommands.of({
        create: unused,
        update: unused,
        delete: unused,
        addMilestone: unused,
        updateMilestone: unused,
        reorderMilestones: unused,
        deleteMilestone: unused,
        postUpdate: unused,
        draftUpdate: unused,
        postDraft: unused,
        discardDraft: unused,
        releaseAddressee: unused,
        setAutoPost: unused,
        setDeliveryGrant: unused,
        revokeDeliveryGrant: unused,
        addMember: unused,
        removeMember: unused,
        ...projectCommands
      })
    ),
    Context.add(
      VisionQueries,
      VisionQueries.of({
        list: () => Effect.succeed({ items: [growth] }),
        get: input =>
          input.visionId === growth.id
            ? Effect.succeed(growth)
            : Effect.fail(new VisionNotFound({ visionId: input.visionId }))
      })
    ),
    Context.add(
      VisionCommands,
      VisionCommands.of({
        create: unused,
        update: unused,
        delete: unused,
        linkProject: unused,
        unlinkProject: unused,
        addMember: unused,
        removeMember: unused,
        ...options.visionCommands
      })
    ),
    Context.add(
      SavedViewQueries,
      SavedViewQueries.of({
        list: input => Effect.sync(() => (received.push(input), { items: [savedView] })),
        get: input =>
          input.viewId === savedView.id
            ? Effect.succeed(savedView)
            : Effect.fail(new SavedViewNotFound({ viewId: input.viewId })),
        run: input => Effect.sync(() => (received.push(input), { items: [task] }))
      })
    ),
    Context.add(
      SavedViewCommands,
      SavedViewCommands.of({
        create: input => Effect.sync(() => (received.push(input), savedView)),
        update: input => Effect.sync(() => (received.push(input), savedView)),
        delete: input => Effect.sync(() => void received.push(input)),
        star: input =>
          Effect.sync(
            () => (
              received.push(input),
              input.starred ? { ...savedView, starredAt: '2026-10-25T00:00:00.000Z' } : savedView
            )
          )
      })
    ),
    Context.add(
      TaskTemplateQueries,
      TaskTemplateQueries.of({ list: input => Effect.sync(() => (received.push(input), { items: [bugReport] })) })
    ),
    Context.add(
      TaskTemplateCommands,
      TaskTemplateCommands.of({
        create: input => Effect.sync(() => (received.push(input), bugReport)),
        update: input => Effect.sync(() => (received.push(input), bugReport)),
        delete: input => Effect.sync(() => void received.push(input))
      })
    ),
    Context.add(
      RunOperations,
      // SAFETY: test double; only the members this test exercises are provided.
      {
        requireDeployedLoop: (input: { readonly loop: string }) =>
          input.loop === 'build'
            ? Effect.void
            : Effect.fail(new ApplicationError('loop_not_deployed', `The Loop "${input.loop}" is not deployed`))
      } as never
    ),
    Context.add(
      TaskThreadService,
      // SAFETY: test double; only the members this test exercises are provided.
      {
        create: (_actor: ActorContext, taskId: string, input: TaskThreadEntryCreate) =>
          Effect.sync(() => (comments.push([taskId, input]), {})),
        react: (actor: ActorContext, taskId: string, entryId: string, input: TaskThreadReactionSet) =>
          Effect.sync(() => (reactions.push([actor.actorId, taskId, entryId, input]), reactedEntry))
      } as never
    ),
    Context.add(
      MissionReleases,
      // SAFETY: test double; only the members this test exercises are provided.
      { delivery: () => Effect.succeed({ repositories: [] }) } as never
    ),
    Context.add(
      AgentBindings,
      AgentBindings.of({
        holdsRunner: () => Effect.succeed(true),
        find: () => Effect.succeed({ workspaceId: 'ws_1' })
      })
    ),
    Context.add(
      WorkspaceAccessService,
      // SAFETY: test double; only the members this test exercises are provided.
      {
        requireWorkspaceMember: () =>
          options.member === false
            ? Effect.fail(new ForbiddenError('Workspace membership required'))
            : Effect.succeed({ workspaceRole: 'member' })
      } as never
    )
  )

  const app = createApp({
    context,
    config: testConfig,
    // SAFETY: test double; only the members this test exercises are provided.
    auth: {
      handler: () => new Response('auth'),
      api: {
        getSession: () =>
          Promise.resolve(
            options.agent === undefined ? { user: { id: 'user_1' }, session: { activeOrganizationId: 'ws_1' } } : null
          ),
        getAgentSession: () =>
          Promise.resolve(
            options.agent === undefined
              ? null
              : {
                  user: options.agent === 'autonomous' ? undefined : { id: 'user_1' },
                  agent: {
                    id: 'agent-1',
                    mode: options.agent === 'autonomous' ? 'autonomous' : 'delegated',
                    name: 'Claude Code',
                    capabilityGrants: [{ capability: 'kitman_api', status: 'active' }]
                  }
                }
          )
      }
    } as never
  })

  const call = (method: string, path: string, body?: JsonValue) =>
    Effect.gen(function* () {
      const handler = yield* app

      const response = yield* Effect.promise(() =>
        handler.handle(
          new Request(`http://localhost/v1/workspaces/ws_1${path}`, {
            method,
            headers: {
              ...(options.agent === undefined
                ? undefined
                : { authorization: `Bearer ${options.agent}-token`, [agentSessionHeader]: 'session-1' }),
              ...(options.agent === 'step' ? { [StepCredentialHeader]: 'step' } : undefined),
              ...(body === undefined ? undefined : { 'content-type': 'application/json' })
            },
            ...(body === undefined ? undefined : { body: encodeJsonStringSync(body) })
          })
        )
      )

      const json: unknown = yield* Effect.promise(() => response.json())

      return { status: response.status, json }
    })

  return { call, received, comments, reactions }
}

const bugReport = {
  id: TaskTemplateId.make('template-1'),
  name: 'Bug report',
  loop: 'build',
  body: 'What happened?',
  acceptanceCriteria: ['A test reproduces it'],
  labelIds: []
}

describe('Task template routes', () => {
  const actor = { type: 'human', id: 'user_1' }

  it.effect("lists a Team's templates and saves one whose Loop is deployed", () =>
    Effect.gen(function* () {
      const { call, received } = testApp()

      expect(yield* call('GET', '/task-templates?teamId=team-1')).toEqual({ status: 200, json: { items: [bugReport] } })
      expect(yield* call('POST', '/task-templates', { name: 'Bug report', loop: 'build' })).toEqual({
        status: 200,
        json: bugReport
      })
      expect((yield* call('PATCH', '/task-templates/template-1', { loop: null })).status).toBe(200)
      expect(yield* call('DELETE', '/task-templates/template-1')).toEqual({ status: 200, json: { items: [bugReport] } })
      expect(received).toEqual([
        { workspaceId: 'ws_1', teamId: 'team-1' },
        { workspaceId: 'ws_1', actor, name: 'Bug report', loop: 'build' },
        { workspaceId: 'ws_1', actor, templateId: 'template-1', loop: null },
        { workspaceId: 'ws_1', actor, templateId: 'template-1' },
        { workspaceId: 'ws_1' }
      ])
    })
  )

  it.effect('refuses a template whose Loop is not deployed, saying why, and saves nothing', () =>
    Effect.gen(function* () {
      const { call, received } = testApp()

      const created = yield* call('POST', '/task-templates', { name: 'Docs', loop: 'publish-docs' })
      const changed = yield* call('PATCH', '/task-templates/template-1', { loop: 'publish-docs' })

      for (const refused of [created, changed])
        expect(refused).toMatchObject({
          status: 400,
          json: { error: { code: 'loop_not_deployed', message: 'The Loop "publish-docs" is not deployed' } }
        })
      expect(received).toEqual([])
    })
  )
})

const reactedEntry = {
  id: 'entry-1',
  workspaceId: 'ws_1',
  taskId: 'task-1',
  kind: 'note',
  content: 'Fixed it',
  metadata: {},
  actorType: 'human',
  actorId: 'user_2',
  createdAt: '2026-10-25T00:00:00.000Z',
  reactions: [{ reaction: 'thumbs_up', actors: [{ actorType: 'human', actorId: 'user_1' }] }]
}

describe('Thread reaction routes', () => {
  const reactionPath = '/tasks/task-1/thread-entries/entry-1/reactions'

  it.effect('reacts to a thread entry as the person asking', () =>
    Effect.gen(function* () {
      const { call, reactions } = testApp()

      expect(yield* call('PUT', reactionPath, { reaction: 'thumbs_up', reacted: true })).toEqual({
        status: 200,
        json: reactedEntry
      })
      expect((yield* call('PUT', reactionPath, { reaction: 'shrug', reacted: true })).status).toBe(422)
      expect(reactions).toEqual([['user_1', 'task-1', 'entry-1', { reaction: 'thumbs_up', reacted: true }]])
    })
  )

  it.effect('refuses a non-member adding a reaction', () =>
    Effect.gen(function* () {
      const { call, reactions } = testApp({}, {}, {}, {}, { member: false })

      expect((yield* call('PUT', reactionPath, { reaction: 'thumbs_up', reacted: true })).status).toBe(403)
      expect(reactions).toEqual([])
    })
  )
})

describe('Triage routes', () => {
  it.effect('lists my Triage or a Team’s, and accepts, declines with a comment, snoozes and unsnoozes', () =>
    Effect.gen(function* () {
      const calls: unknown[] = []

      const record =
        (name: string) =>
        <Input>(input: Input) =>
          Effect.sync(() => {
            calls.push([name, input])

            // SAFETY: test double; the routes read the Task back through TaskQueries.
            return { id: task.id } as never
          })

      const { call, received, comments } = testApp({
        accept: record('accept'),
        decline: record('decline'),
        snooze: record('snooze'),
        unsnooze: record('unsnooze')
      })

      const person = { actor: { type: 'human', id: 'user_1' }, cause: { kind: 'person', userId: 'user_1' } }
      const at = { workspaceId: 'ws_1', taskId: 'task-1', ...person }

      expect(yield* call('GET', '/triage')).toEqual({
        status: 200,
        json: {
          items: [{ ...task, appliedRules: ['Route security'] }],
          onDuty: [{ teamId: task.team.id, userId: 'user_1' }]
        }
      })
      expect((yield* call('GET', '/triage?teamId=team-1&includeSnoozed=true')).status).toBe(200)
      expect(received).toEqual([
        { workspaceId: 'ws_1', person: 'user_1', includeSnoozed: false },
        { workspaceId: 'ws_1', person: 'user_1', teamId: 'team-1', includeSnoozed: true }
      ])

      for (const [method, path, body] of [
        ['POST', '/tasks/task-1/triage/accept', { stateId: 's3' }],
        ['POST', '/tasks/task-1/triage/decline', { reason: 'Not ours' }],
        ['POST', '/tasks/task-1/triage/decline', {}],
        ['POST', '/tasks/task-1/triage/snooze', { until: '2026-10-16T09:00:00.000Z' }],
        ['DELETE', '/tasks/task-1/triage/snooze', undefined]
      ] as const)
        expect(yield* call(method, path, body)).toEqual({ status: 200, json: task })

      expect(calls).toEqual([
        ['accept', { stateId: 's3', ...at }],
        ['decline', { reason: 'Not ours', ...at }],
        ['decline', at],
        ['snooze', { until: snoozeEnd, ...at }],
        ['unsnooze', at]
      ])
      expect(comments).toEqual([['task-1', { kind: 'note', content: 'Declined: Not ours' }]])
    })
  )

  it.effect('refuses a Triage action on a Task not in Triage with 409', () =>
    Effect.gen(function* () {
      const { call } = testApp({
        accept: () => Effect.fail(new TriageRefused({ reason: 'The Task is not in Triage' }))
      })

      const refused = yield* call('POST', '/tasks/task-1/triage/accept', {})

      expect(refused.status).toBe(409)
      expect(refused.json).toHaveProperty(['error', '_tag'], 'TriageRefused')
    })
  )
})

describe('Task Relation and sub-task routes', () => {
  it.effect('relates, unrelates, marks duplicates and sets parents for the person acting', () =>
    Effect.gen(function* () {
      const calls: unknown[] = []

      const record =
        (name: string) =>
        <Input>(input: Input) =>
          Effect.sync(() => {
            calls.push([name, input])

            // SAFETY: test double; the routes read the Task back through TaskQueries.
            return { id: task.id } as never
          })

      const { call, received } = testApp({
        addRelation: record('add'),
        removeRelation: input => Effect.asVoid(record('remove')(input)),
        markDuplicate: record('duplicate'),
        setParent: record('parent')
      })

      const person = { actor: { type: 'human', id: 'user_1' }, cause: { kind: 'person', userId: 'user_1' } }

      expect(yield* call('POST', '/tasks/task-1/relations', { kind: 'blocks', relatedTaskId: 'task-2' })).toEqual({
        status: 200,
        json: relations
      })
      expect(yield* call('DELETE', '/tasks/task-1/relations/relation-1')).toEqual({ status: 200, json: relations })
      expect(yield* call('GET', '/tasks/task-1/relations')).toEqual({ status: 200, json: relations })
      expect(yield* call('POST', '/tasks/task-1/duplicate', { canonicalTaskId: 'task-2' })).toEqual({
        status: 200,
        json: task
      })
      expect(yield* call('PUT', '/tasks/task-1/parent', { parentId: 'task-2' })).toEqual({ status: 200, json: task })
      expect(yield* call('PUT', '/tasks/task-1/parent', {})).toEqual({ status: 200, json: task })
      expect(yield* call('GET', '/tasks/task-1/sub-tasks')).toEqual({
        status: 200,
        json: { items: [task], completed: 0, total: 1 }
      })
      expect(calls).toEqual([
        ['add', { kind: 'blocks', relatedTaskId: 'task-2', workspaceId: 'ws_1', taskId: 'task-1', ...person }],
        ['remove', { workspaceId: 'ws_1', taskId: 'task-1', relationId: 'relation-1', ...person }],
        ['duplicate', { canonicalTaskId: 'task-2', workspaceId: 'ws_1', taskId: 'task-1', ...person }],
        ['parent', { parentId: 'task-2', workspaceId: 'ws_1', taskId: 'task-1', ...person }],
        ['parent', { workspaceId: 'ws_1', taskId: 'task-1', ...person }]
      ])
      expect(yield* call('GET', '/tasks?query=KIT')).toEqual({
        status: 200,
        json: { items: [relations.items[0]?.task] }
      })
      expect(received).toEqual([{ workspaceId: 'ws_1', query: 'KIT' }])
      expect((yield* call('GET', '/tasks?query=')).status).toBe(422)
      expect((yield* call('POST', '/tasks/task-1/relations', { kind: 'parent', relatedTaskId: 'task-2' })).status).toBe(
        422
      )
    })
  )

  it.effect('maps cycles and repeats to statuses, naming the error', () =>
    Effect.gen(function* () {
      const { call } = testApp({
        addRelation: input =>
          input.kind === 'blocks'
            ? Effect.fail(new BlockingCycle({ taskId: input.taskId, relatedTaskId: input.relatedTaskId }))
            : Effect.fail(
                new RelationExists({ kind: input.kind, taskId: input.taskId, relatedTaskId: input.relatedTaskId })
              ),
        removeRelation: input => Effect.fail(new TaskRelationNotFound({ relationId: input.relationId })),
        setParent: input => Effect.fail(new ParentCycle({ taskId: input.taskId, parentId: input.parentId ?? '' }))
      })

      const cycle = yield* call('POST', '/tasks/task-1/relations', { kind: 'blocks', relatedTaskId: 'task-2' })
      const repeat = yield* call('POST', '/tasks/task-1/relations', { kind: 'related', relatedTaskId: 'task-2' })
      const parent = yield* call('PUT', '/tasks/task-1/parent', { parentId: 'task-2' })
      const gone = yield* call('DELETE', '/tasks/task-1/relations/relation-9')

      expect([cycle, repeat, parent, gone].map(response => response.status)).toEqual([422, 409, 422, 404])
      expect(cycle.json).toHaveProperty(['error', '_tag'], 'BlockingCycle')
      expect(repeat.json).toHaveProperty(['error', '_tag'], 'RelationExists')
      expect(parent.json).toHaveProperty(['error', '_tag'], 'ParentCycle')
      expect(gone.json).toHaveProperty(['error', '_tag'], 'TaskRelationNotFound')
    })
  )
})

describe('Task routes', () => {
  it.effect('gets a Task by its id or any key, answering with its current key', () =>
    Effect.gen(function* () {
      const { call } = testApp()

      expect(yield* call('GET', '/tasks/OLD-1')).toEqual({ status: 200, json: task })
      expect(yield* call('GET', '/tasks/task-1')).toEqual({ status: 200, json: task })
      expect((yield* call('GET', '/tasks/NOPE-9')).status).toBe(404)
    })
  )

  it.effect('says whether a key it has no Task for was given to a Task that was deleted', () =>
    Effect.gen(function* () {
      const { call } = testApp()

      const deleted = yield* call('GET', '/tasks/PLA-0')
      const unknown = yield* call('GET', '/tasks/NOPE-9')

      expect([deleted.status, unknown.status]).toEqual([404, 404])
      expect(deleted.json).toHaveProperty(['error', 'details'], { taskId: 'PLA-0', deleted: true })
      expect(unknown.json).toHaveProperty(['error', 'details'], { taskId: 'NOPE-9' })
    })
  )

  it.effect('changes, edits and comments on a Task named by any key, and answers 404 for a key naming none', () =>
    Effect.gen(function* () {
      const changed: unknown[] = []

      const record = (input: { readonly taskId: TaskId }) =>
        input.taskId === task.id
          ? Effect.sync(() => {
              changed.push(input.taskId)

              // SAFETY: test double; the route reads only the id.
              return { id: input.taskId } as never
            })
          : Effect.fail(new TaskNotFound({ taskId: input.taskId }))

      const { call, comments } = testApp({ changeState: record, edit: record, decline: record })

      expect((yield* call('POST', '/tasks/OLD-1/state', { stateId: 's2' })).status).toBe(200)
      expect((yield* call('PATCH', '/tasks/PLA-1', { title: 'Ship it' })).status).toBe(200)
      expect((yield* call('POST', '/tasks/OLD-1/triage/decline', { reason: 'Duplicate' })).status).toBe(200)
      expect(changed).toEqual(['task-1', 'task-1', 'task-1'])
      expect(comments).toEqual([['task-1', { kind: 'note', content: 'Declined: Duplicate' }]])

      const unknown = [
        yield* call('POST', '/tasks/NOPE-9/state', { stateId: 's2' }),
        yield* call('PATCH', '/tasks/NOPE-9', { title: 'Ship it' })
      ]

      expect(unknown.map(response => response.status)).toEqual([404, 404])
      expect(changed).toHaveLength(3)
    })
  )

  it.effect('makes a Task by hand, as and for the person acting', () =>
    Effect.gen(function* () {
      const created: unknown[] = []

      const { call } = testApp({
        create: input =>
          Effect.sync(() => {
            created.push(input)

            // SAFETY: test double; the route reads only the id.
            return { id: task.id } as never
          })
      })

      expect(yield* call('POST', '/tasks', { teamId: 'team-1', title: 'Ship it' })).toEqual({ status: 200, json: task })
      expect(created).toEqual([
        {
          teamId: 'team-1',
          title: 'Ship it',
          workspaceId: 'ws_1',
          origin: { kind: 'manual' },
          actor: { type: 'human', id: 'user_1' },
          cause: { kind: 'person', userId: 'user_1' }
        }
      ])
    })
  )

  it.effect("lists a Team's Tasks on the Active tab unless another is asked for", () =>
    Effect.gen(function* () {
      const { call, received } = testApp()

      expect((yield* call('GET', '/teams/team-1/tasks')).status).toBe(200)
      expect((yield* call('GET', '/teams/team-1/tasks?tab=all&limit=50&cursor=abc')).status).toBe(200)
      expect((yield* call('GET', '/teams/team-1/tasks?stateId=s2&cursor=abc')).status).toBe(200)
      expect(received).toEqual([
        { workspaceId: 'ws_1', teamId: 'team-1', query: presetQuery('active'), person: 'user_1' },
        {
          workspaceId: 'ws_1',
          teamId: 'team-1',
          query: presetQuery('all'),
          person: 'user_1',
          limit: 50,
          cursor: 'abc'
        },
        {
          workspaceId: 'ws_1',
          teamId: 'team-1',
          query: presetQuery('active'),
          person: 'user_1',
          stateId: 's2',
          cursor: 'abc'
        }
      ])
      expect((yield* call('GET', '/teams/team-1/tasks?tab=triage')).status).toBe(422)
    })
  )

  it.effect('lists and lays out a Team view for its own query, and refuses one that does not fit', () =>
    Effect.gen(function* () {
      const { call, received } = testApp()

      const mine = {
        ...presetQuery('all'),
        filter: { match: 'any', conditions: [{ field: 'assignee', op: 'in', value: ['me'] }] },
        layout: 'board'
      } as const

      const encoded = encodeURIComponent(encodeJsonStringSync(mine))

      expect((yield* call('GET', `/teams/team-1/tasks?tab=backlog&query=${encoded}`)).status).toBe(200)
      expect(yield* call('GET', `/teams/team-1/board?query=${encoded}`)).toEqual({
        status: 200,
        json: { columns: [{ state: task.state, items: [task] }] }
      })
      expect((yield* call('GET', '/teams/team-1/board')).status).toBe(200)
      expect(received).toEqual([
        { workspaceId: 'ws_1', teamId: 'team-1', query: mine, person: 'user_1' },
        { workspaceId: 'ws_1', teamId: 'team-1', query: mine, person: 'user_1' },
        { workspaceId: 'ws_1', teamId: 'team-1', query: presetQuery('active'), person: 'user_1' }
      ])

      const misfit = encodeURIComponent(
        encodeJsonStringSync({
          ...mine,
          filter: { match: 'all', conditions: [{ field: 'priority', op: 'in', value: ['huge'] }] }
        })
      )

      expect((yield* call('GET', `/teams/team-1/tasks?query=${misfit}`)).status).toBe(422)
    })
  )

  it.effect('lists My tasks for the person asking: assigned, created and subscribed', () =>
    Effect.gen(function* () {
      const { call, received } = testApp()

      expect(yield* call('GET', '/my-tasks/assigned')).toEqual({ status: 200, json: { items: [task] } })
      expect((yield* call('GET', '/my-tasks/created?limit=20&cursor=abc')).status).toBe(200)
      expect((yield* call('GET', '/my-tasks/subscribed')).status).toBe(200)
      expect(received).toEqual([
        { workspaceId: 'ws_1', userId: 'user_1', relation: 'assigned' },
        { workspaceId: 'ws_1', userId: 'user_1', relation: 'created', limit: 20, cursor: 'abc' },
        { workspaceId: 'ws_1', userId: 'user_1', relation: 'subscribed' }
      ])
    })
  )

  it.effect('maps Task errors to statuses, naming the error', () =>
    Effect.gen(function* () {
      const { call } = testApp({
        edit: input => Effect.fail(new TaskChanged({ taskId: input.taskId, revision: 3 })),
        changeState: input => Effect.fail(new StateNotInTeam({ stateId: input.stateId, teamId: 'team-1' })),
        assign: input => Effect.fail(new MemberNotInWorkspace({ userId: input.assigneeId })),
        setRepository: () => Effect.fail(new RepositoryNotFound({ repoBindingId: 'nowhere' })),
        setPriority: input => Effect.fail(new TaskNotFound({ taskId: input.taskId })),
        unassign: input => Effect.fail(new TaskNotFound({ taskId: input.taskId }))
      })

      const stale = yield* call('PATCH', '/tasks/task-1', { description: 'Mine', expectedRevision: 2 })
      const state = yield* call('POST', '/tasks/task-1/state', { stateId: 'elsewhere' })
      const stranger = yield* call('PUT', '/tasks/task-1/assignee', { assigneeId: 'stranger' })
      const repository = yield* call('PUT', '/tasks/task-1/repository', { repoBindingId: 'nowhere' })
      const missing = yield* call('POST', '/tasks/task-9/priority', { priority: 'high' })
      const unassigned = yield* call('DELETE', '/tasks/task-9/assignee')
      const team = yield* call('GET', '/teams/team-9/tasks')

      expect([stale, state, stranger, repository, missing, unassigned, team].map(response => response.status)).toEqual([
        409, 422, 422, 404, 404, 404, 404
      ])
      expect(stale.json).toHaveProperty(['error', '_tag'], 'TaskChanged')
      expect(stale.json).toHaveProperty(['error', 'details'], { taskId: 'task-1', revision: 3 })
      expect(state.json).toHaveProperty(['error', '_tag'], 'StateNotInTeam')
      expect(repository.json).toHaveProperty(['error', '_tag'], 'RepositoryNotFound')
      expect(missing.json).toHaveProperty(['error', '_tag'], 'TaskNotFound')
    })
  )

  it.effect('refuses a description edit without expectedRevision as invalid input, not as a conflict', () =>
    Effect.gen(function* () {
      const edited: unknown[] = []

      const { call } = testApp({
        edit: input => Effect.sync(() => edited.push(input)).pipe(Effect.andThen(Effect.die('not reached')))
      })

      const missing = yield* call('PATCH', '/tasks/task-1', { title: 'Ship it', description: 'Mine' })

      expect(missing.status).toBe(422)
      expect(missing.json).toMatchObject({
        error: {
          message:
            'Invalid body field expectedRevision: required with a description or Acceptance Criteria: read the Task and pass its revision'
        }
      })
      expect(edited).toEqual([])
    })
  )

  it.effect('lists, makes, changes and deletes the Workspace’s Labels', () =>
    Effect.gen(function* () {
      const actor = { type: 'human', id: 'user_1' }
      const received: unknown[] = []

      const { call } = testApp(
        {},
        {
          create: input => Effect.sync(() => (received.push(input), bug)),
          update: input => Effect.sync(() => (received.push(input), bug)),
          delete: input => Effect.sync(() => void received.push(input))
        }
      )

      expect(yield* call('GET', '/labels')).toEqual({ status: 200, json: { items: [bug] } })
      expect(yield* call('POST', '/labels', { name: 'Bug' })).toEqual({ status: 200, json: bug })
      expect((yield* call('PATCH', '/labels/label-bug', { color: '#eb5757' })).status).toBe(200)
      expect(yield* call('DELETE', '/labels/label-bug')).toEqual({ status: 200, json: { items: [bug] } })
      expect(received).toEqual([
        { workspaceId: 'ws_1', actor, name: 'Bug' },
        { workspaceId: 'ws_1', actor, labelId: 'label-bug', color: '#eb5757' },
        { workspaceId: 'ws_1', actor, labelId: 'label-bug' }
      ])
    })
  )

  it.effect('maps Label errors to statuses: a taken name 409, an unknown Label 404', () =>
    Effect.gen(function* () {
      const { call } = testApp(
        { addLabels: input => Effect.fail(new LabelNotFound({ labelId: input.labelIds[0] ?? '' })) },
        {
          create: input => Effect.fail(new LabelNameTaken({ labelName: input.name })),
          update: input => Effect.fail(new LabelNotFound({ labelId: input.labelId })),
          delete: input => Effect.fail(new LabelNotFound({ labelId: input.labelId }))
        }
      )

      const taken = yield* call('POST', '/labels', { name: 'bug' })

      const results = [
        taken,
        yield* call('PATCH', '/labels/nope', { name: 'Docs' }),
        yield* call('DELETE', '/labels/nope'),
        yield* call('POST', '/tasks/task-1/labels/add', { labelIds: ['nope'] }),
        yield* call('POST', '/labels', { name: 'Bad', color: 'red' })
      ]

      expect(results.map(response => response.status)).toEqual([409, 404, 404, 404, 422])
      expect(taken.json).toHaveProperty(['error', '_tag'], 'LabelNameTaken')
    })
  )

  it.effect('adds and removes Labels on a Task, as the person acting', () =>
    Effect.gen(function* () {
      const received: unknown[] = []

      const { call } = testApp({
        addLabels: input =>
          Effect.sync(() => {
            received.push(['add', input.labelIds])

            // SAFETY: test double; the route reads only the id.
            return { id: task.id } as never
          }),
        removeLabels: input =>
          Effect.sync(() => {
            received.push(['remove', input.labelIds])

            // SAFETY: test double; the route reads only the id.
            return { id: task.id } as never
          })
      })

      expect(yield* call('POST', '/tasks/task-1/labels/add', { labelIds: ['label-bug'] })).toEqual({
        status: 200,
        json: task
      })
      expect((yield* call('POST', '/tasks/task-1/labels/remove', { labelIds: ['label-bug'] })).status).toBe(200)
      expect(received).toEqual([
        ['add', ['label-bug']],
        ['remove', ['label-bug']]
      ])
    })
  )

  it.effect('lists, makes, changes, defaults and removes the Workspace’s Task Types', () =>
    Effect.gen(function* () {
      const actor = { type: 'human', id: 'user_1' }
      const received: unknown[] = []

      const { call } = testApp(
        {},
        {},
        {},
        {
          create: input => Effect.sync(() => (received.push(input), query)),
          update: input => Effect.sync(() => (received.push(input), query)),
          setDefault: input => Effect.sync(() => (received.push(input), query)),
          remove: input => Effect.sync(() => void received.push(input))
        }
      )

      expect(yield* call('GET', '/task-types')).toEqual({ status: 200, json: { items: [query] } })
      expect(yield* call('POST', '/task-types', { name: 'Query', defaultLoop: 'monitoring-query' })).toEqual({
        status: 200,
        json: query
      })
      expect((yield* call('PATCH', '/task-types/type-query', { outcome: null })).status).toBe(200)
      expect((yield* call('POST', '/task-types/type-query/default')).status).toBe(200)
      expect(yield* call('POST', '/task-types/type-bug/remove', { replacementId: 'type-query' })).toEqual({
        status: 200,
        json: { items: [query] }
      })
      expect(received).toEqual([
        { workspaceId: 'ws_1', actor, name: 'Query', defaultLoop: 'monitoring-query' },
        { workspaceId: 'ws_1', actor, typeId: 'type-query', outcome: null },
        { workspaceId: 'ws_1', actor, typeId: 'type-query' },
        {
          workspaceId: 'ws_1',
          typeId: 'type-bug',
          replacementId: 'type-query',
          actor,
          cause: { kind: 'person', userId: 'user_1' }
        }
      ])
    })
  )

  it.effect('maps Task Type errors to statuses: a taken name 409, an unknown Type 404, a bad replacement 422', () =>
    Effect.gen(function* () {
      const { call } = testApp(
        { setType: input => Effect.fail(new TaskTypeNotFound({ typeId: input.typeId })) },
        {},
        {},
        {
          create: input => Effect.fail(new TaskTypeNameTaken({ typeName: input.name })),
          update: input => Effect.fail(new TaskTypeNotFound({ typeId: input.typeId })),
          setDefault: input => Effect.fail(new TaskTypeNotFound({ typeId: input.typeId })),
          remove: input => Effect.fail(new TaskTypeReplacementInvalid({ typeId: input.typeId }))
        }
      )

      const taken = yield* call('POST', '/task-types', { name: 'bug' })

      const results = [
        taken,
        yield* call('PATCH', '/task-types/nope', { name: 'Docs' }),
        yield* call('POST', '/task-types/nope/default'),
        yield* call('POST', '/task-types/type-bug/remove', { replacementId: 'type-bug' }),
        yield* call('PUT', '/tasks/task-1/type', { typeId: 'nope' }),
        yield* call('POST', '/task-types', { name: 'Bad', outcome: 'chores' }),
        yield* call('POST', '/tasks/type', { taskIds: [], typeId: 'type-bug' })
      ]

      expect(results.map(response => response.status)).toEqual([409, 404, 404, 422, 404, 422, 422])
      expect(taken.json).toHaveProperty(['error', '_tag'], 'TaskTypeNameTaken')
    })
  )

  it.effect('sets the Task Type of one Task or many, as the person acting', () =>
    Effect.gen(function* () {
      const received: unknown[] = []

      const { call } = testApp({
        setType: input =>
          Effect.sync(() => {
            received.push(['one', input.taskId, input.typeId])

            // SAFETY: test double; the route reads only the id.
            return { id: task.id } as never
          }),
        setTypes: input =>
          Effect.sync(() => {
            received.push(['many', input.taskIds, input.typeId])

            // SAFETY: test double; the route reads only the id.
            return [{ id: task.id }] as never
          })
      })

      expect(yield* call('PUT', '/tasks/task-1/type', { typeId: 'type-bug' })).toEqual({ status: 200, json: task })
      expect(yield* call('POST', '/tasks/type', { taskIds: ['task-1'], typeId: 'type-bug' })).toEqual({
        status: 200,
        json: { items: [task] }
      })
      expect(received).toEqual([
        ['one', 'task-1', 'type-bug'],
        ['many', ['task-1'], 'type-bug']
      ])
    })
  )

  it.effect('reads Projects, their progress and their Tasks', () =>
    Effect.gen(function* () {
      const { call } = testApp()

      expect(yield* call('GET', '/missions')).toEqual({ status: 200, json: { items: [launch] } })
      expect(yield* call('GET', '/missions/launch')).toEqual({ status: 200, json: { ...launch, repositories: [] } })
      expect(yield* call('GET', '/missions/launch/progress')).toEqual({ status: 200, json: launchProgress })
      expect(yield* call('GET', '/missions/launch/tasks')).toEqual({ status: 200, json: { items: [task] } })
      expect((yield* call('GET', '/missions/nope')).status).toBe(404)
    })
  )

  it.effect('keeps no alias at the old Initiative paths, for Projects or Visions', () =>
    Effect.gen(function* () {
      const { call } = testApp()

      expect((yield* call('GET', '/visions/growth')).status).toBe(200)

      for (const path of [
        '/initiatives',
        '/initiatives/growth',
        '/initiatives/launch',
        '/initiatives/launch/progress',
        '/initiatives/launch/tasks'
      ])
        expect((yield* call('GET', path)).status).toBe(404)
    })
  )

  it.effect("gives, reads and ends a Mission's delivery grant as the person acting, and pages its acts", () =>
    Effect.gen(function* () {
      const received: unknown[] = []

      const grant = {
        active: true as const,
        grantId: 'grant-1',
        ceiling: 'deploy' as const,
        deployTargets: ['production'],
        grantedBy: UserId.make('user_1'),
        grantedAt: '2026-10-25T00:00:00.000Z',
        expiresAt: '2026-11-25T00:00:00.000Z'
      }

      const acts = {
        items: [
          {
            id: 'act-1',
            stepKey: 'land',
            act: 'merge' as const,
            outcome: 'refused' as const,
            detail: 'No live grant',
            actedAt: '2026-10-26T00:00:00.000Z',
            updatedAt: '2026-10-26T00:00:00.000Z'
          }
        ],
        nextCursor: 'next'
      }

      const answering =
        <Answer>(answer: Answer) =>
        <Input>(input: Input) =>
          Effect.sync(() => {
            received.push(input)

            return answer
          })

      const { call } = testApp(
        {},
        {},
        { setDeliveryGrant: answering(grant), revokeDeliveryGrant: answering({ active: false as const }) },
        {},
        { missionQueries: { deliveryGrant: answering(grant), deliveryGrantActs: answering(acts) } }
      )

      const path = '/missions/launch/delivery-grant'

      const body = { ceiling: 'deploy', deployTargets: ['production'], expiresAt: '2026-11-25T00:00:00.000Z' }

      expect(yield* call('PUT', path, body)).toEqual({ status: 200, json: grant })
      expect(yield* call('GET', path)).toEqual({ status: 200, json: grant })
      expect(yield* call('DELETE', path)).toEqual({ status: 200, json: { active: false } })
      expect(yield* call('GET', `${path}/acts?limit=1&cursor=after`)).toEqual({ status: 200, json: acts })

      const target = { workspaceId: 'ws_1', projectId: 'launch' }
      const actor = expect.objectContaining({ type: 'human', id: 'user_1' })

      expect(received).toEqual([
        { ...target, actor, ...body, expiresAt: toDate(body.expiresAt) },
        target,
        { ...target, actor },
        { ...target, limit: 1, cursor: 'after' }
      ])
      expect((yield* call('PUT', path, { ceiling: 'everything' })).status).toBe(422)
      expect((yield* call('PUT', path, { ceiling: 'merge', expiresAt: 'next week' })).status).toBe(422)
      expect((yield* call('GET', `${path}/acts?limit=0`)).status).toBe(422)
    })
  )

  it.effect("takes a delivery grant decided through the person's own agent, given the person's words", () =>
    Effect.gen(function* () {
      const received: unknown[] = []

      const ended = <Input>(input: Input) =>
        Effect.sync(() => {
          received.push(input)

          return { active: false as const }
        })

      const { call } = testApp(
        {},
        {},
        { setDeliveryGrant: ended, revokeDeliveryGrant: ended },
        {},
        { agent: 'delegated' }
      )

      const path = '/missions/launch/delivery-grant'

      expect((yield* call('PUT', path, { ceiling: 'merge', personsWords: 'Let the PM merge' })).status).toBe(200)
      expect((yield* call('DELETE', path, { personsWords: 'Stop it' })).status).toBe(200)

      const decided = (words: string) => ({
        workspaceId: 'ws_1',
        projectId: 'launch',
        actor: { type: 'human', id: 'user_1' },
        through: { personId: 'user_1', agentId: 'agent-1', agentName: 'Claude Code', sessionId: 'session-1', words }
      })

      expect(received).toEqual([{ ...decided('Let the PM merge'), ceiling: 'merge' }, decided('Stop it')])
    })
  )

  it.effect("refuses a delivery grant without the person's words, and one by any other agent", () =>
    Effect.gen(function* () {
      const path = '/missions/launch/delivery-grant'
      const words = { personsWords: 'Let the PM merge' }
      const own = testApp({}, {}, {}, {}, { agent: 'delegated' })

      for (const answer of [
        yield* own.call('PUT', path, { ceiling: 'merge' }),
        yield* own.call('DELETE', path),
        yield* own.call('DELETE', path, { personsWords: ' ' })
      ]) {
        expect(answer.status).toBe(403)
        expect(answer.json).toHaveProperty(['error', 'code'], 'persons_words_missing')
      }

      for (const agent of ['step', 'autonomous'] as const) {
        const other = testApp({}, {}, {}, {}, { agent })

        for (const answer of [
          yield* other.call('PUT', path, { ceiling: 'merge', ...words }),
          yield* other.call('DELETE', path, words)
        ]) {
          expect(answer.status).toBe(403)
          expect(answer.json).toHaveProperty(
            ['error', 'message'],
            "Only a person gives, changes or ends a Mission's delivery grant: its lead or a Workspace admin"
          )
        }
      }
    })
  )

  it.effect('answers a delivery grant refused to the person with 403, and an invalid one with 400', () =>
    Effect.gen(function* () {
      const path = '/missions/launch/delivery-grant'

      for (const refusal of [
        new DeliveryGrantNotAllowed({ projectId: 'launch' }),
        new PeopleOnly({ action: "give a Mission's delivery grant" })
      ]) {
        const { call } = testApp(
          {},
          {},
          { setDeliveryGrant: () => Effect.fail(refusal), revokeDeliveryGrant: () => Effect.fail(refusal) }
        )

        for (const answer of [yield* call('PUT', path, { ceiling: 'merge' }), yield* call('DELETE', path)]) {
          expect(answer.status).toBe(403)
          expect(answer.json).toHaveProperty(['error', '_tag'], refusal._tag)
        }
      }

      const { call } = testApp(
        {},
        {},
        {
          setDeliveryGrant: () =>
            Effect.fail(new InvalidDeliveryGrant({ projectId: 'launch', reason: 'deploy_targets_missing' }))
        }
      )

      const invalid = yield* call('PUT', path, { ceiling: 'deploy' })

      expect(invalid.status).toBe(400)
      expect(invalid.json).toHaveProperty(['error', '_tag'], 'InvalidDeliveryGrant')
      expect(invalid.json).toHaveProperty(['error', 'details', 'reason'], 'deploy_targets_missing')

      const missing = new MissionNotFound({ projectId: 'gone' })

      const absent = testApp(
        {},
        {},
        {},
        {},
        { missionQueries: { deliveryGrant: () => Effect.fail(missing), deliveryGrantActs: () => Effect.fail(missing) } }
      )

      expect((yield* absent.call('GET', '/missions/gone/delivery-grant')).status).toBe(404)
      expect((yield* absent.call('GET', '/missions/gone/delivery-grant/acts')).status).toBe(404)
    })
  )

  it('documents on every delivery grant route that it does not bound external CI pipelines', () => {
    const { paths } = toOpenAPISchema(kitmanApiContract)
    const path = '/v1/workspaces/{workspaceId}/missions/{missionId}/delivery-grant'

    const described = [paths[path]?.get, paths[path]?.put, paths[path]?.delete, paths[`${path}/acts`]?.get].map(
      operation => operation?.description
    )

    for (const description of described) {
      expect(description).toContain("bounds Kitman's own merge, tag publish and `deploy` command steps")
      expect(description).toContain('does not bound external CI pipelines that a merge or tag push triggers')
    }
  })

  it.effect('an approved draft names its drafter and approver', () =>
    Effect.gen(function* () {
      const approved = {
        id: MissionUpdateId.make('draft-1'),
        projectId: launch.id,
        authorId: UserId.make('user_1'),
        draftedBy: { kind: 'agent' as const, agent: 'PM', runId: 'run-1' },
        approvedBy: UserId.make('user_1'),
        health: 'at_risk' as const,
        note: 'Retrying.',
        postedAt: '2026-10-25T00:00:00.000Z'
      }

      const { call } = testApp({}, {}, { postDraft: () => Effect.succeed(approved) })

      expect(
        yield* call('POST', '/missions/launch/drafts/draft-1/post', { health: 'at_risk', note: 'Retrying.' })
      ).toEqual({ status: 200, json: approved })
    })
  )

  it.effect('makes, changes and deletes Projects and Milestones as the person acting', () =>
    Effect.gen(function* () {
      const received: unknown[] = []

      const record = <Input extends { readonly actor: unknown }>(input: Input) =>
        Effect.sync(() => {
          const { actor: _, ...rest } = input

          received.push(rest)

          return launch
        })

      const { call } = testApp(
        {},
        {},
        {
          create: record,
          update: record,
          delete: input => Effect.asVoid(record(input)),
          addMilestone: record,
          updateMilestone: record,
          reorderMilestones: record,
          deleteMilestone: record
        }
      )

      const responses = [
        yield* call('POST', '/missions', { name: 'Launch', targetDate: '2026-12-01' }),
        yield* call('PATCH', '/missions/launch', { status: 'active', targetDate: null }),
        yield* call('POST', '/missions/launch/milestones', { name: 'Alpha' }),
        yield* call('PATCH', '/missions/launch/milestones/alpha', { name: 'Alpha one' }),
        yield* call('POST', '/missions/launch/milestones/reorder', { milestoneIds: ['alpha'] }),
        yield* call('DELETE', '/missions/launch/milestones/alpha'),
        yield* call('DELETE', '/missions/launch')
      ]

      expect(responses.map(response => response.status)).toEqual([200, 200, 200, 200, 200, 200, 200])
      expect(responses.at(-1)?.json).toEqual({ items: [launch] })
      expect(received).toEqual([
        { workspaceId: 'ws_1', name: 'Launch', targetDate: '2026-12-01' },
        { workspaceId: 'ws_1', projectId: 'launch', status: 'active', targetDate: null },
        { workspaceId: 'ws_1', projectId: 'launch', name: 'Alpha' },
        { workspaceId: 'ws_1', projectId: 'launch', milestoneId: 'alpha', name: 'Alpha one' },
        { workspaceId: 'ws_1', projectId: 'launch', milestoneIds: ['alpha'] },
        { workspaceId: 'ws_1', projectId: 'launch', milestoneId: 'alpha' },
        { workspaceId: 'ws_1', projectId: 'launch' }
      ])
    })
  )

  it.effect('lists and reads Visions with their Projects, and refuses a non-member the list', () =>
    Effect.gen(function* () {
      expect(yield* testApp().call('GET', '/visions')).toEqual({ status: 200, json: { items: [growth] } })
      expect(yield* testApp().call('GET', '/visions/growth')).toEqual({ status: 200, json: growth })
      expect((yield* testApp().call('GET', '/visions/nope')).status).toBe(404)
      expect((yield* testApp({}, {}, {}, {}, { member: false }).call('GET', '/visions')).status).toBe(403)
    })
  )

  it.effect('makes, changes, links, unlinks and deletes Visions as the person acting', () =>
    Effect.gen(function* () {
      const received: unknown[] = []

      const record = <Input extends { readonly actor: unknown }>(input: Input) =>
        Effect.sync(() => {
          const { actor: _, ...rest } = input

          received.push(rest)

          return growth
        })

      const { call } = testApp(
        {},
        {},
        {},
        {},
        {
          visionCommands: {
            create: record,
            update: record,
            delete: input => Effect.asVoid(record(input)),
            linkProject: record,
            unlinkProject: record
          }
        }
      )

      const responses = [
        yield* call('POST', '/visions', { name: 'Growth', targetDate: '2026-12-31' }),
        yield* call('PATCH', '/visions/growth', { status: 'active', ownerId: null }),
        yield* call('PUT', '/visions/growth/missions/launch'),
        yield* call('DELETE', '/visions/growth/missions/launch'),
        yield* call('DELETE', '/visions/growth')
      ]

      expect(responses.map(response => response.status)).toEqual([200, 200, 200, 200, 200])
      expect(responses.at(-1)?.json).toEqual({ items: [growth] })
      expect(received).toEqual([
        { workspaceId: 'ws_1', name: 'Growth', targetDate: '2026-12-31' },
        { workspaceId: 'ws_1', visionId: 'growth', status: 'active', ownerId: null },
        { workspaceId: 'ws_1', visionId: 'growth', projectId: 'launch' },
        { workspaceId: 'ws_1', visionId: 'growth', projectId: 'launch' },
        { workspaceId: 'ws_1', visionId: 'growth' }
      ])

      for (const [method, path] of [
        ['POST', '/initiatives'],
        ['PATCH', '/initiatives/growth'],
        ['DELETE', '/initiatives/growth'],
        ['PUT', '/initiatives/growth/projects/launch'],
        ['DELETE', '/initiatives/growth/projects/launch'],
        ['POST', '/initiatives/growth/members'],
        ['DELETE', '/initiatives/growth/members/ada']
      ] as const)
        expect(
          (yield* call(
            method,
            path,
            method === 'POST' || method === 'PATCH' ? { name: 'Growth', userId: 'ada' } : undefined
          )).status
        ).toBe(404)

      expect(received).toHaveLength(5)
    })
  )

  it.effect('plans a Task, mapping a Milestone of another Project to 422', () =>
    Effect.gen(function* () {
      const received: unknown[] = []

      const { call } = testApp({
        plan: input =>
          input.milestoneId === 'elsewhere'
            ? Effect.fail(new MilestoneNotInMission({ milestoneId: input.milestoneId }))
            : Effect.sync(() => {
                received.push([input.projectId, input.milestoneId])

                // SAFETY: test double; the route reads only the id.
                return { id: task.id } as never
              })
      })

      expect(yield* call('PUT', '/tasks/task-1/plan', { projectId: 'launch', milestoneId: 'alpha' })).toEqual({
        status: 200,
        json: task
      })
      expect((yield* call('PUT', '/tasks/task-1/plan', { milestoneId: 'elsewhere' })).status).toBe(422)
      expect(received).toEqual([['launch', 'alpha']])
    })
  )

  it.effect('refuses an invalid request with 422', () =>
    Effect.gen(function* () {
      const { call } = testApp()

      expect((yield* call('POST', '/tasks', { teamId: 'team-1', title: '' })).status).toBe(422)
      expect((yield* call('POST', '/tasks/task-1/priority', { priority: 'whenever' })).status).toBe(422)
    })
  )
})

describe('Moving and batch routes', () => {
  it.effect('previews and moves a Task to another Team, and applies a batch, as the person acting', () =>
    Effect.gen(function* () {
      const { call, received } = testApp({
        moveToTeam: input =>
          Effect.sync(() => {
            received.push(input)

            // SAFETY: test double; the route reads only the id.
            return { id: task.id } as never
          }),
        batch: input =>
          Effect.sync(() => {
            received.push(input)

            // SAFETY: test double; the route reads only the id.
            return [{ id: task.id }] as never
          })
      })

      const person = { actor: { type: 'human', id: 'user_1' }, cause: { kind: 'person', userId: 'user_1' } }

      expect(yield* call('GET', '/tasks/task-1/team-move?teamId=team-2')).toEqual({
        status: 200,
        json: { key: 'OPS-4', state: task.state, triage: false }
      })
      expect(yield* call('POST', '/tasks/task-1/team', { teamId: 'team-2' })).toEqual({ status: 200, json: task })
      expect(
        yield* call('POST', '/tasks/batch', { taskIds: ['task-1'], command: { kind: 'setPriority', priority: 'high' } })
      ).toEqual({ status: 200, json: { items: [task] } })
      expect(received).toEqual([
        { workspaceId: 'ws_1', taskId: 'task-1', teamId: 'team-2', ...person },
        { workspaceId: 'ws_1', taskId: 'task-1', teamId: 'team-2', ...person },
        { workspaceId: 'ws_1', taskIds: ['task-1'], command: { kind: 'setPriority', priority: 'high' }, ...person }
      ])
    })
  )

  it.effect('moves a batch of Tasks into a Mission, and out of one with setMission naming none', () =>
    Effect.gen(function* () {
      const { call, received } = testApp({
        batch: input =>
          Effect.sync(() => {
            received.push(input)

            // SAFETY: test double; the route reads only the id.
            return [{ id: task.id }] as never
          })
      })

      const person = { actor: { type: 'human', id: 'user_1' }, cause: { kind: 'person', userId: 'user_1' } }

      expect(
        yield* call('POST', '/tasks/batch', {
          taskIds: ['task-1'],
          command: { kind: 'setMission', missionId: 'mission-1' }
        })
      ).toEqual({ status: 200, json: { items: [task] } })
      expect(yield* call('POST', '/tasks/batch', { taskIds: ['task-1'], command: { kind: 'setMission' } })).toEqual({
        status: 200,
        json: { items: [task] }
      })
      expect(received).toEqual([
        {
          workspaceId: 'ws_1',
          taskIds: ['task-1'],
          command: { kind: 'setMission', missionId: 'mission-1' },
          ...person
        },
        { workspaceId: 'ws_1', taskIds: ['task-1'], command: { kind: 'setMission' }, ...person }
      ])
    })
  )

  it.effect('answers a refused batch with the status of the refusal, naming the Task', () =>
    Effect.gen(function* () {
      const { call } = testApp({
        batch: input =>
          Effect.fail(
            new TaskBatchFailed({
              taskId: input.taskIds[0] ?? '',
              key: 'ENG-1',
              error: new StateNotInTeam({ stateId: 'elsewhere', teamId: 'team-1' })
            })
          )
      })

      const refused = yield* call('POST', '/tasks/batch', {
        taskIds: ['task-1'],
        command: { kind: 'changeState', stateId: 'elsewhere' }
      })

      expect(refused.status).toBe(422)
      expect(refused.json).toHaveProperty(['error', '_tag'], 'TaskBatchFailed')
      expect(refused.json).toHaveProperty(['error', 'details', 'error', '_tag'], 'StateNotInTeam')
      expect(refused.json).toMatchObject({
        error: {
          message: "ENG-1: The state is not in the Team's workflow",
          details: {
            taskId: 'task-1',
            key: 'ENG-1',
            error: { details: { stateId: 'elsewhere', teamId: 'team-1' } }
          }
        }
      })
    })
  )
})

describe('Saved View routes', () => {
  it.effect('lists, creates, reads, updates, deletes and runs Saved Views as the person asking', () =>
    Effect.gen(function* () {
      const { call, received } = testApp()
      const create = { name: 'Mine', scope: 'personal', query: presetQuery('active') } as const
      const edited = { ...presetQuery('all'), grouping: 'priority' } as const

      expect(yield* call('GET', '/saved-views')).toEqual({ status: 200, json: { items: [savedView] } })
      expect(yield* call('POST', '/saved-views', create)).toEqual({ status: 200, json: savedView })
      expect(yield* call('GET', '/saved-views/view-1')).toEqual({ status: 200, json: savedView })
      expect((yield* call('PATCH', '/saved-views/view-1', { name: 'Ours' })).status).toBe(200)
      expect(yield* call('DELETE', '/saved-views/view-1')).toEqual({ status: 200, json: { items: [savedView] } })
      expect(yield* call('GET', '/saved-views/view-1/tasks?limit=10')).toEqual({ status: 200, json: { items: [task] } })
      expect(
        (yield* call('GET', `/saved-views/view-1/tasks?query=${encodeURIComponent(encodeJsonStringSync(edited))}`))
          .status
      ).toBe(200)
      expect(received).toEqual([
        { workspaceId: 'ws_1', person: 'user_1' },
        { ...create, workspaceId: 'ws_1', person: 'user_1' },
        { workspaceId: 'ws_1', viewId: 'view-1', person: 'user_1', name: 'Ours' },
        { workspaceId: 'ws_1', viewId: 'view-1', person: 'user_1' },
        { workspaceId: 'ws_1', person: 'user_1' },
        { workspaceId: 'ws_1', viewId: 'view-1', person: 'user_1', limit: 10 },
        { workspaceId: 'ws_1', viewId: 'view-1', person: 'user_1', query: edited }
      ])
    })
  )

  it.effect('stars and unstars a Saved View for the person asking', () =>
    Effect.gen(function* () {
      const { call, received } = testApp()

      expect(yield* call('PUT', '/saved-views/view-1/star', { starred: true })).toEqual({
        status: 200,
        json: { ...savedView, starredAt: '2026-10-25T00:00:00.000Z' }
      })
      expect(yield* call('PUT', '/saved-views/view-1/star', { starred: false })).toEqual({
        status: 200,
        json: savedView
      })
      expect((yield* call('PUT', '/saved-views/view-1/star', {})).status).toBe(422)
      expect(received).toEqual([
        { workspaceId: 'ws_1', viewId: 'view-1', person: 'user_1', starred: true },
        { workspaceId: 'ws_1', viewId: 'view-1', person: 'user_1', starred: false }
      ])
    })
  )

  it.effect('answers 404 for a Saved View the person cannot see', () =>
    Effect.gen(function* () {
      const { call } = testApp()
      const missing = yield* call('GET', '/saved-views/someone-elses')

      expect(missing.status).toBe(404)
      expect(missing.json).toHaveProperty(['error', '_tag'], 'SavedViewNotFound')
    })
  )
})
