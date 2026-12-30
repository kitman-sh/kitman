import * as BunHttpServer from '@effect/platform-bun/BunHttpServer'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'

/** One call of a tool that Claude Code offers, by its name there. */
export type ClaudeCall = { readonly tool: string; readonly input: Schema.Json }

const Block = Schema.Struct({ type: Schema.String, content: Schema.optionalKey(Schema.Json) })

const MessagesRequest = Schema.Struct({
  tools: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.optionalKey(Schema.String) }))),
  messages: Schema.Array(Schema.Struct({ content: Schema.Union([Schema.String, Schema.Array(Block)]) }))
})

/** The server-sent events of a message that is `call`, or text that ends the turn. */
const eventsOf = (id: string, call: ClaudeCall | undefined) => {
  const [block, delta, stop_reason] =
    call === undefined
      ? [{ type: 'text', text: '' }, { type: 'text_delta', text: 'done' }, 'end_turn']
      : [
          { type: 'tool_use', id: `toolu_${id}`, name: call.tool, input: {} },
          { type: 'input_json_delta', partial_json: JSON.stringify(call.input) },
          'tool_use'
        ]

  const message = { id: `msg_${id}`, type: 'message', role: 'assistant', model: 'fake-model', content: [] }
  const usage = { input_tokens: 1, output_tokens: 1 }

  return [
    { type: 'message_start', message: { ...message, stop_reason: null, stop_sequence: null, usage } },
    { type: 'content_block_start', index: 0, content_block: block },
    { type: 'content_block_delta', index: 0, delta },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: 'message_stop' }
  ]
    .map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join('')
}

/**
 * A server on this machine that speaks Anthropic's Messages API and has Claude Code make `calls`, one a turn, and then
 * end its turn. `before` runs before the call of its number is given. `outputs` has what each call so far came to.
 */
export const fakeClaudeModel = Effect.fnUntraced(function* (
  calls: readonly ClaudeCall[],
  {
    before = () => Effect.void,
    address: hostname = '127.0.0.1'
  }: {
    readonly before?: (call: number) => Effect.Effect<void>
    /** The address of this machine it listens on. */
    readonly address?: string
  } = {}
) {
  let outputs: readonly string[] = []

  const answer = Effect.gen(function* () {
    const { url } = yield* HttpServerRequest.HttpServerRequest

    if (!/^\/v1\/messages(?:\?|$)/u.test(url)) return HttpServerResponse.empty({ status: 404 })
    const { messages, tools = [] } = yield* HttpServerRequest.schemaBodyJson(MessagesRequest)

    const results = messages
      .flatMap(({ content }) => (Array.isArray(content) ? content : []))
      .filter(({ type }) => type === 'tool_result')
      .map(({ content }) => JSON.stringify(content ?? null))

    const at = results.length
    const call = calls[at]

    // Claude Code also asks for small things of its own, and offers no tools then.
    const isAgent = call !== undefined && tools.some(({ name }) => name === call.tool)

    if (results.length > outputs.length) outputs = results

    if (isAgent) yield* before(at)

    return HttpServerResponse.text(eventsOf(String(at), isAgent ? call : undefined), {
      contentType: 'text/event-stream'
    })
  }).pipe(Effect.catch(error => Effect.succeed(HttpServerResponse.text(String(error), { status: 400 }))))

  const services = yield* Layer.build(BunHttpServer.layer({ port: 0, hostname }))
  const { address, serve } = Context.get(services, HttpServer.HttpServer)
  yield* serve(answer).pipe(Effect.provide(services))

  if (!('port' in address)) return yield* Effect.die('The model server has no port')

  return { port: address.port, outputs: () => outputs }
})
