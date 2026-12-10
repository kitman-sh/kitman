import type { KitmanFetch } from '@kitman-sh/sdk/effect'
import { ConverseCredentialHeader } from '@kitman/core/converse-credential'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonObject } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { CallToolResult } from '@modelcontextprotocol/server'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import type { CodeModeToolRegistrar } from './code-mode'
import { runMcpEffect } from './platform'

/** A converse session: the credential its claim minted, bound to the conversation's live lease. */
export type ConverseToolsInput = {
  readonly apiUrl: string
  readonly converseCredential: string
  /** The Run's Workspace, which Code Mode fills into operations that take one. */
  readonly workspaceId?: string
  readonly fetch?: typeof fetch
}

class ConverseRequestError extends Data.TaggedError('ConverseRequestError')<{ readonly message: string }> {}

/** Sends every request with the converse credential, so Kitman acts as the starter with only the Step's grants. */
export function converseFetch(input: ConverseToolsInput): KitmanFetch {
  const apiOrigin = new URL(input.apiUrl).origin

  return (requestInput, init) =>
    runMcpEffect(
      Effect.gen(function* () {
        const request = new Request(requestInput, init)

        // The credential goes to Kitman alone.
        if (new URL(request.url).origin !== apiOrigin)
          return yield* new ConverseRequestError({
            message: 'A converse session may only call the configured Kitman API origin.'
          })

        const headers = new Headers(request.headers)
        headers.set(ConverseCredentialHeader, input.converseCredential)

        return yield* Effect.promise(() => (input.fetch ?? fetch)(new Request(request, { headers })))
      })
    )
}

const SubmitOutputArguments: JsonObject = {
  type: 'object',
  properties: { output: { description: "Your Output; it must match the Step's Output schema." } },
  required: ['output'],
  additionalProperties: false
}

const failure = (text: string): CallToolResult => ({ content: [{ type: 'text', text }], isError: true })

/** `submit_output`: completes the converse Step with the session's Output under its live lease. */
export function registerConverseTools(
  server: CodeModeToolRegistrar,
  adapt: (schema: JsonObject) => object,
  input: ConverseToolsInput
) {
  const submit = (output: JsonObject) =>
    Effect.gen(function* () {
      const response = yield* Effect.tryPromise({
        try: () =>
          (input.fetch ?? fetch)(new URL('/v1/runs/conversation/output', input.apiUrl), {
            method: 'POST',
            headers: { [ConverseCredentialHeader]: input.converseCredential, 'content-type': 'application/json' },
            body: encodeJsonStringSync({ output })
          }),
        catch: () => new ConverseRequestError({ message: 'Kitman could not be reached.' })
      })

      const detail = yield* Effect.promise(() => response.text().catch(() => ''))

      if (!response.ok) return failure(`Kitman refused the Output (${response.status}): ${detail}`.slice(0, 1_000))

      const accepted: CallToolResult = {
        content: [{ type: 'text', text: 'Output accepted. The conversation is done.' }]
      }

      return accepted
    }).pipe(Effect.catch(error => Effect.succeed(failure(error.message))))

  server.registerTool(
    'submit_output',
    {
      description:
        "Submit the conversation's Output once the person agrees it is done; it completes the Step. A refused Output can be corrected and submitted again while your session holds the conversation.",
      inputSchema: adapt(SubmitOutputArguments),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false }
    },
    args =>
      RuntimeType.isJsonObject(args.output)
        ? runMcpEffect(submit(args.output))
        : Promise.resolve(failure('The Output must be an object.'))
  )
}
