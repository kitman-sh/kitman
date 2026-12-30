import { describe, expect, it } from '@effect/vitest'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import { defineLoop } from './define'
import { ProfileChange, profileChange } from './profile-change'
import { scriptedFailure, testLoop } from './test-loop'

const base = 'a'.repeat(40)

const head = 'b'.repeat(40)

const reading = defineLoop({
  id: 'reading',
  title: 'Reading',
  input: Schema.Struct({}),
  output: ProfileChange,
  agents: {},
  checkout: 'read',
  capabilities: ['verify'],
  run: () => profileChange('checked', { base: 'origin/main', head: 'origin/feature' })
})

describe('profileChange', () => {
  it('gives the Step what its script says the change does', () =>
    Effect.gen(function* () {
      const checked: ProfileChange = {
        base,
        head,
        changed: [{ path: 'checks.test', change: 'changed' }],
        files: ['kitman.config.ts']
      }

      const ran = yield* testLoop(reading, { input: {}, profileChanges: { checked } })

      expect(ran.result).toEqual(Exit.succeed(checked))
      expect(ran.profileChangeLaunches).toEqual([{ step: 'checked', base: 'origin/main', head: 'origin/feature' }])
    }).pipe(Effect.runPromise))

  it('finds no change when unscripted, with base and head as commits resolves them', () =>
    Effect.gen(function* () {
      const ran = yield* testLoop(reading, { input: {}, commits: { 'origin/main': base, 'origin/feature': head } })

      expect(ran.result).toEqual(Exit.succeed({ base, head, changed: [], files: [] }))
    }).pipe(Effect.runPromise))

  it('fails the Step with the scripted reason', () =>
    Effect.gen(function* () {
      const ran = yield* testLoop(reading, {
        input: {},
        profileChanges: { checked: scriptedFailure('kitman.config.ts does not evaluate') }
      })

      expect(Exit.isFailure(ran.result) && Cause.squash(ran.result.cause)).toMatchObject({
        step: 'checked',
        reason: 'kitman.config.ts does not evaluate'
      })
    }).pipe(Effect.runPromise))
})
