import * as BunHttpServer from '@effect/platform-bun/BunHttpServer'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import type { FakeClaudeAccount } from './fake-claude-account.test-support'

/** One call of a tool that Claude Code offers, by its name there. */
export type ClaudeCall = { readonly tool: string; readonly input: Schema.Json }

const Block = Schema.Struct({
  type: Schema.String,
  content: Schema.optionalKey(Schema.Json),
  text: Schema.optionalKey(Schema.String)
})

const MessagesRequest = Schema.Struct({
  tools: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.optionalKey(Schema.String) }))),
  messages: Schema.Array(Schema.Struct({ content: Schema.Union([Schema.String, Schema.Array(Block)]) }))
})

type Message = (typeof MessagesRequest.Type)['messages'][number]

const blocksOf = ({ content }: Message): readonly (typeof Block.Type)[] =>
  Predicate.isString(content) ? [{ type: 'text', text: content }] : content

const says = (message: Message | undefined, text: string) =>
  message !== undefined && blocksOf(message).some(block => block.text?.includes(text) === true)

/** What the model says the message of this number took, which differs from message to message. */
const usageOf = (id: number) => ({
  input_tokens: 100 + id,
  cache_creation_input_tokens: 10 + id,
  cache_read_input_tokens: 1000 + id,
  output_tokens: 5 + id
})

/** The server-sent events of a message that is `call`, or text that ends the turn. */
const eventsOf = (id: number, call: ClaudeCall | undefined) => {
  const [block, delta, stop_reason] =
    call === undefined
      ? [{ type: 'text', text: '' }, { type: 'text_delta', text: 'done' }, 'end_turn']
      : [
          { type: 'tool_use', id: `toolu_${id}`, name: call.tool, input: {} },
          { type: 'input_json_delta', partial_json: JSON.stringify(call.input) },
          'tool_use'
        ]

  const message = { id: `msg_${id}`, type: 'message', role: 'assistant', model: 'fake-model', content: [] }
  const usage = usageOf(id)

  return [
    {
      type: 'message_start',
      message: { ...message, stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 } }
    },
    { type: 'content_block_start', index: 0, content_block: block },
    { type: 'content_block_delta', index: 0, delta },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason, stop_sequence: null },
      usage: { output_tokens: usage.output_tokens }
    },
    { type: 'message_stop' }
  ]
    .map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join('')
}

/**
 * A server on this machine that speaks Anthropic's Messages API and has Claude Code make `calls`, one a turn, and then
 * end its turn. `before` runs before the call of its number is given. `outputs` has what each call so far came to,
 * `reported` the tokens of every message it gave an agent, and `offered` the names of all tools it was offered.
 */
export const fakeClaudeModel = Effect.fnUntraced(function* (
  calls: readonly ClaudeCall[],
  {
    before = () => Effect.void,
    address: hostname = '127.0.0.1',
    since,
    helpers = {},
    key,
    account,
    tls
  }: {
    readonly before?: (call: number) => Effect.Effect<void>
    /** The address of this machine it listens on. */
    readonly address?: string
    /** What a conversation that is carried on may be told, from where on `calls` are made. */
    readonly since?: readonly string[]
    /** The calls of each helper agent, by the prompt it is started with. */
    readonly helpers?: Readonly<Record<string, readonly ClaudeCall[]>>
    /** The API key it asks for, as its maker does; it takes any request when left out. */
    readonly key?: string
    /** The subscription it serves instead, which answers what Claude Code asks beside messages. */
    readonly account?: Pick<FakeClaudeAccount, 'accepts' | 'answer'>
    /** The certificate it serves HTTPS with. */
    readonly tls?: { readonly cert: string; readonly key: string }
  } = {}
) {
  let outputs: readonly string[] = []
  let answered = 0
  const reported = { input: 0, output: 0, cached: 0 }
  const offered = new Set<string>()

  const answer = Effect.gen(function* () {
    const { url, headers } = yield* HttpServerRequest.HttpServerRequest

    if (!/^\/v1\/messages(?:\?|$)/u.test(url))
      return yield* account?.answer ?? Effect.succeed(HttpServerResponse.empty({ status: 404 }))

    if (account?.accepts(headers.authorization) === false)
      return HttpServerResponse.jsonUnsafe(
        { type: 'error', error: { type: 'authentication_error', message: 'OAuth token revoked' } },
        { status: 401 }
      )

    if (key !== undefined && headers['x-api-key'] !== key)
      return HttpServerResponse.jsonUnsafe(
        { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } },
        { status: 401 }
      )

    const { messages, tools = [] } = yield* HttpServerRequest.schemaBodyJson(MessagesRequest)
    for (const { name } of tools) if (name !== undefined) offered.add(name)

    const start =
      since === undefined
        ? 0
        : Math.max(
            0,
            messages.findIndex(message => since.some(text => says(message, text)))
          )

    const results = messages
      .slice(start)
      .flatMap(blocksOf)
      .filter(({ type }) => type === 'tool_result')
      .map(({ content }) => JSON.stringify(content ?? null))

    const helper = Object.keys(helpers).find(prompt => says(messages[0], prompt))
    const at = results.length
    const call = (helper === undefined ? calls : (helpers[helper] ?? []))[at]

    // Claude Code also asks for small things of its own, and offers no tools then.
    const isAgent = call !== undefined && tools.some(({ name }) => name === call.tool)

    if (helper === undefined && results.length > outputs.length) outputs = results

    if (isAgent && helper === undefined) yield* before(at)

    answered += 1
    const id = answered

    if (tools.length > 0) {
      const usage = usageOf(id)
      reported.input += usage.input_tokens + usage.cache_creation_input_tokens
      reported.output += usage.output_tokens
      reported.cached += usage.cache_read_input_tokens
    }

    return HttpServerResponse.text(eventsOf(id, isAgent ? call : undefined), {
      contentType: 'text/event-stream'
    })
  }).pipe(Effect.catch(error => Effect.succeed(HttpServerResponse.text(String(error), { status: 400 }))))

  const services = yield* Layer.build(
    BunHttpServer.layer({ port: 0, hostname, ...(tls === undefined ? undefined : { tls }) })
  )

  const { address, serve } = Context.get(services, HttpServer.HttpServer)
  yield* serve(answer).pipe(Effect.provide(services))

  if (!('port' in address)) return yield* Effect.die('The model server has no port')

  return { port: address.port, outputs: () => outputs, reported: () => ({ ...reported }), offered: () => [...offered] }
})
