import type { JsonObject } from '@kitman/core/runtime-type'
import { encodeJsonStringSync } from '@kitman/core/json'
import { TestFailure } from '@kitman/core/test-failure'
import type {
  AuditEvent,
  ContextPackResult,
  TeamReference,
  Session,
  Task,
  TaskAsset,
  TaskDependencyList,
  TaskDependencyView,
  TaskExecutionRecord,
  TaskLink,
  Question,
  StepAttempt,
  TaskMember,
  TaskThreadEntry,
  LiveEvent
} from '@kitman/core'
import { LiveEventTypes } from '@kitman/core'
import { ProgramRunStore, RunFileStore, type ProgramRunStoreValue, type TaskEvidenceEntry } from '@kitman/application'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import type { Telemetry } from '@kitman/core'
import { LiveEventService } from '../services/live-event.service'
import { describe, expect, it } from '@effect/vitest'
import { createApp } from '../app'
import type { ActorContext } from '../auth/actor-context'
import { NotFoundError } from '../http-error'
import type { AppConfigValue } from '../infra/config'
import { TaskDependencyService } from '../services/task-dependency.service'
import { TaskParticipationService, type TaskParticipationServiceValue } from '../services/task-participation.service'
import { TaskExecutionRecordService } from '../services/task-execution-record.service'
import { RunnerService, type RunnerServiceValue } from '../services/runner.service'
import { TaskService, type TaskServiceValue } from '../services/task.service'
import { TaskThreadService } from '../services/task-thread.service'
import { TaskLinkService } from '../services/task-link.service'
import { TaskAssetService } from '../services/task-asset.service'
import { ContextPackService } from '../services/context-pack.service'
import { ForgeContentAccess } from '../services/forge-content-access.service'
import { SessionService } from '../services/session.service'
import { TeamService } from '../services/team-context.service'
import { AuditService } from '../services/audit.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'
import { RunService } from '../services/run.service'
import { taskFixture } from '../test/task-fixtures'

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

const visibleDependency: TaskDependencyView = {
  id: 'dependency-1',
  workspaceId: 'ws_1',
  dependentTask: {
    redacted: false,
    taskId: 'task-1',
    teamId: 'team-1',
    taskKey: 'KIT-1',
    title: 'Dependent Task',
    state: { id: 'team-1:Todo', name: 'Todo', category: 'unstarted' }
  },
  blockingTask: {
    redacted: false,
    taskId: 'task-2',
    teamId: 'team-2',
    taskKey: 'KIT-2',
    title: 'Blocking Task',
    state: { id: 'team-1:In Progress', name: 'In Progress', category: 'started' }
  },
  reason: 'Needs the blocker first',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
}

const redactedDependency: TaskDependencyView = {
  ...visibleDependency,
  blockingTask: {
    redacted: true,
    taskId: 'task-2',
    teamId: 'team-2'
  }
}

const runningStepAttempt: StepAttempt = {
  id: 'step-attempt-1',
  workspaceId: 'ws_1',
  teamId: 'team-1',
  taskId: 'task-1',
  sessionId: 'session-1',
  runId: 'run-1',
  stepSnapshotId: 'step-snapshot-1',
  stepKey: 'execute',
  sequence: 0,
  required: true,
  attempt: 1,
  status: 'running',
  inputManifest: { manifestVersion: 1, assembledAt: '2026-01-01T00:00:00.000Z', entries: [] },
  execution: { agent: { id: 'agent-1' }, runner: { id: 'runner-1' }, harness: 'local_tui', metadata: {} },
  reviewEvidence: [],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:01:00.000Z'
}

const task: Task = taskFixture({
  id: 'task-1',
  taskKey: 'KIT-1',
  workspaceId: 'ws_1',
  teamId: 'team-1',
  title: 'Old task title',
  acceptanceCriteria: [],
  labels: [],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
})

const taskMember: TaskMember = {
  id: 'member-1',
  taskId: 'task-1',
  workspaceId: 'ws_1',
  userId: 'user-2',
  role: 'participant',
  capabilities: ['read', 'comment'],
  createdByActorType: 'human',
  createdByActorId: 'user_1',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
}

const team: TeamReference = { id: 'team-1', workspaceId: 'ws_1', name: 'Team One', key: 'ONE' }

const taskThreadEntry: TaskThreadEntry = {
  id: 'thread-1',
  workspaceId: 'ws_1',
  taskId: 'task-1',
  kind: 'note',
  content: 'Smoke fixture note',
  metadata: {},
  actorType: 'human',
  actorId: 'user_1',
  createdAt: '2026-01-01T00:00:00.000Z'
}

const taskLink: TaskLink = {
  id: 'link-1',
  workspaceId: 'ws_1',
  taskId: 'task-1',
  kind: 'merge_request',
  url: 'https://gitlab.example/mr/1',
  title: 'MR !1',
  metadata: {},
  createdByActorType: 'human',
  createdByActorId: 'user_1',
  createdAt: '2026-01-01T00:00:00.000Z'
}

const taskAsset: TaskAsset = {
  id: 'asset-1',
  workspaceId: 'ws_1',
  taskId: 'task-1',
  filename: 'evidence.txt',
  contentType: 'text/plain',
  byteSize: 128,
  checksumSha256: 'a'.repeat(64),
  status: 'available',
  createdByActorType: 'human',
  createdByActorId: 'user_1',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
}

const session: Session = {
  id: 'session-1',
  workspaceId: 'ws_1',
  teamId: 'team-1',
  taskId: 'task-1',
  actorType: 'human',
  actorId: 'user_1',
  status: 'active',
  startedAt: '2026-01-01T00:00:00.000Z',
  runtimeMetadata: {},
  modelMetadata: {},
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
}

const contextPack: ContextPackResult = {
  contextPackId: 'context-pack-1',
  mode: 'implementation',
  contentMarkdown: '# Context',
  launchBrief: {
    mode: 'implementation',
    taskTitle: 'Old task title',
    teamName: 'Team One',
    summary: 'Task context.'
  },
  contextIndex: [],
  retrievalRefs: [],
  relevanceSummary: {
    included: ['task'],
    omitted: [],
    notes: []
  },
  budget: {
    maxMarkdownChars: 12000,
    markdownChars: 200,
    indexedItemCount: 0,
    retrievalRefCount: 0
  },
  includedDecisionIds: [],
  includedProposalIds: []
}

const auditEvent: AuditEvent = {
  id: 'audit-1',
  workspaceId: 'ws_1',
  actorType: 'human',
  actorId: 'user_1',
  delegatedByUserId: null,
  action: 'task_updated',
  entityType: 'task',
  entityId: 'task-1',
  metadata: {},
  createdAt: '2026-01-01T00:00:00.000Z'
}

function createTaskServiceStub(overrides: Partial<TaskServiceValue> = {}): TaskServiceValue {
  return {
    list: () => Effect.fail(new TestFailure({ message: 'not used' })),
    get: () => Effect.fail(new TestFailure({ message: 'not used' })),
    ...overrides
  }
}

function createRunnerServiceStub(overrides: Partial<RunnerServiceValue> = {}): RunnerServiceValue {
  return {
    list: () => Effect.fail(new TestFailure({ message: 'not used' })),
    summary: () => Effect.fail(new TestFailure({ message: 'not used' })),
    projectedStatuses: () => Effect.fail(new TestFailure({ message: 'not used' })),
    activity: () => Effect.fail(new TestFailure({ message: 'not used' })),
    listModels: () => Effect.fail(new TestFailure({ message: 'not used' })),
    register: () => Effect.fail(new TestFailure({ message: 'not used' })),
    heartbeat: () => Effect.fail(new TestFailure({ message: 'not used' })),
    updateCapabilities: () => Effect.fail(new TestFailure({ message: 'not used' })),
    listReplicas: () => Effect.fail(new TestFailure({ message: 'not used' })),
    registerReplica: () => Effect.fail(new TestFailure({ message: 'not used' })),
    heartbeatReplica: () => Effect.fail(new TestFailure({ message: 'not used' })),
    matchEnvironment: () => Effect.fail(new TestFailure({ message: 'not used' })),
    listControlCommands: () => Effect.fail(new TestFailure({ message: 'not used' })),
    ...overrides
  }
}

function createTaskParticipationServiceStub(
  overrides: Partial<TaskParticipationServiceValue> = {}
): TaskParticipationServiceValue {
  return {
    listMembers: () => Effect.fail(new TestFailure({ message: 'not used' })),
    listCardSummaries: () => Effect.succeed(new Map()),
    addMember: () => Effect.fail(new TestFailure({ message: 'not used' })),
    removeMember: () => Effect.fail(new TestFailure({ message: 'not used' })),
    ...overrides
  }
}

function createTeamRouteContext(taskService: TaskServiceValue, workspaceRole = 'member') {
  return Context.empty().pipe(
    Context.add(TaskService, TaskService.of(taskService)),
    Context.add(RunnerService, RunnerService.of(createRunnerServiceStub())),
    Context.add(
      TeamService,
      TeamService.of({
        listDirectory: () => Effect.succeed([team]),
        get: () => Effect.succeed(team)
      })
    ),
    Context.add(
      WorkspaceAccessService,
      WorkspaceAccessService.of({
        requireWorkspaceMember: () => Effect.succeed({ workspaceRole })
      })
    )
  )
}

function createTaskGraphRouteContext(
  input: {
    readonly taskService?: TaskServiceValue
    readonly taskParticipationService?: TaskParticipationServiceValue
    readonly workspaceRole?: string
  } = {}
) {
  return createTeamRouteContext(input.taskService ?? createTaskServiceStub(), input.workspaceRole).pipe(
    Context.add(
      TaskParticipationService,
      TaskParticipationService.of(input.taskParticipationService ?? createTaskParticipationServiceStub())
    )
  )
}

function createTestApp<R>(context: Context.Context<R>, telemetry?: Telemetry) {
  return createApp({
    context,
    config: testConfig,
    ...(telemetry === undefined ? undefined : { telemetry }),
    // SAFETY: test double; only the members this test exercises are provided.
    auth: {
      handler: () => new Response('auth'),
      api: {
        getSession: () => Promise.resolve({ user: { id: 'user_1' }, session: { activeOrganizationId: 'ws_1' } }),
        getAgentSession: () => Promise.resolve(null)
      }
    } as never
  })
}

describe('Task evidence route', () => {
  const evidence: TaskEvidenceEntry[] = [
    {
      id: 'file-before',
      runId: 'run-filing',
      runTeamId: 'team-1',
      name: 'before.png',
      caption: 'The Runs page before',
      contentType: 'image/png',
      kind: 'image',
      status: 'available'
    },
    {
      id: 'file-log',
      runId: 'run-filing',
      runTeamId: 'team-1',
      name: 'console.log',
      contentType: 'text/plain',
      kind: 'text',
      status: 'available'
    }
  ]

  const evidenceRead = (transcriptReadable: boolean) =>
    Effect.gen(function* () {
      const scopes: unknown[] = []

      const context = createTeamRouteContext(createTaskServiceStub({ get: () => Effect.succeed(task) })).pipe(
        Context.add(
          RunFileStore,
          // SAFETY: test double; only the members this test exercises are provided.
          RunFileStore.of({ taskEvidence: () => Effect.succeed(evidence) } as never)
        ),
        Context.add(
          ForgeContentAccess,
          ForgeContentAccess.of({
            readable: (_, scope) =>
              Effect.sync(() => {
                scopes.push(scope)

                return transcriptReadable
              })
          })
        )
      )

      const app = yield* createTestApp(context)
      const response = yield* Effect.promise(() => app.handle(new Request('http://localhost/v1/tasks/task-1/evidence')))

      return { status: response.status, body: yield* Effect.promise(() => response.json()), scopes }
    })

  it.effect(
    "lists each evidence file with its caption, media type and source Run to a reader of the filing Run's Transcript",
    () =>
      Effect.gen(function* () {
        const read = yield* evidenceRead(true)

        expect(read.status).toBe(200)
        expect(read.body).toEqual({
          files: [
            {
              id: 'file-before',
              runId: 'run-filing',
              name: 'before.png',
              caption: 'The Runs page before',
              contentType: 'image/png',
              kind: 'image',
              status: 'available'
            },
            {
              id: 'file-log',
              runId: 'run-filing',
              name: 'console.log',
              contentType: 'text/plain',
              kind: 'text',
              status: 'available'
            }
          ]
        })
        expect(read.scopes).toEqual([{ workspaceId: 'ws_1', teamId: 'team-1' }])
      })
  )

  it.effect("gives a reader without access to the filing Run's Transcript only how many files there are", () =>
    Effect.gen(function* () {
      const read = yield* evidenceRead(false)

      expect(read.status).toBe(200)
      expect(read.body).toEqual({ count: 2 })
    })
  )
})

describe('Task execution record route', () => {
  it.effect('returns the authorized, cursor-paginated safe execution record', () =>
    Effect.gen(function* () {
      const calls: unknown[] = []

      const record: TaskExecutionRecord = {
        taskId: 'task-1',
        items: [
          {
            id: 'step_attempt:attempt-1',
            taskId: 'task-1',
            occurredAt: '2026-08-03T00:00:00.000Z',
            kind: 'step_attempt',
            stepAttempt: {
              id: 'attempt-1',
              sessionId: 'session-1',
              runId: 'run-1',
              stepSnapshotId: 'step-snapshot-1',
              stepKey: 'execute',
              sequence: 0,
              attempt: 1,
              status: 'running',
              inputManifest: { manifestVersion: 1, assembledAt: '2026-08-03T00:00:00.000Z', entries: [] },
              execution: { agent: { id: 'agent-1' }, runner: { id: 'runner-1' }, harness: 'local_tui' },
              reviewEvidence: [],
              createdAt: '2026-08-03T00:00:00.000Z',
              updatedAt: '2026-08-03T00:00:00.000Z'
            }
          }
        ],
        pageInfo: { limit: 1, hasNextPage: true, nextCursor: 'task-execution-record:v1.cursor' },
        freshness: { generatedAt: '2026-08-03T00:00:01.000Z', isComplete: false, redactedEntryCount: 0 }
      }

      const context = createTeamRouteContext(createTaskServiceStub({ get: () => Effect.succeed(task) })).pipe(
        Context.add(
          TaskExecutionRecordService,
          TaskExecutionRecordService.of({
            rebuild: () => Effect.void,
            list: input =>
              Effect.sync(() => {
                calls.push(input)

                return record
              })
          })
        )
      )

      const app = yield* createTestApp(context)

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request(
            'http://localhost/v1/tasks/task-1/execution-record?limit=1&cursor=task-execution-record%3Av1.cursor'
          )
        )
      )

      expect(response.status).toBe(200)
      expect(yield* Effect.promise(() => response.json())).toEqual(record)
      expect(calls).toEqual([
        {
          taskId: 'task-1',
          workspaceId: 'ws_1',
          query: { limit: 1, cursor: 'task-execution-record:v1.cursor' }
        }
      ])
    })
  )
})

describe('Task Question routes', () => {
  it.effect('lists canonical Questions for an authorized Task', () =>
    Effect.gen(function* () {
      const calls: string[] = []

      const question = {
        id: 'question-1',
        workspaceId: 'ws_1',
        teamId: 'team-1',
        taskId: 'task-1',
        runId: 'run-1',
        stepKey: 'review',
        waitId: 'wait-1',
        prompt: 'Choose a delivery target.',
        acceptsDrafts: false,
        askerWriting: false,
        responderPolicy: { eligibleMemberIds: ['user_1'], allowWorkspaceAdmins: true },
        status: 'open' as const,
        heldTasks: [{ id: 'task-1', key: 'ENG-1' }],
        heldCount: 1,
        createdAt: '2026-08-03T00:00:00.000Z',
        updatedAt: '2026-08-03T00:00:00.000Z'
      }

      const context = createTeamRouteContext(createTaskServiceStub({ get: () => Effect.succeed(task) })).pipe(
        Context.add(
          RunService,
          RunService.of({
            get: () => Effect.fail(new TestFailure({ message: 'not used' })),
            getStepAttempt: () => Effect.fail(new TestFailure({ message: 'not used' })),
            getQuestion: () => Effect.fail(new TestFailure({ message: 'not used' })),
            listTaskQuestions: taskId =>
              Effect.sync(() => {
                calls.push(taskId)

                return [question]
              }),
            listStepAttempts: () => Effect.fail(new TestFailure({ message: 'not used' })),
            listStepSessionUpdates: () => Effect.fail(new TestFailure({ message: 'not used' })),
            listTaskStepAttempts: () => Effect.fail(new TestFailure({ message: 'not used' }))
          })
        )
      )

      const app = yield* createTestApp(context)

      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/tasks/task-1/questions'))
      )

      expect(response.status).toBe(200)
      expect(yield* Effect.promise(() => response.json())).toEqual({ items: [question] })
      expect(calls).toEqual(['task-1'])
    })
  )

  it.effect('answers an open Question as an eligible Task member', () =>
    Effect.gen(function* () {
      const answers: unknown[] = []
      const announced: LiveEvent[] = []

      const question: Question = {
        id: 'question-1',
        workspaceId: 'ws_1',
        teamId: 'team-1',
        taskId: 'task-1',
        runId: 'run-1',
        stepKey: 'review',
        waitId: 'wait-1',
        prompt: 'Choose a delivery target.',
        acceptsDrafts: false,
        askerWriting: false,
        responderPolicy: { eligibleMemberIds: ['user_1'], allowWorkspaceAdmins: false },
        status: 'resumed',
        answer: {
          value: 'Deploy to staging.',
          answeredByUserId: 'user_1',
          answeredAt: '2026-08-03T00:00:00.000Z',
          idempotencyKey: 'answer-1'
        },
        createdAt: '2026-08-03T00:00:00.000Z',
        updatedAt: '2026-08-03T00:00:00.000Z',
        resolvedAt: '2026-08-03T00:00:00.000Z'
      }

      const context = createTeamRouteContext(createTaskServiceStub({ get: () => Effect.succeed(task) })).pipe(
        Context.add(
          TaskParticipationService,
          TaskParticipationService.of({
            listMembers: () =>
              Effect.succeed({
                items: [{ ...taskMember, userId: 'user_1', capabilities: ['read', 'answer_question'] }]
              }),
            addMember: () => Effect.fail(new TestFailure({ message: 'not used' })),
            removeMember: () => Effect.fail(new TestFailure({ message: 'not used' }))
          })
        ),
        Context.add(
          RunService,
          RunService.of({
            get: () => Effect.fail(new TestFailure({ message: 'not used' })),
            getStepAttempt: () => Effect.fail(new TestFailure({ message: 'not used' })),
            listTaskQuestions: () => Effect.fail(new TestFailure({ message: 'not used' })),
            getQuestion: () => {
              const { answer: _answer, resolvedAt: _resolvedAt, ...openQuestion } = question

              return Effect.succeed({ ...openQuestion, status: 'open' as const })
            },
            listStepAttempts: () => Effect.fail(new TestFailure({ message: 'not used' })),
            listStepSessionUpdates: () => Effect.fail(new TestFailure({ message: 'not used' })),
            listTaskStepAttempts: () => Effect.fail(new TestFailure({ message: 'not used' }))
          })
        ),
        Context.add(
          ProgramRunStore,
          // SAFETY: test double; only the members this test exercises are provided.
          ProgramRunStore.of({
            answerQuestion: (input: Parameters<ProgramRunStoreValue['answerQuestion']>[0]) =>
              Effect.sync(() => {
                answers.push(input)

                return question
              })
          } as never)
        ),
        Context.add(
          AuditService,
          AuditService.of({
            record: () => Effect.void,
            recordMany: () => Effect.void,
            list: () => Effect.fail(new TestFailure({ message: 'not used' }))
          })
        ),
        Context.add(
          LiveEventService,
          LiveEventService.of({
            append: event =>
              Effect.sync(() => {
                announced.push(event)

                return event
              }),
            replay: () => Effect.fail(new TestFailure({ message: 'not used' })),
            replayWeb: () => Effect.fail(new TestFailure({ message: 'not used' })),
            validateWebCursor: () => Effect.fail(new TestFailure({ message: 'not used' })),
            currentWebHeadCursor: Effect.fail(new TestFailure({ message: 'not used' })),
            withTransaction: () => Effect.fail(new TestFailure({ message: 'not used' }))
          })
        )
      )

      const app = yield* createTestApp(context)

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/tasks/task-1/questions/question-1/answer', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ value: 'Deploy to staging.', idempotencyKey: 'answer-1' })
          })
        )
      )

      expect(response.status).toBe(200)
      expect(yield* Effect.promise(() => response.json())).toEqual(question)
      expect(answers).toEqual([
        {
          questionId: 'question-1',
          answeredByUserId: 'user_1',
          value: 'Deploy to staging.',
          idempotencyKey: 'answer-1'
        }
      ])
      expect(announced).toEqual([
        expect.objectContaining({
          type: LiveEventTypes.TaskAnswerPosted,
          taskid: 'task-1',
          data: expect.objectContaining({ kind: 'task_detail', operation: 'created', detailId: 'question-1' })
        })
      ])
    })
  )
})

describe('Task routes', () => {
  it.effect('rejects an empty Task thread cursor at the route boundary', () =>
    Effect.gen(function* () {
      const context = createTaskGraphRouteContext().pipe(
        Context.add(
          TaskThreadService,
          TaskThreadService.of({
            create: () => Effect.fail(new TestFailure({ message: 'not used' })),
            react: () => Effect.fail(new TestFailure({ message: 'not used' })),
            list: () => Effect.succeed({ items: [taskThreadEntry] })
          })
        )
      )

      const app = yield* createTestApp(context)

      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/tasks/task-1/thread-entries?cursor='))
      )

      expect(response.status).toBe(400)
      yield* Effect.promise(() =>
        expect(response.json()).resolves.toMatchObject({
          error: { code: 'validation' }
        })
      )
    })
  )

  it.effect('rejects fractional Task thread limits at the route boundary', () =>
    Effect.gen(function* () {
      const context = createTaskGraphRouteContext().pipe(
        Context.add(
          TaskThreadService,
          TaskThreadService.of({
            create: () => Effect.fail(new TestFailure({ message: 'not used' })),
            react: () => Effect.fail(new TestFailure({ message: 'not used' })),
            list: () => Effect.succeed({ items: [taskThreadEntry] })
          })
        )
      )

      const app = yield* createTestApp(context)

      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/tasks/task-1/thread-entries?limit=10.5'))
      )

      expect(response.status).toBe(400)
      yield* Effect.promise(() =>
        expect(response.json()).resolves.toMatchObject({
          error: { code: 'validation' }
        })
      )
    })
  )

  it.effect('aggregates rich Task detail through one authorized route', () =>
    Effect.gen(function* () {
      const calls: string[] = []
      let latestContextPackEffect: Effect.Effect<ContextPackResult, Error> = Effect.succeed(contextPack)

      const context = createTeamRouteContext(
        createTaskServiceStub({
          get: taskId =>
            Effect.sync(() => {
              calls.push(`task:${taskId}`)

              return task
            })
        })
      ).pipe(
        Context.add(
          TaskDependencyService,
          TaskDependencyService.of({
            list: (_actor, taskId) =>
              Effect.sync(() => {
                calls.push(`dependencies:${taskId}`)

                return { items: [visibleDependency] }
              })
          })
        ),
        Context.add(
          TaskThreadService,
          TaskThreadService.of({
            create: () => Effect.fail(new TestFailure({ message: 'not used' })),
            react: () => Effect.fail(new TestFailure({ message: 'not used' })),
            list: (_actor, taskId, options) =>
              Effect.sync(() => {
                calls.push(`thread:${taskId}:${options?.limit ?? 'default'}`)

                return { items: [taskThreadEntry] }
              })
          })
        ),
        Context.add(
          TaskLinkService,
          TaskLinkService.of({
            create: () => Effect.fail(new TestFailure({ message: 'not used' })),
            list: (_actor, taskId, options) =>
              Effect.sync(() => {
                calls.push(`links:${taskId}:${options?.limit ?? 'default'}`)

                return { items: [taskLink] }
              }),
            delete: () => Effect.fail(new TestFailure({ message: 'not used' }))
          })
        ),
        Context.add(
          TaskAssetService,
          TaskAssetService.of({
            createUpload: () => Effect.fail(new TestFailure({ message: 'not used' })),
            list: (_actor, taskId, options) =>
              Effect.sync(() => {
                calls.push(`assets:${taskId}:${options?.limit ?? 'default'}`)

                return { items: [taskAsset] }
              }),
            complete: () => Effect.fail(new TestFailure({ message: 'not used' })),
            getDownloadUrl: () => Effect.fail(new TestFailure({ message: 'not used' })),
            delete: () => Effect.fail(new TestFailure({ message: 'not used' }))
          })
        ),
        Context.add(
          RunService,
          RunService.of({
            get: () => Effect.fail(new TestFailure({ message: 'not used' })),
            getStepAttempt: () => Effect.fail(new TestFailure({ message: 'not used' })),
            getQuestion: () => Effect.fail(new TestFailure({ message: 'not used' })),
            listTaskQuestions: () => Effect.fail(new TestFailure({ message: 'not used' })),
            listStepAttempts: () => Effect.fail(new TestFailure({ message: 'not used' })),
            listStepSessionUpdates: () => Effect.fail(new TestFailure({ message: 'not used' })),
            listTaskStepAttempts: (taskId, _limit) =>
              Effect.sync(() => {
                calls.push(`step-attempts:${taskId}`)

                return [runningStepAttempt]
              })
          })
        ),
        Context.add(
          SessionService,
          SessionService.of({
            create: () => Effect.fail(new TestFailure({ message: 'not used' })),
            list: (_actor, taskId) =>
              Effect.sync(() => {
                calls.push(`sessions:${taskId}`)

                return { items: [session] }
              }),
            get: () => Effect.fail(new TestFailure({ message: 'not used' })),
            listUpdates: () => Effect.fail(new TestFailure({ message: 'not used' })),
            end: () => Effect.fail(new TestFailure({ message: 'not used' })),
            recordUpdate: () => Effect.fail(new TestFailure({ message: 'not used' }))
          })
        ),
        Context.add(
          TaskParticipationService,
          TaskParticipationService.of({
            listMembers: (_actor, taskId) =>
              Effect.sync(() => {
                calls.push(`members:${taskId}`)

                return { items: [taskMember] }
              }),
            addMember: () => Effect.fail(new TestFailure({ message: 'not used' })),
            removeMember: () => Effect.fail(new TestFailure({ message: 'not used' }))
          })
        ),
        Context.add(
          ContextPackService,
          ContextPackService.of({
            generate: () => Effect.fail(new TestFailure({ message: 'not used' })),
            get: () => Effect.fail(new TestFailure({ message: 'not used' })),
            latest: (_actor, taskId, query) =>
              Effect.gen(function* () {
                calls.push(`context-pack:${taskId}:${query?.mode ?? 'default'}`)

                return yield* latestContextPackEffect
              }),
            retrieve: () => Effect.fail(new TestFailure({ message: 'not used' })),
            invalidateTask: () => Effect.fail(new TestFailure({ message: 'not used' }))
          })
        ),
        Context.add(
          AuditService,
          AuditService.of({
            record: () => Effect.fail(new TestFailure({ message: 'not used' })),
            recordMany: () => Effect.fail(new TestFailure({ message: 'not used' })),
            list: input =>
              Effect.sync(() => {
                calls.push(
                  `audit:${input.workspaceId}:${input.entityType ?? 'all'}:${input.entityId ?? 'all'}:${input.limit ?? 'default'}`
                )

                return { items: [auditEvent] }
              })
          })
        )
      )

      const validatedScopes: unknown[] = []

      const boundaryContext = context.pipe(
        Context.add(
          LiveEventService,
          LiveEventService.of({
            append: () => Effect.fail(new TestFailure({ message: 'not used' })),
            replay: () => Effect.fail(new TestFailure({ message: 'not used' })),
            withTransaction: operation =>
              operation({
                // SAFETY: test double; only the members this test exercises are provided.
                db: {} as never,
                append: () => Effect.fail(new TestFailure({ message: 'not used' })),
                appendMany: () => Effect.fail(new TestFailure({ message: 'not used' }))
              }),
            validateWebCursor: (_actor, input) => {
              validatedScopes.push(input)

              return Effect.undefined
            }
          })
        )
      )

      const app = yield* createTestApp(boundaryContext)

      const response = yield* Effect.promise(() => app.handle(new Request('http://localhost/v1/tasks/task-1/detail')))

      expect(response.status).toBe(200)
      expect(yield* Effect.promise(() => response.json())).toEqual({
        task,
        dependencies: [visibleDependency],
        threadEntries: [taskThreadEntry],
        links: [taskLink],
        assets: [taskAsset],
        stepAttempts: [runningStepAttempt],
        sessions: [session],
        members: [taskMember],
        contextPack,
        auditEvents: [auditEvent]
      })
      expect(calls[0]).toBe('task:task-1')
      expect(calls.slice(1).sort()).toEqual([
        'assets:task-1:21',
        'audit:ws_1:task:task-1:21',
        'context-pack:task-1:implementation',
        'dependencies:task-1',
        'links:task-1:21',
        'members:task-1',
        'sessions:task-1',
        'step-attempts:task-1',
        'thread:task-1:21'
      ])

      const bounded = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/tasks/task-1/detail?consistency=lower_bound&taskCursor=acknowledged-cursor')
        )
      )

      expect(bounded.status).toBe(200)
      expect(yield* Effect.promise(() => bounded.json())).toMatchObject({
        task,
        snapshot: {
          source: 'http_snapshot',
          collection: 'task_detail',
          scope: { kind: 'task', workspaceId: 'ws_1', teamId: 'team-1', taskId: 'task-1' },
          capturedAt: expect.any(String),
          consistency: 'lower_bound',
          lowerBound: 'acknowledged-cursor',
          isComplete: true,
          windows: {
            threadEntries: { limit: 20, returned: 1, isComplete: true },
            links: { limit: 20, returned: 1, isComplete: true },
            assets: { limit: 20, returned: 1, isComplete: true },
            auditEvents: { limit: 20, returned: 1, isComplete: true },
            dependencies: { limit: 20, returned: 1, isComplete: true },
            stepAttempts: { limit: 20, returned: 1, isComplete: true },
            sessions: { limit: 20, returned: 1, isComplete: true },
            members: { limit: 20, returned: 1, isComplete: true }
          }
        }
      })
      expect(validatedScopes).toEqual([
        {
          scope: { kind: 'task', workspaceId: 'ws_1', teamId: 'team-1', taskId: 'task-1' },
          afterCursor: 'acknowledged-cursor'
        }
      ])

      const [missingCursor, missingConsistency] = yield* Effect.promise(() =>
        Promise.all([
          app.handle(new Request('http://localhost/v1/tasks/task-1/detail?consistency=lower_bound')),
          app.handle(new Request('http://localhost/v1/tasks/task-1/detail?taskCursor=acknowledged-cursor'))
        ])
      )

      expect(missingCursor.status).toBe(400)
      expect(missingConsistency.status).toBe(400)

      latestContextPackEffect = Effect.fail(new NotFoundError('ContextPack not found'))
      calls.length = 0

      const missingContextPackResponse = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/tasks/task-1/detail'))
      )

      expect(missingContextPackResponse.status).toBe(200)
      expect(yield* Effect.promise(() => missingContextPackResponse.json())).toMatchObject({
        task,
        contextPack: null
      })
      expect(calls).toContain('context-pack:task-1:implementation')
    })
  )

  it.effect('lists dependencies with redacted hidden Task stubs', () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly method: string; readonly actor: ActorContext; readonly id: string }> = []
      const listResponse: TaskDependencyList = { items: [redactedDependency] }

      const context = Context.empty().pipe(
        Context.add(
          TaskDependencyService,
          TaskDependencyService.of({
            list: (actor, taskId) =>
              Effect.sync(() => {
                calls.push({ method: 'list', actor, id: taskId })

                return listResponse
              })
          })
        )
      )

      const app = yield* createTestApp(context)

      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/tasks/task-1/dependencies'))
      )

      expect(response.status).toBe(200)
      expect(yield* Effect.promise(() => response.json())).toEqual(listResponse)
      expect(calls).toMatchObject([{ method: 'list', id: 'task-1', actor: { actorType: 'human', userId: 'user_1' } }])
    })
  )

  it.effect('exposes canonical Task member operations', () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly operation: string; readonly input?: unknown }> = []

      const context = Context.empty().pipe(
        Context.add(
          TaskParticipationService,
          TaskParticipationService.of({
            listMembers: () => Effect.succeed({ items: [taskMember] }),
            addMember: (_actor, _taskId, input) =>
              Effect.sync(() => {
                calls.push({ operation: 'addMember', input })

                return taskMember
              }),
            removeMember: (_actor, _taskId, memberId) =>
              Effect.sync(() => {
                calls.push({ operation: 'removeMember', input: memberId })

                return { id: memberId }
              })
          })
        )
      )

      const app = yield* createTestApp(context)

      const members = yield* Effect.promise(() => app.handle(new Request('http://localhost/v1/tasks/task-1/members')))

      const addMember = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/tasks/task-1/members', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ userId: 'user-2', role: 'participant', capabilities: ['read', 'comment'] })
          })
        )
      )

      const removeMember = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/tasks/task-1/members/member-1', { method: 'DELETE' }))
      )

      expect([members.status, addMember.status, removeMember.status]).toEqual([200, 200, 200])
      expect(yield* Effect.promise(() => members.json())).toEqual({ items: [taskMember] })
      expect(yield* Effect.promise(() => addMember.json())).toEqual(taskMember)
      expect(yield* Effect.promise(() => removeMember.json())).toEqual({ id: 'member-1' })
      expect(calls).toEqual([
        { operation: 'addMember', input: { userId: 'user-2', role: 'participant', capabilities: ['read', 'comment'] } },
        { operation: 'removeMember', input: 'member-1' }
      ])
    })
  )

  it.effect('lists a Team’s Tasks in the thin shape', () =>
    Effect.gen(function* () {
      const listed: Array<{ readonly teamId: string; readonly options: unknown }> = []

      const app = yield* createTestApp(
        createTeamRouteContext(
          createTaskServiceStub({
            list: (teamId, options) =>
              Effect.sync(() => {
                listed.push({ teamId, options })

                return { items: [task], nextCursor: 'next' }
              })
          })
        )
      )

      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/teams/team-1/tasks?limit=1'))
      )

      expect(response.status).toBe(200)
      expect(yield* Effect.promise(() => response.json())).toEqual({ items: [task], nextCursor: 'next' })
      expect(listed).toEqual([{ teamId: 'team-1', options: { limit: 1 } }])
    })
  )

  it.effect('has no legacy route that edits, moves or gates a Task', () =>
    Effect.gen(function* () {
      const app = yield* createTestApp(
        createTeamRouteContext(createTaskServiceStub({ get: () => Effect.succeed(task) }))
      )

      const json = (method: string, body: JsonObject) => ({
        method,
        headers: { 'content-type': 'application/json' },
        body: encodeJsonStringSync(body)
      })

      const statuses = yield* Effect.promise(() =>
        Promise.all(
          [
            new Request('http://localhost/v1/tasks/task-1', json('PATCH', { title: 'Renamed' })),
            new Request('http://localhost/v1/tasks/task-1', { method: 'DELETE' }),
            new Request('http://localhost/v1/tasks/task-1/status', json('POST', { status: 'done' })),
            new Request('http://localhost/v1/tasks/task-1/loop', json('PUT', { loopId: 'loop-1' })),
            new Request('http://localhost/v1/tasks/task-1/dependencies', json('POST', { blockingTaskId: 'task-2' })),
            new Request('http://localhost/v1/tasks/task-1/execution-eligibility'),
            new Request('http://localhost/v1/teams/team-1/task-board'),
            new Request('http://localhost/v1/workspaces/ws_1/task-views'),
            new Request('http://localhost/v1/workspaces/ws_1/task-profiles')
          ].map(request => app.handle(request).then(response => response.status))
        )
      )

      expect(statuses.every(status => status === 404)).toBe(true)
    })
  )
})
