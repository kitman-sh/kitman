import * as BunHttpServer from '@effect/platform-bun/BunHttpServer'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'

/** One call of a tool that Pi or OpenCode offers. */
export type ChatCall = {
  /** Exact tool name, or a suffix (e.g. `submit_output`) matched against the offered tools. */
  readonly tool: string
  readonly input: Schema.Json
}

const ChatTool = Schema.Struct({
  type: Schema.optionalKey(Schema.String),
  function: Schema.Struct({ name: Schema.String })
})

const ChatRequest = Schema.Struct({
  tools: Schema.optionalKey(Schema.Array(ChatTool)),
  messages: Schema.Array(
    Schema.Struct({
      role: Schema.String,
      content: Schema.optionalKey(Schema.NullOr(Schema.Json)),
      tool_call_id: Schema.optionalKey(Schema.String)
    })
  )
})

const resolveTool = (
  tools: readonly (typeof ChatTool.Type)[],
  wanted: string,
  input: Schema.Json
): { readonly name: string; readonly input: Schema.Json } | undefined => {
  const names = tools.map(tool => tool.function.name)

  const direct =
    names.find(name => name === wanted) ??
    names.find(name => name.endsWith(`__${wanted}`) || name.endsWith(`_${wanted}`))

  if (direct !== undefined) return { name: direct, input }

  // OpenCode 2.x exposes Kitman MCP tools through its `execute` Code Mode tool.
  if (wanted === 'submit_output' && names.includes('execute'))
    return {
      name: 'execute',
      input: { code: `return await tools.kitman.submit_output(${encodeUnknownJsonStringSync(input)})` }
    }

  return undefined
}

const eventsOf = (id: number, call: { readonly name: string; readonly input: Schema.Json } | undefined) => {
  const chunk = (delta: Schema.Json, finish_reason: string | null, usage?: Schema.Json) => ({
    id: `chatcmpl-${id}`,
    object: 'chat.completion.chunk',
    created: 0,
    model: 'fake-model',
    choices: [{ index: 0, delta, finish_reason }],
    ...(usage === undefined ? undefined : { usage })
  })

  const delta =
    call === undefined
      ? { role: 'assistant', content: 'done' }
      : {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: `call_${id}`,
              type: 'function',
              function: { name: call.name, arguments: JSON.stringify(call.input) }
            }
          ]
        }

  const end = chunk({}, call === undefined ? 'stop' : 'tool_calls', {
    prompt_tokens: 100 + id,
    completion_tokens: 5 + id,
    total_tokens: 105 + id
  })

  return [...[chunk(delta, null), end].map(event => `data: ${JSON.stringify(event)}\n\n`), 'data: [DONE]\n\n'].join('')
}

/**
 * A server on this machine that speaks OpenAI's Chat Completions API and has Pi or OpenCode make `calls`, one a turn,
 * and then end its turn. `before` runs before the call of its number is given.
 */
export const fakeChatModel = Effect.fnUntraced(function* (
  calls: readonly ChatCall[],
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

  const answer = Effect.gen(function* () {
    const { url, headers } = yield* HttpServerRequest.HttpServerRequest

    if (!/^\/v1\/chat\/completions(?:\?|$)/u.test(url)) return HttpServerResponse.empty({ status: 404 })

    authorizations.push(headers.authorization)

    if (key !== undefined && headers.authorization !== `Bearer ${key}`)
      return HttpServerResponse.jsonUnsafe(
        { error: { message: 'invalid authorization header', type: 'invalid_request_error' } },
        { status: 401 }
      )

    const { messages, tools = [] } = yield* HttpServerRequest.schemaBodyJson(ChatRequest)

    for (const tool of tools) if (!toolNamesSeen.includes(tool.function.name)) toolNamesSeen.push(tool.function.name)

    const start =
      since === undefined
        ? 0
        : Math.max(
            0,
            messages.findIndex(item => {
              const text = JSON.stringify(item.content ?? '')

              return item.role === 'user' && since.some(marker => text.includes(marker))
            })
          )

    const results = messages
      .slice(start)
      .filter(({ role }) => role === 'tool')
      .map(({ content }) => JSON.stringify(content ?? null))

    const at = results.length
    const call = calls[at]
    const resolved = call === undefined ? undefined : resolveTool(tools, call.tool, call.input)

    // Harnesses also send small helper requests without tools (e.g. session titles).
    const isAgent = call !== undefined && resolved !== undefined

    if (results.length > outputs.length) outputs = results

    if (tools.length > 0) conversation = encodeUnknownJsonStringSync(messages)

    if (isAgent) yield* before(at)

    answered += 1

    return HttpServerResponse.text(eventsOf(answered, isAgent ? resolved : undefined), {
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
    toolNamesSeen: () => toolNamesSeen
  }
})
