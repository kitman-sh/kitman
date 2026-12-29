import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { AgentStepFailure, type AgentStepLaunch } from '../agent-step-attempt'
import { kitmanTestImage } from '../check-engine.test-support'
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- each test's own, as its Runner's would be
import { makeCheckEnvironments } from '../check-environments'
import { CheckEnvironmentLost } from '../environment-shell'
import { Engine } from './engine'
import { engineFiles } from './engine-files'
import { HarnessUnavailable } from './harnesses'
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- a test double, built once for each test
import { makeInMemoryEngine } from './in-memory-engine.test-support'
import { environmentLostIn, environmentLostOutcome, openStepEnvironment, stepEnvironmentSize } from './step-environment'

const gibibyte = 1024 ** 3

describe('the size of an Environment for a Step', () => {
  it.each([
    { nanoCpus: 2e9, memoryBytes: 4 * gibibyte, size: { cpus: 2, memory: 4 } },
    { nanoCpus: 1.5e9, memoryBytes: 5.2 * gibibyte, size: { cpus: 2, memory: 6 } },
    { nanoCpus: 0.5e9, memoryBytes: 0.5 * gibibyte, size: { cpus: 1, memory: 2 } }
  ])('is $size for $nanoCpus and $memoryBytes', ({ size, ...budget }) => {
    expect(stepEnvironmentSize(budget)).toEqual(size)
  })
})

describe('the loss of an Environment', () => {
  it('is read back from the outcome that reports it, and from no other', () => {
    const lost = new CheckEnvironmentLost({ reason: 'its VM ended: crashed' })

    expect(environmentLostIn(environmentLostOutcome(lost))?.reason).toBe('its VM ended: crashed')
    expect(environmentLostIn({ status: 'unreported', reason: 'herdr_unavailable' })).toBeUndefined()
    expect(environmentLostIn({ status: 'failed', reason: 'environment_lost: x' })).toBeUndefined()
  })
})

describe('an Environment for a Step', () => {
  /** Why a Step with `launch` gets none, and the Environments that were made for it. */
  const refused = (launch: Partial<AgentStepLaunch>, unavailable: Error) =>
    Effect.gen(function* () {
      const engine = Context.get(yield* Layer.build(makeInMemoryEngine().layer), Engine)

      const error = yield* openStepEnvironment(
        {
          engine,
          files: engineFiles('/nowhere', 'runner-1'),
          environments: makeCheckEnvironments({ engine, runnerId: 'runner-1', noteKey: 'note-key' }),
          certificate: Effect.succeed('certificate of runner-1'),
          harnesses: () => Effect.fail(unavailable),
          budget: Effect.succeed({ nanoCpus: 2e9, memoryBytes: 2 * gibibyte }),
          image: kitmanTestImage
        },
        {
          runnerId: 'runner-1',
          attemptId: 'attempt-1',
          runId: 'run-1',
          repoBindingId: undefined,
          worktree: '/nowhere/worktree',
          configDir: '/nowhere/config',
          network: { hosts: [] },
          blockedHosts: [],
          sharedPaths: [],
          launch: {
            brief: { stepAttemptId: 'attempt-1', harness: 'claude', prompt: 'Do the Task.', outputSchema: {} },
            stepCredential: 'ksa1.credential',
            apiUrl: 'https://kitman.test',
            kitmanMcp: { command: 'kitman', args: ['mcp', 'run'] },
            preflight: () => Effect.void,
            ...launch
          }
        }
      ).pipe(Effect.flip)

      expect(yield* engine.list({ runnerId: 'runner-1' })).toEqual([])

      return error
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))

  const notReached = new Error('nothing asks for a Harness')

  it.effect.each([
    {
      name: 'another Harness',
      launch: { brief: { stepAttemptId: 'attempt-1', harness: 'codex', prompt: 'Do the Task.', outputSchema: {} } },
      reason: 'harness_unsupported_in_sandbox',
      says: 'codex cannot run in vm yet'
    },
    {
      name: 'a Secret',
      launch: { secrets: { GRAFANA_TOKEN: 'planted' } },
      reason: 'secrets_unsupported_in_sandbox',
      says: 'A Step with Secrets cannot run in vm yet'
    },
    {
      name: 'a Kitman without HTTPS, where its credential would not be swapped',
      launch: { apiUrl: 'http://kitman.test' },
      reason: 'sandbox_unavailable',
      says: 'not served over HTTPS'
    }
  ])('is refused by name to a Step with $name', ({ launch, reason, says }) =>
    Effect.gen(function* () {
      const error = yield* refused(launch, notReached)

      expect(error).toBeInstanceOf(AgentStepFailure)
      expect(error).toMatchObject({ reason, summary: expect.stringContaining(says) })
    })
  )

  it.effect('holds the Harness when its archive cannot be had, and loses the Environment for any other cause', () =>
    Effect.gen(function* () {
      const missing = new HarnessUnavailable({ harness: 'Claude Code', version: '2.0.0', reason: 'its maker is away' })

      const held = yield* refused({}, missing)
      const lost = yield* refused({}, new Error('no space left'))

      expect(held).toBeInstanceOf(AgentStepFailure)
      expect(held).toMatchObject({ reason: 'harness_launch_failed', summary: missing.message })
      expect(lost).toBeInstanceOf(CheckEnvironmentLost)
      expect(lost.message).toContain('no space left')
    })
  )
})
