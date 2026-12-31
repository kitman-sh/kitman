import { describe, expect, it } from '@effect/vitest'
import type { EngineValue, Environment } from '@kitman/agent-runtime/environment/engine'
import { engineFilesIn } from '@kitman/agent-runtime/environment/engine-files'
import { stepCheckout } from '@kitman/agent-runtime/environment/step-checkout'
import { KitmanClientError } from '@kitman-sh/sdk/effect'
import * as Effect from 'effect/Effect'
import { OpenRunnerEngine } from './runner-engine'
import {
  environmentHerdrVia,
  environmentShellCommand,
  findRunEnvironment,
  openRunTerminalCommand,
  RunTerminalLauncher,
  withResumedEnvironment,
  type TerminalLaunchSpec
} from './run-terminal'
import { cliTest } from './test-support'

const env = (overrides: Partial<Environment>): Environment => ({
  id: 'env-1',
  runnerId: 'runner-1',
  work: { kind: 'agent', runId: 'run-1', workUnitId: 'attempt-1', repoBindingId: 'repo-1' },
  state: 'running',
  ...overrides
})

const fakeEngine = (listed: readonly Environment[], events: string[] = []): EngineValue => {
  const partial: Pick<EngineValue, 'list' | 'resume' | 'pause'> = {
    list: () => Effect.succeed(listed),
    resume: id => Effect.sync(() => void events.push(`resume:${id}`)),
    pause: id => Effect.sync(() => void events.push(`pause:${id}`))
  }

  // SAFETY: test double providing only the Engine methods exercised by run-terminal helpers.
  return partial as EngineValue
}

describe('run-terminal', () => {
  it.effect('prefers active running over active paused over idle running over idle paused', () =>
    Effect.gen(function* () {
      const idlePaused = env({
        id: 'idle-paused',
        state: 'paused',
        work: { kind: 'agent', runId: 'run-1', workUnitId: 'a1', repoBindingId: 'repo-1', idle: true }
      })

      const idleRunning = env({
        id: 'idle-running',
        state: 'running',
        work: { kind: 'agent', runId: 'run-1', workUnitId: 'a2', repoBindingId: 'repo-1', idle: true }
      })

      const activePaused = env({ id: 'active-paused', state: 'paused' })
      const activeRunning = env({ id: 'active-running', state: 'running' })
      const stopped = env({ id: 'stopped', state: 'stopped' })

      expect(
        (yield* findRunEnvironment(fakeEngine([stopped, idlePaused, idleRunning, activePaused]), 'runner-1', 'run-1'))
          ?.id
      ).toBe('active-paused')

      expect(
        (yield* findRunEnvironment(
          fakeEngine([stopped, idlePaused, idleRunning, activePaused, activeRunning]),
          'runner-1',
          'run-1'
        ))?.id
      ).toBe('active-running')

      expect(yield* findRunEnvironment(fakeEngine([stopped]), 'runner-1', 'run-1')).toBeUndefined()
    })
  )

  it.effect('resumes a paused Environment and pauses it again even if the shell fails', () =>
    Effect.gen(function* () {
      const events: string[] = []
      const engine = fakeEngine([], events)

      const exit = yield* withResumedEnvironment(engine, env({ id: 'env-p', state: 'paused' }), active =>
        Effect.sync(() => events.push(`use:${active.id}:${active.state}`)).pipe(Effect.andThen(Effect.fail('boom')))
      ).pipe(Effect.flip)

      expect(exit).toBe('boom')
      expect(events).toEqual(['resume:env-p', 'use:env-p:running', 'pause:env-p'])
    })
  )

  it.effect('leaves a running Environment running', () =>
    Effect.gen(function* () {
      const events: string[] = []
      const engine = fakeEngine([], events)

      yield* withResumedEnvironment(engine, env({ id: 'env-r', state: 'running' }), active =>
        Effect.sync(() => void events.push(`use:${active.id}:${active.state}`))
      )

      expect(events).toEqual(['use:env-r:running'])
    })
  )

  it.effect('builds shell command targeting stepCheckout and safely quotes herdr via command', () =>
    cliTest(() =>
      Effect.sync(() => {
        const files = engineFilesIn("/tmp/kitman's dir/engine")
        const spec = environmentShellCommand(files, 'env-1', { tty: true })

        expect(spec.args).toContain('-t')
        expect(spec.args).toContain(stepCheckout)

        const via = environmentHerdrVia(files, 'env-1')
        expect(via).toContain("'\\''")
        expect(via).toContain('PATH=/var/tmp/kitman-checks/bin:')
      })
    )
  )

  it.effect('refuses to touch the Engine when the API refuses the caller', () =>
    cliTest(() =>
      Effect.gen(function* () {
        let engineTouched = false

        const failure = yield* openRunTerminalCommand({
          // SAFETY: test double providing only `openRunTerminal` for this unit test.
          client: {
            openRunTerminal: () =>
              Effect.fail(
                new KitmanClientError({
                  operation: 'openRunTerminal',
                  status: 403,
                  code: 'forbidden',
                  message: "Only runner-1's owner may open a terminal on it."
                })
              )
          } as never,
          runId: 'run-1',
          mode: 'shell'
        }).pipe(
          Effect.provideService(OpenRunnerEngine, () =>
            Effect.sync(() => {
              engineTouched = true

              return fakeEngine([env({ id: 'env-1' })])
            })
          ),
          Effect.flip
        )

        expect(failure).toMatchObject({ status: 403 })
        expect(engineTouched).toBe(false)
      })
    )
  )

  it.effect('resumes, launches shell, and re-pauses when authorized', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const events: string[] = []
        const launched: TerminalLaunchSpec[] = []

        const result = yield* openRunTerminalCommand({
          // SAFETY: test double providing only `openRunTerminal` for this unit test.
          client: {
            openRunTerminal: () =>
              Effect.succeed({
                runId: 'run-1',
                runnerId: 'runner-1',
                stepAttemptId: 'attempt-1',
                mode: 'shell' as const
              })
          } as never,
          runId: 'run-1',
          mode: 'shell'
        }).pipe(
          Effect.provideService(OpenRunnerEngine, () =>
            Effect.succeed(fakeEngine([env({ id: 'env-paused', state: 'paused' })], events))
          ),
          Effect.provideService(RunTerminalLauncher, spec =>
            Effect.sync(() => {
              launched.push(spec)
              events.push('shell')

              return 0
            })
          )
        )

        expect(result).toMatchObject({
          runId: 'run-1',
          runnerId: 'runner-1',
          stepAttemptId: 'attempt-1',
          environmentId: 'env-paused',
          exitCode: 0
        })
        expect(launched).toHaveLength(1)
        expect(events).toEqual(['resume:env-paused', 'shell', 'pause:env-paused'])
      })
    )
  )
})
