import type { JsonValue } from '@kitman/core/runtime-type'
import { runConversations } from '@kitman/db'
import * as Effect from 'effect/Effect'
import { type ProgramLease, type StoreContext, requireGranted } from './shared'

export interface ConversationsStore {
  /** Opens a `converse` Step's conversation for the Run's starter to claim; no Runner is offered it. */
  readonly openConversation: (
    lease: ProgramLease,
    conversation: {
      readonly step: string
      readonly deferredName: string
      readonly role: string
      readonly agent: string
      readonly prompt: string
      readonly output: JsonValue
      readonly grants?: readonly string[]
    }
  ) => Effect.Effect<Record<string, never>, Error>
}

export const conversationsStore = ({ db }: StoreContext): ConversationsStore => ({
  openConversation: (lease, conversation) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const run = yield* requireGranted(tx, lease, 'agent_work')

        yield* tx
          .insert(runConversations)
          .values({
            runId: run.id,
            deferredName: conversation.deferredName,
            step: conversation.step,
            role: conversation.role,
            agentId: conversation.agent,
            prompt: conversation.prompt,
            outputSchemaJson: conversation.output,
            grants: conversation.grants === undefined ? null : [...conversation.grants]
          })
          .onConflictDoNothing()

        return {}
      })
    )
})
