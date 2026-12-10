import { type ConversationGrant, encodeConversationGrant } from '@kitman/core/conversation'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { DurableDeferred } from 'effect/workflow'
import { jsonSchemaOf, type LoopSchema } from './define'
import { defineStep } from './host-step'
import { decodeOutput, launch, LoopRun, StepFailed, takeStep } from './steps'

/** How a conversation settled: the Output its session submitted, or ended without one. */
export const ConversationSettled = Schema.Union([
  Schema.Struct({ output: Schema.Json }),
  Schema.Struct({ ended: Schema.Literal(true) })
])

export type ConversationSettled = typeof ConversationSettled.Type

export const conversationDeferred = (step: string) =>
  DurableDeferred.make(`converse/${step}`, { success: ConversationSettled, error: StepFailed })

export const OpenConversationRequest = Schema.Struct({
  role: Schema.String,
  agent: Schema.String,
  prompt: Schema.String,
  output: Schema.Json,
  grants: Schema.optionalKey(Schema.Array(Schema.String))
})

/** Opens a `converse` Step's conversation on Kitman; only `converse` takes it. */
export const OpenConversationStep = defineStep({
  id: 'openConversation',
  kind: 'open_conversation',
  capability: undefined,
  request: OpenConversationRequest,
  result: Schema.Struct({}),
  double: () => Effect.succeed({})
})

/** The Output a conversation's session submitted, decoded against the Step's `output`. */
export type Submitted<A> = { readonly output: A }

/** The conversation ended without an Output: its starter ended it, or its session ended without submitting. */
export type Ended = { readonly ended: true }

export type Conversation<Out> = {
  /** The Loop's own name for the Agent the session runs as: a key of its `agents`. */
  readonly agent: string
  readonly prompt: string
  readonly output: LoopSchema<Out>
  /**
   * The writes the session may make besides its Output, each an operation about one Vision, Mission or Run; any other
   * write is refused with NotGranted.
   */
  readonly grants?: readonly ConversationGrant[]
}

/**
 * An attended Step: the person who started the Run attaches a session to it, which submits an Output decoded against
 * `output`, or ends it. No Runner takes it, and it waits, with no time limit, until one of them settles it.
 */
export const converse = <Out>(name: string, conversation: Conversation<Out>) =>
  takeStep(name, 'converse', 'agent_work', step =>
    Effect.gen(function* () {
      const run = yield* LoopRun
      const agentId = Object.hasOwn(run.agents, conversation.agent) ? run.agents[conversation.agent] : undefined

      if (agentId === undefined)
        return yield* new StepFailed({
          step,
          reason: `The Loop declares no agent "${conversation.agent}" in its agents`
        })

      const output = yield* jsonSchemaOf(run.loop, conversation.output).pipe(
        Effect.mapError(error => new StepFailed({ step, reason: error.message }))
      )

      const deferred = conversationDeferred(step)

      yield* launch(
        deferred,
        (host, token) =>
          host.openConversation({
            step,
            deferredName: deferred.name,
            role: conversation.agent,
            agent: agentId,
            prompt: conversation.prompt,
            output,
            ...(conversation.grants === undefined
              ? undefined
              : { grants: conversation.grants.map(encodeConversationGrant) }),
            token
          }),
        step
      )

      const settled = yield* DurableDeferred.await(deferred)

      const ended: Ended = { ended: true }

      if ('ended' in settled) return ended

      const submitted: Submitted<Out> = { output: yield* decodeOutput(step, conversation.output, settled.output) }

      return submitted
    })
  )
