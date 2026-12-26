import * as BunHttpServer from '@effect/platform-bun/BunHttpServer'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import type { fakeSignIn } from './fake-sign-in.test-support'

type ToolOutputs = readonly (Schema.Json | undefined)[]

/** What a Harness asked the model. */
export type ModelRequest = {
  readonly authorization: string | undefined
  /** The output of each tool call so far, oldest first. */
  readonly toolOutputs: ToolOutputs
}

/** The shell tool a Harness offers the model, and the argument that takes the command. */
export type ShellTool = { readonly name: string; readonly argument: string }

type Turn = { readonly call: string; readonly tool: string; readonly input: string } | { readonly text: string }

/** What an API's request says: the tools it offers by name, and the output of each tool call it holds. */
type Conversation = { readonly tools: readonly (string | undefined)[]; readonly toolOutputs: ToolOutputs }

const ResponsesRequest = Schema.Struct({
  tools: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.optionalKey(Schema.String) }))),
  input: Schema.Array(
    Schema.Struct({ type: Schema.optionalKey(Schema.String), output: Schema.optionalKey(Schema.Json) })
  )
})

const responses = {
  read: HttpServerRequest.schemaBodyJson(ResponsesRequest).pipe(
    Effect.map(({ input, tools = [] }): Conversation => ({
      tools: tools.map(({ name }) => name),
      toolOutputs: input.filter(({ type }) => type === 'function_call_output').map(({ output }) => output)
    }))
  ),
  /** The server-sent events that make up `turn`. */
  events: (turn: Turn) => {
    const item =
      'text' in turn
        ? {
            type: 'message',
            id: 'msg_1',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: turn.text, annotations: [] }]
          }
        : { type: 'function_call', id: `fc_${turn.call}`, call_id: turn.call, name: turn.tool, arguments: turn.input }

    const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 }

    return [
      { type: 'response.created', response: { id: 'resp_1' } },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [item], usage } }
    ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  }
}

const ChatRequest = Schema.Struct({
  tools: Schema.optionalKey(Schema.Array(Schema.Struct({ function: Schema.Struct({ name: Schema.String }) }))),
  messages: Schema.Array(Schema.Struct({ role: Schema.String, content: Schema.optionalKey(Schema.Json) }))
})

const chatCompletions = {
  read: HttpServerRequest.schemaBodyJson(ChatRequest).pipe(
    Effect.map(({ messages, tools = [] }): Conversation => ({
      tools: tools.map(tool => tool.function.name),
      toolOutputs: messages.filter(({ role }) => role === 'tool').map(({ content }) => content)
    }))
  ),
  /** The server-sent events that make up `turn`. */
  events: (turn: Turn) => {
    const chunk = (delta: Schema.Json, finish_reason: string | null) => ({
      id: 'chatcmpl-1',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'fake-model',
      choices: [{ index: 0, delta, finish_reason }]
    })

    const delta =
      'text' in turn
        ? { role: 'assistant', content: turn.text }
        : {
            role: 'assistant',
            tool_calls: [
              { index: 0, id: turn.call, type: 'function', function: { name: turn.tool, arguments: turn.input } }
            ]
          }

    const end = {
      ...chunk({}, 'text' in turn ? 'stop' : 'tool_calls'),
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
    }

    return [...[chunk(delta, null), end].map(event => `data: ${JSON.stringify(event)}\n\n`), 'data: [DONE]\n\n']
  }
}

const encodeInput = Schema.encodeEffect(Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)))

const apiAt = (path: string) => {
  if (path === '/v1/responses') return responses

  return path === '/v1/chat/completions' ? chatCompletions : undefined
}

/**
 * A model server on this machine that has a Harness run `commands` with `shell`, one a turn, and then ends its work.
 * It speaks OpenAI's Responses and Chat Completions APIs. With `signIn`, it takes only the access tokens `signIn`
 * accepts, and has `signIn` answer every other path.
 */
export const fakeModelServer = Effect.fnUntraced(function* ({
  shell,
  commands,
  signIn
}: {
  readonly shell: ShellTool
  readonly commands: readonly string[]
  readonly signIn?: Pick<ReturnType<typeof fakeSignIn>, 'accepts' | 'answer'>
}) {
  const requests: ModelRequest[] = []

  const answer = Effect.gen(function* () {
    const { headers, url } = yield* HttpServerRequest.HttpServerRequest

    const api = apiAt(url)

    if (api === undefined) return yield* signIn?.answer ?? Effect.succeed(HttpServerResponse.empty({ status: 404 }))

    if (signIn?.accepts(headers.authorization) === false) return HttpServerResponse.empty({ status: 401 })
    const { tools, toolOutputs } = yield* api.read
    const command = commands[toolOutputs.length]
    requests.push({ authorization: headers.authorization, toolOutputs })

    // A Harness may also ask for a title, and offers no tools then.
    const turn: Turn =
      command !== undefined && tools.includes(shell.name)
        ? {
            call: `call_${toolOutputs.length + 1}`,
            tool: shell.name,
            input: yield* encodeInput({ [shell.argument]: command })
          }
        : { text: 'done' }

    return HttpServerResponse.text(api.events(turn).join(''), { contentType: 'text/event-stream' })
  }).pipe(Effect.catch(error => Effect.succeed(HttpServerResponse.text(String(error), { status: 400 }))))

  const services = yield* Layer.build(BunHttpServer.layer({ port: 0, hostname: '127.0.0.1' }))
  const { address, serve } = Context.get(services, HttpServer.HttpServer)
  yield* serve(answer).pipe(Effect.provide(services))

  if (!('port' in address)) return yield* Effect.die('The model server has no port')

  return { port: address.port, requests }
})
