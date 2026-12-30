import { describe, expect, it } from '@effect/vitest'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import { defineLoop } from './define'
import { releaseBuild, ReleaseBuild } from './release-build'
import { scriptedFailure, testLoop } from './test-loop'

const commit = 'a'.repeat(40)

const reading = defineLoop({
  id: 'reading',
  title: 'Reading',
  input: Schema.Struct({}),
  output: ReleaseBuild,
  agents: {},
  checkout: 'read',
  capabilities: ['verify'],
  run: () => releaseBuild('built', { tag: 'v1.4.0' })
})

describe('releaseBuild', () => {
  it.effect('gives what its script says the tag builds and Kitman keeps of it', () =>
    Effect.gen(function* () {
      const built: ReleaseBuild = {
        platforms: ['linux/amd64', 'linux/arm64'],
        tagCommit: commit,
        release: { commit },
        digests: { 'linux/arm64': { api: `sha256:${'b'.repeat(64)}` } }
      }

      const run = yield* testLoop(reading, { input: {}, releaseBuilds: { built } })

      expect(run.result).toEqual(Exit.succeed(built))
      expect(run.releaseBuildLaunches).toEqual([{ step: 'built', tag: 'v1.4.0' }])
    })
  )

  it.effect('answers no platforms when unscripted, and the commit the script gives the tag', () =>
    Effect.gen(function* () {
      const run = yield* testLoop(reading, { input: {}, commits: { 'v1.4.0': commit } })

      expect(run.result).toEqual(Exit.succeed({ platforms: [], tagCommit: commit, digests: {} }))
    })
  )

  it.effect('fails the Step for a tag that names no commit, and with the scripted failure', () =>
    Effect.gen(function* () {
      const reasonOf = (run: { readonly result: Exit.Exit<unknown, unknown> }) =>
        Exit.isFailure(run.result) ? Cause.squash(run.result.cause) : undefined

      expect(reasonOf(yield* testLoop(reading, { input: {}, commits: { 'v1.4.0': null } }))).toMatchObject({
        step: 'built',
        reason: 'No tag named v1.4.0'
      })
      expect(
        reasonOf(yield* testLoop(reading, { input: {}, releaseBuilds: { built: scriptedFailure('No clone') } }))
      ).toMatchObject({ step: 'built', reason: 'No clone' })
    })
  )
})
