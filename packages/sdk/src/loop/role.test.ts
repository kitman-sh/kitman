import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import {
  defineLoop,
  loopManifest,
  ManifestInvalid,
  MergedFinding,
  ReleaseRoleInput,
  ReleaseRoleOutput,
  ReleaseRoleStatus,
  ReviewRoleInput,
  ReviewRoleOutput
} from './index'
import { declaredVariants, roleMisfit } from './role'
import { reviewLoop } from './sample-loop.fixture'

const reviewing = defineLoop({
  ...reviewLoop,
  id: 'second-opinion',
  role: 'review',
  input: Schema.Struct({ ...ReviewRoleInput.fields, words: Schema.optional(Schema.String) }),
  output: Schema.Struct({ ...ReviewRoleOutput.fields, summary: Schema.String }),
  run: () => Effect.succeed({ summary: 'Fine', findings: [], blocking: false })
})

const unrun = () => Effect.die('run is not called')

const shipping = defineLoop({
  ...reviewLoop,
  id: 'ship',
  role: 'release',
  input: Schema.Struct({ ...ReleaseRoleInput.fields, branch: Schema.optional(Schema.String) }),
  output: Schema.Struct({ ...ReleaseRoleOutput.fields, status: Schema.Literals(['deployed', 'gate_failed']) }),
  run: unrun
})

describe('Loop roles', () => {
  it.effect('puts the role of a Loop that carries its fields in the manifest', () =>
    Effect.gen(function* () {
      expect(yield* loopManifest(reviewing)).toMatchObject({ id: 'second-opinion', role: 'review' })
      expect('role' in (yield* loopManifest(reviewLoop))).toBe(false)
    })
  )

  it.effect('takes richer findings and scopes than the role reads', () =>
    Effect.gen(function* () {
      const richer = defineLoop({
        ...reviewing,
        input: Schema.Struct({ ...ReviewRoleInput.fields, earlier: Schema.optional(Schema.Array(MergedFinding)) }),
        output: Schema.Struct({
          ...ReviewRoleOutput.fields,
          findings: Schema.Array(MergedFinding),
          scope: Schema.optional(
            Schema.Struct({
              met: Schema.Boolean,
              unmet: Schema.Array(Schema.String),
              reported: Schema.Array(Schema.String)
            })
          )
        }),
        run: () => Effect.succeed({ findings: [], blocking: false })
      })

      expect(yield* loopManifest(richer)).toMatchObject({ role: 'review' })
    })
  )

  it.effect('refuses a review role whose Output lacks blocking', () =>
    Effect.gen(function* () {
      const { blocking: _, ...rest } = ReviewRoleOutput.fields

      const refused = yield* Effect.flip(
        loopManifest(defineLoop({ ...reviewing, output: Schema.Struct(rest), run: unrun }))
      )

      expect(refused).toBeInstanceOf(ManifestInvalid)
      expect(refused.loop).toBe('second-opinion')
      expect(refused.message).toContain('Output')
      expect(refused.message).toContain('blocking')
    })
  )

  it.effect('refuses a role field of another type', () =>
    Effect.gen(function* () {
      const refused = yield* Effect.flip(
        loopManifest(
          defineLoop({
            ...reviewing,
            input: Schema.Struct({ ...ReviewRoleInput.fields, files: Schema.optional(Schema.String) }),
            run: unrun
          })
        )
      )

      expect(refused.message).toContain('Input')
      expect(refused.message).toContain('files')
    })
  )

  it.effect('refuses an optional field the role needs always', () =>
    Effect.gen(function* () {
      const refused = yield* Effect.flip(
        loopManifest(
          defineLoop({
            ...reviewing,
            output: Schema.Struct({ ...ReviewRoleOutput.fields, blocking: Schema.optional(Schema.Boolean) })
          })
        )
      )

      expect(refused.message).toContain('blocking')
    })
  )

  it.effect('refuses findings whose severity takes values the role does not read', () =>
    Effect.gen(function* () {
      const refused = yield* Effect.flip(
        loopManifest(
          defineLoop({
            ...reviewing,
            output: Schema.Struct({
              ...ReviewRoleOutput.fields,
              findings: Schema.Array(
                Schema.Struct({ id: Schema.String, severity: Schema.Literals(['blocker', 'nit']) })
              )
            }),
            run: unrun
          })
        )
      )

      expect(refused.message).toContain('findings')
    })
  )

  it.effect(
    'puts the release role of a Loop of another id that carries its fields, with fewer statuses, in the manifest',
    () =>
      Effect.gen(function* () {
        expect(yield* loopManifest(shipping)).toMatchObject({ id: 'ship', role: 'release' })
      })
  )

  it.effect('refuses a release role whose Input lacks releaseScope', () =>
    Effect.gen(function* () {
      const { releaseScope: _, ...rest } = ReleaseRoleInput.fields

      const refused = yield* Effect.flip(loopManifest(defineLoop({ ...shipping, input: Schema.Struct(rest) })))

      expect(refused.message).toContain('Input')
      expect(refused.message).toContain('releaseScope')
    })
  )

  it.effect('refuses a release status the role does not read', () =>
    Effect.gen(function* () {
      const refused = yield* Effect.flip(
        loopManifest(
          defineLoop({
            ...shipping,
            output: Schema.Struct({ status: Schema.Literals([...ReleaseRoleStatus.literals, 'shipped']) })
          })
        )
      )

      expect(refused.message).toContain('status')
    })
  )
})

describe('A schema reference', () => {
  const defs = {
    Wrapper: {
      type: 'object',
      properties: { value: { type: 'object', properties: { note: { type: 'string' } }, required: ['note'] } },
      required: ['value']
    },
    'Wrapper/properties/value': {
      type: 'object',
      properties: { scope: { type: 'object' }, revision: { type: 'string' } },
      required: ['scope', 'revision']
    }
  }

  it('follows a percent-encoded slash as a pointer separator and ~1 as a slash in a key', () => {
    expect(declaredVariants({ $ref: '#/$defs/Wrapper%2Fproperties%2Fvalue', $defs: defs })).toEqual([['note']])
    expect(declaredVariants({ $ref: '#/$defs/Wrapper~1properties~1value', $defs: defs })).toEqual([
      ['scope', 'revision']
    ])
  })

  it('checks the node a pointer names against a role', () => {
    const role = {
      type: 'object',
      properties: { status: { type: 'string', enum: ['released'] } },
      required: ['status']
    }

    const nested = {
      Wrapper: { type: 'object', properties: { value: { type: 'object', properties: {} } } },
      'Wrapper/properties/value': role
    }

    expect(roleMisfit({ $ref: '#/$defs/Wrapper%2Fproperties%2Fvalue', $defs: nested }, role)).toBeDefined()
    expect(roleMisfit({ $ref: '#/$defs/Wrapper~1properties~1value', $defs: nested }, role)).toBeUndefined()
  })
})
