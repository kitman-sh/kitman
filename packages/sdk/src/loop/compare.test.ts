import { describe, expect, it } from '@effect/vitest'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import { Comparison, compare, isLevel } from './compare'
import { defineLoop } from './define'
import { scriptedFailure, testLoop } from './test-loop'

const tag = 'a'.repeat(40)

const main = 'b'.repeat(40)

const change = (number: string) => ({
  id: `cr-${number}`,
  number,
  title: `Change ${number}`,
  url: `https://forge.example/mr/${number}`,
  mergedAt: '2026-11-23T00:00:00.000Z',
  tasks: [{ id: `task-${number}`, key: `KIT-${number}`, title: `Task ${number}` }]
})

const nothing = { commits: 0, changeRequests: [], unlinked: 0 }

/** What the release holds since `v1.2.0`, and whether deploying it keeps what `running` runs. */
const releasing = defineLoop({
  id: 'releasing',
  title: 'Releasing',
  input: Schema.Struct({}),
  output: Schema.Struct({ contents: Schema.Array(Schema.String), keepsLiveWork: Schema.Boolean }),
  agents: {},
  checkout: 'read',
  capabilities: ['verify'],
  run: () =>
    Effect.gen(function* () {
      const contents = yield* compare('contents', { base: 'v1.2.0', head: 'origin/main' })
      const live = yield* compare('live', { base: 'running', head: 'origin/main' })

      return { contents: contents.ahead.changeRequests.map(found => found.number), keepsLiveWork: isLevel(live) }
    })
})

/** What one compare found, as it is. */
const comparing = defineLoop({
  id: 'comparing',
  title: 'Comparing',
  input: Schema.Struct({}),
  output: Comparison,
  agents: {},
  checkout: 'read',
  capabilities: ['verify'],
  run: () => compare('contents', { base: 'v1.2.0', head: 'origin/main' })
})

describe('compare', () => {
  it('gives each Step what its script says it found, by Step name', () =>
    Effect.gen(function* () {
      const contents: Comparison = {
        base: tag,
        head: main,
        mergeBase: tag,
        ahead: { commits: 3, changeRequests: [change('2'), change('1')], unlinked: 1 },
        behind: nothing
      }

      const live: Comparison = {
        base: tag,
        head: main,
        mergeBase: tag,
        ahead: nothing,
        behind: { commits: 1, changeRequests: [change('3')], unlinked: 0 }
      }

      const ran = yield* testLoop(releasing, { input: {}, comparisons: { contents, live } })

      expect(ran.result).toEqual(Exit.succeed({ contents: ['2', '1'], keepsLiveWork: false }))
      expect(ran.compareLaunches).toEqual([
        { step: 'contents', base: 'v1.2.0', head: 'origin/main' },
        { step: 'live', base: 'running', head: 'origin/main' }
      ])
    }).pipe(Effect.runPromise))

  it('finds nothing either way when unscripted, with base and head as commits resolves them', () =>
    Effect.gen(function* () {
      const ran = yield* testLoop(comparing, { input: {}, commits: { 'v1.2.0': tag, 'origin/main': main } })

      expect(ran.result).toEqual(
        Exit.succeed({ base: tag, head: main, mergeBase: tag, ahead: nothing, behind: nothing })
      )
      expect((yield* testLoop(releasing, { input: {} })).result).toEqual(
        Exit.succeed({ contents: [], keepsLiveWork: true })
      )
    }).pipe(Effect.runPromise))

  it('fails the Step naming a revision that names no commit, or with the scripted failure', () =>
    Effect.gen(function* () {
      const unnamed = yield* testLoop(releasing, { input: {}, commits: { running: null } })

      expect(Exit.isFailure(unnamed.result) && Cause.squash(unnamed.result.cause)).toMatchObject({
        step: 'live',
        reason: 'No commit named running'
      })

      const failed = yield* testLoop(releasing, { input: {}, comparisons: { contents: scriptedFailure('No clone') } })

      expect(Exit.isFailure(failed.result) && Cause.squash(failed.result.cause)).toMatchObject({
        step: 'contents',
        reason: 'No clone'
      })
    }).pipe(Effect.runPromise))

  it('is level when nothing is behind, however much is ahead', () => {
    expect(isLevel({ behind: nothing })).toBe(true)
    expect(isLevel({ behind: { ...nothing, commits: 1 } })).toBe(false)
  })
})
