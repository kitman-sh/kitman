import * as BunHttpServer from '@effect/platform-bun/BunHttpServer'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'

/** One call of a tool that Codex offers, by its name (and optional namespace, such as `mcp__kitman`). */
export type CodexCall = {
  readonly namespace?: string
  readonly tool: string
  readonly input: Schema.Json
}

const Tool = Schema.Struct({
  type: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  tools: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.optionalKey(Schema.String) })))
})

const ResponsesRequest = Schema.Struct({
  tools: Schema.optionalKey(Schema.Array(Tool)),
  input: Schema.Array(
    Schema.Struct({
      type: Schema.optionalKey(Schema.String),
      role: Schema.optionalKey(Schema.String),
      content: Schema.optionalKey(Schema.Json),
      output: Schema.optionalKey(Schema.Json)
    })
  )
})

const offersTool = (tools: readonly (typeof Tool.Type)[], call: CodexCall) =>
  call.namespace === undefined
    ? tools.some(({ type, name }) => type !== 'namespace' && name === call.tool)
    : tools.some(
        ({ type, name, tools: nested = [] }) =>
          type === 'namespace' && name === call.namespace && nested.some(entry => entry.name === call.tool)
      )

const usageOf = (id: number) => ({
  input_tokens: 100 + id,
  output_tokens: 5 + id,
  total_tokens: 105 + id
})

const eventsOf = (id: number, call: CodexCall | undefined) => {
  const item =
    call === undefined
      ? {
          type: 'message',
          id: `msg_${id}`,
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'done', annotations: [] }]
        }
      : {
          type: 'function_call',
          id: `fc_${id}`,
          call_id: `call_${id}`,
          ...(call.namespace === undefined ? undefined : { namespace: call.namespace }),
          name: call.tool,
          arguments: JSON.stringify(call.input)
        }

  const usage = usageOf(id)

  return [
    { type: 'response.created', response: { id: `resp_${id}` } },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: `resp_${id}`, status: 'completed', output: [item], usage } }
  ]
    .map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join('')
}

/**
 * A server on this machine that speaks OpenAI's Responses API and has Codex make `calls`, one a turn, and then end its
 * turn. `before` runs before the call of its number is given.
 */
export const fakeCodexModel = Effect.fnUntraced(function* (
  calls: readonly CodexCall[],
  {
    before = () => Effect.void,
    address: hostname = '127.0.0.1',
    since,
    key,
    tls
  }: {
    readonly before?: (call: number) => Effect.Effect<void>
    readonly address?: string
    /** Text marking the start of a resumed turn, from where on `calls` are counted. */
    readonly since?: readonly string[]
    /** The API key expected in `Authorization: Bearer <key>`; accepts any request when omitted. */
    readonly key?: string
    /** The certificate it serves HTTPS with. */
    readonly tls?: { readonly cert: string; readonly key: string }
  } = {}
) {
  let outputs: readonly string[] = []
  let conversation = ''
  let answered = 0
  const authorizations: (string | undefined)[] = []
  const toolNamesSeen: string[] = []
  const toolTypesSeen: string[] = []
  const toolsSeen: (typeof Tool.Type)[] = []
  const websocketUpgrades: string[] = []

  const answer = Effect.gen(function* () {
    const { url, headers } = yield* HttpServerRequest.HttpServerRequest

    if (headers.upgrade?.toLowerCase() === 'websocket') {
      websocketUpgrades.push(url)

      return HttpServerResponse.text('websockets unsupported', { status: 426 })
    }

    if (!/^\/v1\/responses(?:\?|$)/u.test(url)) return HttpServerResponse.empty({ status: 404 })

    authorizations.push(headers.authorization)

    if (key !== undefined && headers.authorization !== `Bearer ${key}`)
      return HttpServerResponse.jsonUnsafe(
        { error: { message: 'invalid authorization header', type: 'invalid_request_error' } },
        { status: 401 }
      )

    const { input, tools = [] } = yield* HttpServerRequest.schemaBodyJson(ResponsesRequest)

    for (const tool of tools) {
      if (tool.name !== undefined && !toolNamesSeen.includes(tool.name)) toolNamesSeen.push(tool.name)

      if (tool.type !== undefined && !toolTypesSeen.includes(tool.type)) toolTypesSeen.push(tool.type)

      if (!toolsSeen.some(seen => seen.type === tool.type && seen.name === tool.name)) toolsSeen.push(tool)
    }

    const start =
      since === undefined
        ? 0
        : Math.max(
            0,
            input.findIndex(item => {
              const text = JSON.stringify(item.content ?? '')

              return since.some(marker => text.includes(marker))
            })
          )

    const results = input
      .slice(start)
      .filter(({ type }) => type === 'function_call_output')
      .map(({ output }) => JSON.stringify(output ?? null))

    const at = results.length
    const call = calls[at]

    // Codex also asks for small things of its own without offering tools.
    const isAgent = call !== undefined && offersTool(tools, call)

    if (results.length > outputs.length) outputs = results

    if (tools.length > 0) conversation = encodeUnknownJsonStringSync(input)

    if (isAgent) yield* before(at)

    answered += 1

    return HttpServerResponse.text(eventsOf(answered, isAgent ? call : undefined), {
      contentType: 'text/event-stream'
    })
  }).pipe(Effect.catch(error => Effect.succeed(HttpServerResponse.text(String(error), { status: 400 }))))

  const services = yield* Layer.build(
    BunHttpServer.layer({ port: 0, hostname, ...(tls === undefined ? undefined : { tls }) })
  )

  const { address, serve } = Context.get(services, HttpServer.HttpServer)
  yield* serve(answer).pipe(Effect.provide(services))

  if (!('port' in address)) return yield* Effect.die('The model server has no port')

  return {
    port: address.port,
    outputs: () => outputs,
    conversation: () => conversation,
    authorizations: () => authorizations,
    toolNamesSeen: () => toolNamesSeen,
    toolTypesSeen: () => toolTypesSeen,
    toolsSeen: () => toolsSeen,
    websocketUpgrades: () => websocketUpgrades
  }
})
