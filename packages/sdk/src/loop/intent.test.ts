import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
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

describe("A Loop manifest's reviewsScope", () => {
  const scoped = defineLoop({
    ...reviewLoop,
    intent: 'task',
    output: Schema.Struct({ scope: Schema.optional(Schema.Struct({ met: Schema.Boolean })), revision: Schema.String }),
    run: () => Effect.succeed({ revision: 'abc' })
  })

  it.effect('is carried beside a Task intent and an Output with a scope and a revision', () =>
    Effect.gen(function* () {
      expect((yield* loopManifest(defineLoop({ ...scoped, reviewsScope: true }))).reviewsScope).toBe(true)
      expect((yield* loopManifest(scoped)).reviewsScope).toBeUndefined()
    })
  )

  it.effect('reads the scope and revision of an Output schema exported by reference', () =>
    Effect.gen(function* () {
      const output = Schema.Struct({ scope: Schema.Struct({ met: Schema.Boolean }), revision: Schema.String }).annotate(
        {
          identifier: 'ScopedOutput'
        }
      )

      const manifest = yield* loopManifest(defineLoop({ ...scoped, output, reviewsScope: true }))

      expect(manifest.output).toHaveProperty('$ref')
      expect(manifest.reviewsScope).toBe(true)

      const nothingToDo = Schema.Struct({ outcome: Schema.Literal('nothing_to_do') }).annotate({ identifier: 'Idle' })

      const either = yield* loopManifest(
        defineLoop({
          ...scoped,
          output: Schema.Union([output, nothingToDo]),
          run: () => Effect.succeed({ outcome: 'nothing_to_do' as const }),
          reviewsScope: true
        })
      )

      expect(either.reviewsScope).toBe(true)
    })
  )

  it.effect('reads an Output schema whose identifier is escaped in its reference', () =>
    Effect.gen(function* () {
      for (const identifier of ['build/output', 'Build Output', 'build~output']) {
        const output = Schema.Struct({
          scope: Schema.Struct({ met: Schema.Boolean }),
          revision: Schema.String
        }).annotate({ identifier })

        expect((yield* loopManifest(defineLoop({ ...scoped, output, reviewsScope: true }))).reviewsScope).toBe(true)
      }
    })
  )

  it.effect("refuses it without intent: 'task', or without a scope or a revision property", () =>
    Effect.gen(function* () {
      for (const loop of [
        { ...scoped, intent: undefined },
        { ...scoped, intent: { goal: 'Review it' } },
        { ...scoped, output: Schema.Struct({ revision: Schema.String }) },
        { ...scoped, output: Schema.Struct({ scope: Schema.Struct({ met: Schema.Boolean }) }) },
        {
          ...scoped,
          output: Schema.Union([
            Schema.Struct({ scope: Schema.Struct({ met: Schema.Boolean }) }).annotate({ identifier: 'ScopeOnly' }),
            Schema.Struct({ revision: Schema.String }).annotate({ identifier: 'RevisionOnly' })
          ])
        }
      ]) {
        // SAFETY: a Kit bundles without a typecheck, so its declaration can be any value.
        const refused = yield* Effect.flip(loopManifest(defineLoop({ ...loop, reviewsScope: true } as never)))

        expect(refused).toBeInstanceOf(ManifestInvalid)
        expect(refused.message).toContain(`Loop "${reviewLoop.id}": reviewsScope`)
      }
    })
  )
})
