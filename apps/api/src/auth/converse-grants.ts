import { conversationGrantAllows, type ConversationGrantSubject } from '@kitman/core/conversation'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonValue } from '@kitman/core/runtime-type'
import type { ConverseScope } from './actor-context'
import { generatedCodeModeRoutes } from './code-mode-routes.generated'

/** A write a converse Step can grant: its Code Mode operation, its route, and what the request is about. */
type GrantableWrite = {
  readonly operation: string
  readonly method: string
  readonly route: RegExp
  readonly subject: (
    path: RegExpExecArray,
    body: RequestBody,
    memorySubject: ConversationGrantSubject | undefined
  ) => ConversationGrantSubject | undefined
}

/** A request's JSON body, or none. */
type RequestBody = JsonValue | undefined

const bodyId = (body: RequestBody, key: string) => {
  const value = RuntimeType.isJsonObject(body) ? body[key] : undefined

  return RuntimeType.isString(value) && value.length > 0 ? value : undefined
}

/** Memory about a Mission, else about a Vision; Memory about neither names no subject a grant can name. */
const memorySubject = (_path: RegExpExecArray, body: RequestBody): ConversationGrantSubject | undefined => {
  const mission = bodyId(body, 'missionId')
  const vision = bodyId(body, 'visionId')

  if (mission !== undefined) return vision === undefined ? { mission } : undefined

  return vision === undefined ? undefined : { vision }
}

const pathId = (path: RegExpExecArray) => decodeURIComponent(path[1] ?? '')

const memoryRoutes = { edit: /^\/v1\/memories\/([^/]+)$/u, deprecate: /^\/v1\/memories\/([^/]+)\/deprecate$/u }

/** The Memory a write to one Memory names, whose subject the grant check must look up. */
export const memoryOfWrite = (method: string, pathname: string) => {
  const route = { PATCH: memoryRoutes.edit, POST: memoryRoutes.deprecate }[method.toUpperCase()]

  const path = route?.exec(pathname)

  return path === null || path === undefined ? undefined : pathId(path)
}

const grantableWrites: readonly GrantableWrite[] = [
  {
    operation: 'memories.create',
    method: 'POST',
    route: /^\/v1\/workspaces\/[^/]+\/memories\/?$/u,
    subject: memorySubject
  },
  {
    operation: 'memories.propose',
    method: 'POST',
    route: /^\/v1\/workspaces\/[^/]+\/memories\/propose$/u,
    subject: memorySubject
  },
  {
    operation: 'memories.edit',
    method: 'PATCH',
    route: memoryRoutes.edit,
    subject: (_path, _body, memorySubject) => memorySubject
  },
  {
    operation: 'memories.deprecate',
    method: 'POST',
    route: memoryRoutes.deprecate,
    subject: (_path, _body, memorySubject) => memorySubject
  },
  {
    operation: 'visions.pm.shape',
    method: 'POST',
    route: /^\/v1\/workspaces\/[^/]+\/visions\/([^/]+)\/pm\/shape$/u,
    subject: path => ({ vision: pathId(path) })
  },
  {
    operation: 'proposals.proposeMission',
    method: 'POST',
    route: /^\/v1\/visions\/([^/]+)\/mission-proposals$/u,
    subject: path => ({ vision: pathId(path) })
  },
  {
    operation: 'proposals.reviseMission',
    method: 'POST',
    route: /^\/v1\/visions\/([^/]+)\/mission-proposals\/[^/]+\/revisions$/u,
    subject: path => ({ vision: pathId(path) })
  },
  {
    operation: 'runs.steer',
    method: 'POST',
    route: /^\/v1\/runs\/([^/]+)\/steer$/u,
    subject: path => ({ run: pathId(path) })
  }
]

/** The session's own lease: submitting its Output and renewing. */
const leaseWrites = new Set(['/v1/runs/conversation/output', '/v1/runs/conversation/renew'])

const readMethods = new Set(['GET', 'HEAD', 'OPTIONS'])

/** Code Mode reads the API serves as a POST, because their input is a body. */
const postReads = new Set(['runs.preview', 'kits.plan', 'feedback.preview', 'similar.find'])

/** The Code Mode operation a request makes, from its Elysia route such as `/v1/runs/:runId/steer`. */
const codeModeRouteOf = (method: string, route: string) =>
  generatedCodeModeRoutes[`${method} ${route.replace(/\/:[^/]+/gu, '/{}').replace(/(?<=.)\/$/u, '')}`]

/**
 * The operation a converse session's request is refused, or undefined when it may go on to the starter's own
 * authorization: reads, its own lease, and writes one of its Step's grants names about the request's subject.
 */
export function converseRefusal(
  scope: ConverseScope,
  request: {
    readonly method: string
    readonly pathname: string
    readonly route: string
    readonly body: RequestBody
    /** What the Memory a write to one Memory names is about, as `memoryOfWrite` found it; none when it is about neither. */
    readonly memorySubject?: ConversationGrantSubject | undefined
  }
): string | undefined {
  const method = request.method.toUpperCase()

  const codeMode = codeModeRouteOf(method, request.route)

  if (
    readMethods.has(method) ||
    codeMode?.readOnly === true ||
    (codeMode !== undefined && postReads.has(codeMode.operation)) ||
    (method === 'POST' && leaseWrites.has(request.pathname))
  )
    return undefined

  for (const write of grantableWrites) {
    const path = write.method === method ? write.route.exec(request.pathname) : null

    if (path !== null)
      return conversationGrantAllows(
        scope.grants,
        write.operation,
        write.subject(path, request.body, request.memorySubject)
      )
        ? undefined
        : write.operation
  }

  return codeMode?.operation ?? `${method} ${request.route.replace(/^\/v1(?=\/)/u, '')}`
}
