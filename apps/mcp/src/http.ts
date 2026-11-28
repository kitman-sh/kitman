import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import { createCodeModeExecutionStore } from './code-mode-lifecycle'
import { runMcpEffect } from './platform'
import { createKitmanMcpServer, type CreateKitmanMcpServerOptions } from './server'

class McpHttpError extends Data.TaggedError('McpHttpError')<{ readonly message: string }> {}

/** SSE keep-alive interval, under Bun's 10-second default idle timeout so a long tool call without progress stays connected. */
export const McpSseKeepAliveMillis = 5_000

export type CreateKitmanMcpHttpHandlerOptions = CreateKitmanMcpServerOptions & {
  readonly authorizeRequest?: (request: Request) => Effect.Effect<boolean>
}

export type KitmanMcpHttpHandler = ((request: Request) => Promise<Response>) & {
  readonly close: Effect.Effect<void>
}

export function createKitmanMcpHttpHandler(options: CreateKitmanMcpHttpHandlerOptions = {}): KitmanMcpHttpHandler {
  const { authorizeRequest, ...serverOptions } = options
  // Stateless transports serve one request each; paused executions live in a store shared across requests.
  const executionStore = serverOptions.executionStore ?? createCodeModeExecutionStore()
  let closed = false

  const handleRequest = (request: Request) =>
    Effect.gen(function* () {
      if (!(yield* authorizeRequest?.(request) ?? Effect.succeed(false)))
        return mcpHttpError(401, 'unauthorized', 'MCP HTTP request is not authorized')

      if (closed) return yield* new McpHttpError({ message: 'MCP HTTP handler is closed.' })

      const server = createKitmanMcpServer({ ...serverOptions, executionStore })
      // SSE responses carry a tool's progress notifications to the client mid-call.
      const transport = new WebStandardStreamableHTTPServerTransport({ keepAliveMs: McpSseKeepAliveMillis })
      const close = () => Promise.allSettled([server.close(), transport.close()]).then(() => undefined)

      return yield* Effect.tryPromise({
        try: () => server.connect(transport).then(() => transport.handleRequest(request)),
        catch: error => new McpHttpError({ message: error instanceof Error ? error.message : 'MCP request failed.' })
      }).pipe(
        Effect.map(response => whenResponseEnds(response, close)),
        Effect.onError(() => Effect.promise(close))
      )
    })

  return Object.assign((request: Request) => runMcpEffect(handleRequest(request)), {
    close: Effect.sync(() => {
      closed = true
    })
  })
}

/** Runs `onEnd` once the response body has been read, cancelled or failed, or at once when it has none. */
export function whenResponseEnds(response: Response, onEnd: () => Promise<void>): Response {
  let ended = false

  const end = () => {
    if (ended) return
    ended = true
    void onEnd().catch(() => undefined)
  }

  if (response.body === null) {
    end()

    return response
  }

  const reader = response.body.getReader()

  const body = new ReadableStream<Uint8Array>({
    pull: controller =>
      reader.read().then(
        chunk => {
          if (chunk.done) {
            controller.close()
            end()
          } else controller.enqueue(chunk.value)
        },
        error => {
          controller.error(error)
          end()
        }
      ),
    cancel: reason => {
      end()

      return reader.cancel(reason)
    }
  })

  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
}

function mcpHttpError(status: number, code: string, message: string) {
  return Response.json({ error: { code, message } }, { status })
}
