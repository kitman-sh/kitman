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
  readonly subject: (path: RegExpExecArray, body: RequestBody) => ConversationGrantSubject | undefined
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
    operation: 'proposals.proposeMission',
    method: 'POST',
    route: /^\/v1\/visions\/([^/]+)\/mission-proposals$/u,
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
const postReads = new Set(['runs.preview', 'kits.plan', 'feedback.preview'])

/** The Code Mode operation a request makes, from its Elysia route such as `/v1/runs/:runId/steer`. */
const codeModeRouteOf = (method: string, route: string) =>
  generatedCodeModeRoutes[`${method} ${route.replace(/\/:[^/]+/gu, '/{}').replace(/(?<=.)\/$/u, '')}`]

/**
 * The operation a converse session's request is refused, or undefined when it may go on to the starter's own
 * authorization: reads, its own lease, and writes one of its Step's grants names about the request's subject.
 */
export function converseRefusal(
  scope: ConverseScope,
  request: { readonly method: string; readonly pathname: string; readonly route: string; readonly body: RequestBody }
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
      return conversationGrantAllows(scope.grants, write.operation, write.subject(path, request.body))
        ? undefined
        : write.operation
  }

  return codeMode?.operation ?? `${method} ${request.route.replace(/^\/v1(?=\/)/u, '')}`
}
