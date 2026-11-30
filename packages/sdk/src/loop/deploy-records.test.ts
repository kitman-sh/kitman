import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import { defineLoop, deployTarget, recordDeploy, testLoop, type LoopCapability } from './index'

const promote = (capabilities: readonly LoopCapability[] = ['publish_release']) =>
  defineLoop({
    id: 'promote',
    title: 'Promote',
    input: Schema.Struct({}),
    output: Schema.Json,
    agents: {},
    checkout: 'none',
    capabilities,
    run: () =>
      Effect.gen(function* () {
        const before = yield* deployTarget('before', { target: 'production' })

        yield* recordDeploy('deployed', { target: 'production', tag: 'v1.2.0', revision: 'abc', status: 'deployed' })
        const deployed = yield* deployTarget('after-deploy', { target: 'production' })

        yield* recordDeploy('failed', { target: 'production', tag: 'v1.3.0', status: 'failed', detail: 'smoke failed' })
        const failed = yield* deployTarget('after-failure', { target: 'production' })

        yield* recordDeploy('rollback', { target: 'production', tag: 'v1.1.0', revision: 'old', status: 'rolled_back' })
        const rolledBack = yield* deployTarget('after-rollback', { target: 'production' })
        const staging = yield* deployTarget('staging', { target: 'staging' })

        return { before, deployed, failed, rolledBack, staging }
      }).pipe(Effect.catchTag('CapabilityDenied', error => Effect.succeed(`${error._tag} ${error.capability}`)))
  })

describe('recordDeploy and deployTarget', () => {
  it.effect('read what a target runs: the latest deploy or rollback, never a failed deploy', () =>
    Effect.gen(function* () {
      const run = yield* testLoop(promote(), { input: {} })

      expect(run.result).toEqual(
        Exit.succeed({
          before: { target: 'production' },
          deployed: {
            target: 'production',
            running: { tag: 'v1.2.0', revision: 'abc', since: '2026-01-01T00:01:00.000Z' }
          },
          failed: {
            target: 'production',
            running: { tag: 'v1.2.0', revision: 'abc', since: '2026-01-01T00:01:00.000Z' }
          },
          rolledBack: {
            target: 'production',
            running: { tag: 'v1.1.0', revision: 'old', since: '2026-01-01T00:03:00.000Z' }
          },
          staging: { target: 'staging' }
        })
      )
      expect(run.steps.map(step => `${step.kind} ${step.name}`)).toEqual([
        'deploy_target before',
        'record_deploy deployed',
        'deploy_target after-deploy',
        'record_deploy failed',
        'deploy_target after-failure',
        'record_deploy rollback',
        'deploy_target after-rollback',
        'deploy_target staging'
      ])
    })
  )

  it.effect("reads the repository's ordered Deploy Targets a test Run lists", () =>
    Effect.gen(function* () {
      const run = yield* testLoop(promote(), { input: {}, deployTargets: ['staging', 'production'] })

      expect(run.result).toMatchObject(
        Exit.succeed({
          before: { target: 'production', order: ['staging', 'production'] },
          staging: { target: 'staging', order: ['staging', 'production'] }
        })
      )
    })
  )

  it.effect('records a deploy only with publish_release', () =>
    Effect.gen(function* () {
      const run = yield* testLoop(promote([]), { input: {} })

      expect(run.result).toEqual(Exit.succeed('CapabilityDenied publish_release'))
    })
  )
})
