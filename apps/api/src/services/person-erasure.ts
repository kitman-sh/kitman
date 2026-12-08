import { TranscriptStore } from '@kitman/application'
import { MissionCommands } from '@kitman/tasks/application'
import { UserId } from '@kitman/tasks/domain'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { PersonErasureSlot } from '../auth/auth'

/** Erases what a person's Transcripts hold, and readdresses the drafts waiting for them, before their account is deleted. */
export const PersonErasureLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const slot = yield* PersonErasureSlot
    const run = Effect.runPromiseWith(yield* Effect.context<never>())
    const transcripts = yield* TranscriptStore
    const missions = yield* MissionCommands

    slot.current = userId =>
      run(Effect.andThen(missions.releaseAddressee({ userId: UserId.make(userId) }), transcripts.erasePerson(userId)))
  })
)
