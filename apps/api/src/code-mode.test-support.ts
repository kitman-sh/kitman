import { decodeJsonString, encodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import { createKitmanMcpHttpHandler, createSdkOperationDispatcher } from '@kitman/mcp'
import type { KitmanClient } from '@kitman-sh/sdk'
import * as Effect from 'effect/Effect'

/** Runs code through the MCP `execute` tool, whose Code Mode calls `client`, and answers its JSON result. */
export const codeMode = (client: KitmanClient) =>
  Effect.gen(function* () {
    const handler = createKitmanMcpHttpHandler({
      authorizeRequest: () => Effect.succeed(true),
      dispatchOperation: createSdkOperationDispatcher(client)
    })

    yield* Effect.addFinalizer(() => handler.close)

    return (code: string, options: { readonly full?: boolean } = {}) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() =>
          handler(
            new Request('http://localhost/mcp', {
              method: 'POST',
              headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
              body: encodeJsonStringSync({
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/call',
                params: { name: 'execute', arguments: { code, ...options } }
              })
            })
          )
        )

        const body = yield* Effect.promise(() => response.text())

        // The MCP response is the SSE stream's last `data:` event; its result is one JSON text.
        const message = yield* decodeJsonString(
          body
            .split('\n')
            .findLast(line => line.startsWith('data: {'))
            ?.slice(6) ?? body
        )

        const result =
          RuntimeType.isJsonObject(message) && RuntimeType.isJsonObject(message.result) ? message.result : {}

        const [content] = Array.isArray(result.content) ? result.content : []

        if (!RuntimeType.isJsonObject(content) || !RuntimeType.isString(content.text)) return message

        // A tool error's text is its message, not JSON.
        if (result.isError === true) return yield* Effect.die(new Error(content.text))

        return yield* decodeJsonString(content.text)
      })
  })
