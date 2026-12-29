import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { branchFailureRead, failureRead } from './failed-pipeline'
import type { PipelineJob } from './host-effect'
import { TestFailure } from '@kitman/core/test-failure'

const job = (name: string, status: PipelineJob['status']): PipelineJob => ({ name, status })

const unread = Effect.fail(new TestFailure({ message: 'GitHub did not answer' }))

const read = (
  jobs: readonly PipelineJob[],
  forge: {
    readonly required?: readonly string[] | 'unread'
    readonly unsigned?: readonly string[] | 'unread' | 'partly read'
  } = {}
) =>
  failureRead(
    {
      requiredChecks: () => (forge.required === 'unread' ? unread : Effect.succeed(forge.required)),
      unsignedCommits: () =>
        forge.unsigned === 'unread'
          ? unread
          : Effect.succeed(forge.unsigned === 'partly read' ? undefined : (forge.unsigned ?? []))
    },
    { branch: 'main', head: 'abc', jobs }
  )

describe("what a forge's failing pipeline says before anything is fixed", () => {
  it.effect('names the failing checks the target does not require, with the status the rest give', () =>
    Effect.gen(function* () {
      const optional = job('e2e', 'failed')

      expect(yield* read([job('platform', 'success'), optional], { required: ['platform'] })).toEqual({
        unrequired: { checks: ['e2e'], status: 'success' }
      })
      expect(yield* read([job('platform', 'failed'), optional], { required: ['platform'] })).toEqual({
        unrequired: { checks: ['e2e'], status: 'failed' }
      })
      expect(yield* read([job('platform', 'running'), optional], { required: ['platform'] })).toEqual({
        unrequired: { checks: ['e2e'], status: 'running' }
      })
    })
  )

  it.effect('keeps it running while a required check has not reported', () =>
    Effect.gen(function* () {
      expect(yield* read([job('e2e', 'failed')], { required: ['platform'] })).toEqual({
        unrequired: { checks: ['e2e'], status: 'running' }
      })
    })
  )

  it.effect('says nothing of required failures, or where the forge names no required checks or does not answer', () =>
    Effect.gen(function* () {
      const jobs = [job('platform', 'failed')]

      expect(yield* read(jobs, { required: ['platform'] })).toEqual({})
      expect(yield* read(jobs)).toEqual({})
      expect(yield* read(jobs, { required: 'unread' })).toEqual({})
    })
  )

  it.effect('takes a branch that a required check never reports on by the checks that did', () =>
    Effect.gen(function* () {
      const judged = (jobs: readonly PipelineJob[], required: Effect.Effect<readonly string[] | undefined, Error>) =>
        branchFailureRead({ requiredChecks: () => required }, { requiredBy: 'main', jobs })

      const jobs = [job('platform', 'success'), job('e2e', 'failed')]

      expect(yield* judged(jobs, Effect.succeed(['platform', 'desktop']))).toEqual({
        unrequired: { checks: ['e2e'], status: 'success' }
      })
      expect(yield* judged(jobs, Effect.succeed(['e2e']))).toEqual({})
      expect(yield* judged(jobs, Effect.undefined)).toEqual({})
      expect(yield* judged(jobs, unread)).toEqual({})
    })
  )

  it.effect.each(['design sign-off', 'sign-off', 'design-office'])('takes a failing %s check for one to fix', name =>
    Effect.gen(function* () {
      expect(yield* read([job(name, 'failed')], { unsigned: ['c0c0f63d5'] })).toEqual({})
    })
  )

  it.effect.each(['DCO', 'dco-check', 'dco_check', 'Signed-off-by', 'commit sign-off'])(
    'names the commits a failing %s check finds without a sign-off',
    name =>
      Effect.gen(function* () {
        expect(yield* read([job(name, 'failed'), job('test', 'failed')], { unsigned: ['c0c0f63d5'] })).toEqual({
          missingSignOff: { checks: [name], commits: ['c0c0f63d5'] }
        })
      })
  )

  it.effect('leaves the commits out when they cannot be read, and the sign-off when none misses it', () =>
    Effect.gen(function* () {
      const jobs = [job('DCO', 'failed')]

      expect(yield* read(jobs, { unsigned: 'unread' })).toEqual({ missingSignOff: { checks: ['DCO'] } })
      expect(yield* read(jobs, { unsigned: 'partly read' })).toEqual({ missingSignOff: { checks: ['DCO'] } })
      expect(yield* read(jobs, { unsigned: [] })).toEqual({})
      expect(yield* read([job('DCO', 'success'), job('test', 'failed')], { unsigned: ['a'] })).toEqual({})
    })
  )
})
