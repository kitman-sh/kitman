import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { defineLoop, loopManifest, ManifestInvalid } from './index'
import { reviewLoop } from './sample-loop.fixture'

describe("A Loop manifest's intent", () => {
  it.effect('defaults to running the Loop, with an empty done-when list', () =>
    Effect.gen(function* () {
      expect((yield* loopManifest(reviewLoop)).intent).toEqual({ goal: `Run the ${reviewLoop.id} Loop`, doneWhen: [] })
    })
  )

  it.effect('carries task, or a declared goal and done-when list', () =>
    Effect.gen(function* () {
      expect((yield* loopManifest(defineLoop({ ...reviewLoop, intent: 'task' }))).intent).toBe('task')
      expect(
        (yield* loopManifest(defineLoop({ ...reviewLoop, intent: { goal: 'Review it', doneWhen: ['Reviewed'] } })))
          .intent
      ).toEqual({ goal: 'Review it', doneWhen: ['Reviewed'] })
      expect((yield* loopManifest(defineLoop({ ...reviewLoop, intent: { goal: 'Review it' } }))).intent).toEqual({
        goal: 'Review it',
        doneWhen: []
      })
    })
  )

  it.effect('refuses a blank goal, naming the Loop', () =>
    Effect.gen(function* () {
      const refused = yield* Effect.flip(loopManifest(defineLoop({ ...reviewLoop, intent: { goal: '  ' } })))

      expect(refused).toBeInstanceOf(ManifestInvalid)
      expect(refused.loop).toBe(reviewLoop.id)
      expect(refused.message).toBe(`Loop "${reviewLoop.id}": intent goal must not be blank`)
    })
  )

  it.effect('refuses a declaration that is not task or a goal with a list of strings', () =>
    Effect.gen(function* () {
      for (const intent of [
        { goal: 'Review it', doneWhen: 'Reviewed' },
        { goal: 'Review it', doneWhen: null },
        { goal: 7 },
        'words'
      ]) {
        // SAFETY: a Kit bundles without a typecheck, so its declaration can be any value.
        const refused = yield* Effect.flip(loopManifest(defineLoop({ ...reviewLoop, intent: intent as never })))

        expect(refused).toBeInstanceOf(ManifestInvalid)
        expect(refused.message).toContain(`Loop "${reviewLoop.id}": intent must be`)
      }
    })
  )
})
