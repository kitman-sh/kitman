import { TranscriptStore } from '@kitman/application'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { PersonErasureSlot } from '../auth/auth'

/** Erases what a person's Transcripts hold before their account is deleted. */
export const PersonErasureLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const slot = yield* PersonErasureSlot
    const run = Effect.runPromiseWith(yield* Effect.context<never>())
    const transcripts = yield* TranscriptStore

    slot.current = userId => run(transcripts.erasePerson(userId))
  })
)
