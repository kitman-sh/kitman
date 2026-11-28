import { rawQuery } from '../raw-query'
import * as Schema from 'effect/Schema'
import { Numeric, standard, standardResponse } from '@kitman/core/schema'
import {
  A2aAgentCard,
  A2aSendMessageRequest,
  A2aTask,
  type A2aMessage,
  type A2aStreamResponse as A2aStreamResponseValue,
  type A2aTask as A2aTaskValue,
  type Session,
  type Task
} from '@kitman/core'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { BadRequestError, ForbiddenError, NotFoundError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { A2aBridgeService } from '../services/a2a-bridge.service'
import type { TeamService } from '../services/team-context.service'
import { SessionService } from '../services/session.service'
import { TaskAssetService } from '../services/task-asset.service'
import { TaskExecutionRecordService } from '../services/task-execution-record.service'
import { withRequestAccessMemo } from '../services/request-access-memo'
import { TaskLinkService } from '../services/task-link.service'
import { TaskService } from '../services/task.service'
import { TaskThreadService } from '../services/task-thread.service'
import { requireTeamContentAccessForActor, WorkspaceAccessService } from '../services/workspace-access.service'
import {
  createAuthenticatedRouteContextParser,
  createPublicRouteContextParser,
  routeContextCandidates
} from './route-context'

const MAX_HISTORY_LENGTH = 100

type A2aPublicRouteContext = {
  readonly run: RunEffect<A2aBridgeService>
}

type A2aAuthenticatedRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<
    | A2aBridgeService
    | TaskService
    | TeamService
    | WorkspaceAccessService
    | SessionService
    | TaskThreadService
    | TaskLinkService
    | TaskAssetService
    | TaskExecutionRecordService
  >
}

const parseA2aPublicRouteContext = createPublicRouteContextParser<A2aPublicRouteContext>()

const parseA2aAuthenticatedRouteContext = createAuthenticatedRouteContextParser<A2aAuthenticatedRouteContext>()

const TaskQuery = Schema.Struct({
  historyLength: Schema.optionalKey(
    Numeric.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(MAX_HISTORY_LENGTH))
  )
})

type A2aTaskSnapshot = {
  readonly task: Task
  readonly session?: Session
  readonly a2aTask: A2aTaskValue
  readonly statusUpdate: A2aStreamResponseValue
}

function hideForbiddenTaskAccess<A, R>(effect: Effect.Effect<A, Error, R>) {
  return Effect.catchIf(
    effect,
    error => error instanceof ForbiddenError,
    () => Effect.fail(new NotFoundError('Task not found'))
  )
}

function requireTeamContentAccess(
  actor: ActorContext,
  team: { readonly workspaceId: string; readonly teamId: string | null | undefined }
) {
  return Effect.gen(function* () {
    const workspaceAccess = yield* WorkspaceAccessService
    yield* requireTeamContentAccessForActor(workspaceAccess, actor, team)
  })
}

function normalizedHistoryLength(value: number | undefined) {
  if (value === undefined) return

  if (!Number.isInteger(value) || value < 0 || value > MAX_HISTORY_LENGTH)
    throw new BadRequestError('A2A historyLength must be an integer between 0 and 100')

  return value
}

function taskSnapshotOptions(historyLength: number | undefined) {
  return historyLength === undefined ? {} : { historyLength }
}

function latestSession(sessions: readonly Session[]) {
  return sessions[0]
}

function taskIdForMessage(message: A2aMessage) {
  if (message.taskId === undefined) throw new BadRequestError('A2A Task-level message requires message.taskId')

  return message.taskId
}

function textContentForMessage(message: A2aMessage) {
  const content = message.parts
    .flatMap(part => ('text' in part ? [part.text] : []))
    .join('\n')
    .trim()

  if (content.length === 0) throw new BadRequestError('A2A Task-level message requires at least one text part')

  return content
}

function threadMetadataForMessage(message: A2aMessage) {
  return {
    a2a: {
      messageId: message.messageId,
      ...(message.contextId === undefined ? undefined : { contextId: message.contextId })
    }
  }
}

function sseResponse(events: readonly A2aStreamResponseValue[]) {
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: {
      'cache-control': 'no-cache',
      'content-type': 'text/event-stream; charset=utf-8'
    }
  })
}

function pathnameFor(requestUrl: string) {
  try {
    return new URL(requestUrl).pathname
  } catch {
    throw new BadRequestError('Invalid A2A request URL')
  }
}

function messageOperationFor(requestUrl: string) {
  const pathname = pathnameFor(requestUrl)

  if (pathname.endsWith('/a2a/message:send')) return 'send'

  if (pathname.endsWith('/a2a/message:stream')) return 'stream'

  throw new NotFoundError('A2A operation not found')
}

function subscribeTaskIdFor(requestUrl: string) {
  const pathname = pathnameFor(requestUrl)
  const marker = '/a2a/tasks/'
  const markerIndex = pathname.indexOf(marker)

  if (markerIndex === -1 || !pathname.endsWith(':subscribe')) throw new NotFoundError('A2A operation not found')

  const encodedTaskId = pathname.slice(markerIndex + marker.length, -':subscribe'.length)

  if (encodedTaskId.length === 0 || encodedTaskId.includes('/')) throw new NotFoundError('A2A operation not found')

  return decodeURIComponent(encodedTaskId)
}

function getA2aTaskSnapshot(actor: ActorContext, taskId: string, input: { readonly historyLength?: number } = {}) {
  return Effect.gen(function* () {
    const historyLength = normalizedHistoryLength(input.historyLength)
    const bridge = yield* A2aBridgeService
    const taskService = yield* TaskService
    const sessionService = yield* SessionService
    const threadService = yield* TaskThreadService
    const linkService = yield* TaskLinkService
    const assetService = yield* TaskAssetService
    const executionRecordService = yield* TaskExecutionRecordService

    const task = yield* taskService.get(taskId)
    yield* hideForbiddenTaskAccess(requireTeamContentAccess(actor, task))

    const { sessions, threadEntries, links, assets, executionRecord } = yield* Effect.all(
      {
        sessions: sessionService.list(actor, task.id),
        threadEntries:
          historyLength === 0
            ? Effect.succeed([])
            : Effect.map(
                threadService.list(actor, task.id, historyLength === undefined ? undefined : { limit: historyLength }),
                page => page.items
              ),
        links: linkService.list(actor, task.id),
        assets: assetService.list(actor, task.id),
        executionRecord: executionRecordService.list({ taskId: task.id, workspaceId: task.workspaceId, query: {} })
      },
      { concurrency: 6 }
    )

    const session = latestSession(sessions.items)

    const a2aTask = yield* bridge.mapTask({
      disclosure: 'authorized',
      task,
      ...(session === undefined ? undefined : { session }),
      threadEntries: threadEntries,
      links: links.items,
      assets: assets.items,
      executionRecord
    })

    const statusUpdate = yield* bridge.mapTaskStatusUpdate({
      task,
      ...(session === undefined ? undefined : { session }),
      executionRecord
    })

    return {
      task,
      ...(session === undefined ? undefined : { session }),
      a2aTask,
      statusUpdate: { statusUpdate }
    } satisfies A2aTaskSnapshot
  }).pipe(withRequestAccessMemo(actor))
}

function recordA2aTaskMessage(actor: ActorContext, message: A2aMessage) {
  return Effect.gen(function* () {
    const threadService = yield* TaskThreadService
    const taskId = taskIdForMessage(message)
    const content = textContentForMessage(message)

    yield* hideForbiddenTaskAccess(
      threadService.create(actor, taskId, {
        kind: 'note',
        content,
        metadata: threadMetadataForMessage(message)
      })
    )

    return taskId
  })
}

function parseA2aJson(contentType: string, request: Request) {
  if (contentType.split(';', 1)[0]?.trim().toLowerCase() === 'application/a2a+json') return request.json()
}

export const A2aDiscoveryRoutes = new Elysia({ tags: ['A2A'] }).get(
  '/.well-known/agent-card.json',
  ({ request, ...context }) => {
    const { run } = parseA2aPublicRouteContext(routeContextCandidates(context).run)

    return run(
      Effect.gen(function* () {
        const service = yield* A2aBridgeService

        return yield* service.getPublicAgentCard({ requestUrl: request.url })
      })
    )
  },
  {
    response: { 200: standardResponse(A2aAgentCard) }
  }
)

export const A2aRoutes = new Elysia({ tags: ['A2A'] })
  .onParse(({ contentType, request }) => parseA2aJson(contentType, request))
  .get(
    '/a2a/extendedAgentCard',
    ({ request, ...context }) => {
      const { actor, run } = parseA2aAuthenticatedRouteContext(
        routeContextCandidates(context).actor,
        routeContextCandidates(context).run
      )

      return run(
        Effect.gen(function* () {
          const service = yield* A2aBridgeService

          return yield* service.getExtendedAgentCard(actor, { requestUrl: request.url })
        })
      )
    },
    {
      response: { 200: standardResponse(A2aAgentCard) }
    }
  )
  .get(
    '/a2a/tasks/:taskId',
    ({ params, query, ...context }) => {
      const { actor, run } = parseA2aAuthenticatedRouteContext(
        routeContextCandidates(context).actor,
        routeContextCandidates(context).run
      )

      return run(
        Effect.gen(function* () {
          return (yield* getA2aTaskSnapshot(actor, params.taskId, taskSnapshotOptions(query.historyLength))).a2aTask
        })
      )
    },
    {
      params: standard(Schema.Struct({ taskId: Schema.String })),
      transform: rawQuery,
      query: standard(TaskQuery),
      response: { 200: standardResponse(A2aTask) }
    }
  )
  .post(
    '/a2a/message*',
    ({ body, request, ...context }) => {
      const { actor, run } = parseA2aAuthenticatedRouteContext(
        routeContextCandidates(context).actor,
        routeContextCandidates(context).run
      )

      return run(
        Effect.gen(function* () {
          const operation = messageOperationFor(request.url)
          const taskId = yield* recordA2aTaskMessage(actor, body.message)

          const snapshot = yield* getA2aTaskSnapshot(
            actor,
            taskId,
            taskSnapshotOptions(body.configuration?.historyLength)
          )

          if (operation === 'send') return { task: snapshot.a2aTask }

          return sseResponse([{ task: snapshot.a2aTask }, snapshot.statusUpdate])
        })
      )
    },
    {
      body: standard(A2aSendMessageRequest)
    }
  )
  .post(
    '/a2a/tasks/*',
    ({ request, query, ...context }) => {
      const { actor, run } = parseA2aAuthenticatedRouteContext(
        routeContextCandidates(context).actor,
        routeContextCandidates(context).run
      )

      return run(
        Effect.gen(function* () {
          const taskId = subscribeTaskIdFor(request.url)
          const snapshot = yield* getA2aTaskSnapshot(actor, taskId, taskSnapshotOptions(query.historyLength))

          return sseResponse([{ task: snapshot.a2aTask }, snapshot.statusUpdate])
        })
      )
    },
    {
      transform: rawQuery,
      query: standard(TaskQuery)
    }
  )
