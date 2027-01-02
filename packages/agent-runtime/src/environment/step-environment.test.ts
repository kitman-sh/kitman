import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as Context from 'effect/Context'
import * as Config from 'effect/Config'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as SubscriptionRef from 'effect/SubscriptionRef'
import { TestClock } from 'effect/testing'
import { AgentStepFailure, type AgentStepLaunch } from '../agent-step-attempt'
import { kitmanTestImage } from '../check-engine.test-support'
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- each test's own, as its Runner's would be
import { makeCheckEnvironments } from '../check-environments'
import { CheckEnvironmentLost } from '../environment-shell'
import { gitAt, settleCheckout } from '../checkout-git'
import { runCommand } from '../command'
import { EgressUnavailable } from '../egress/control'
import type { EnvironmentSecrets } from '../egress/policy'
import { Engine, EngineRefused, type EngineValue, GiB } from './engine'
import { engineFiles } from './engine-files'
import { HarnessUnavailable } from './harnesses'
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- a test double, built once for each test
import { makeInMemoryEngine } from './in-memory-engine.test-support'
import { type ParkedStep, parkedStep } from './parked-step'
import { type RunningPostgres, type Snapshot, type SnapshotOwner } from '../environment-snapshots'
import {
  environmentLostIn,
  environmentLostOutcome,
  openStepEnvironment,
  type StepEnvironments,
  stepEnvironmentSize,
  stepOfferedSnapshots
} from './step-environment'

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
    const lost = new CheckEnvironmentLost({ reason: 'its VM ended: crashed', opened: true })
    const unopened = new CheckEnvironmentLost({ reason: 'the Engine is away' })
    const ranOut = new CheckEnvironmentLost({ reason: 'its VM ended', opened: true, outOfMemoryMib: 2048 })
    expect(environmentLostIn(environmentLostOutcome(ranOut))).toEqual(ranOut)

    expect(environmentLostIn(environmentLostOutcome(lost))).toEqual(lost)
    expect(environmentLostIn(environmentLostOutcome(unopened))).toEqual(unopened)
    expect(environmentLostIn({ status: 'unreported', reason: 'herdr_unavailable' })).toBeUndefined()
    expect(environmentLostIn({ status: 'failed', reason: 'environment_lost: x' })).toBeUndefined()
  })
})

describe('an Environment for a Step', () => {
  const opening = (
    engine: EngineValue,
    {
      launch = {},
      secrets,
      harnesses,
      worktree = '/nowhere/worktree',
      configDir = '/nowhere/config',
      login,
      codexLogin,
      onCodexLoginWait,
      snapshots,
      workspaceId,
      repoBindingId,
      expectsPostgres,
      environments = makeCheckEnvironments({ engine, runnerId: 'runner-1', noteKey: 'note-key' })
    }: {
      readonly launch?: Partial<AgentStepLaunch>
      readonly secrets?: SubscriptionRef.SubscriptionRef<EnvironmentSecrets>
      readonly harnesses: StepEnvironments['harnesses']
      readonly worktree?: string
      readonly configDir?: string
      readonly environments?: StepEnvironments['environments']
      readonly login?: StepEnvironments['login']
      readonly codexLogin?: StepEnvironments['codexLogin']
      readonly onCodexLoginWait?: StepEnvironments['onCodexLoginWait']
      readonly snapshots?: StepEnvironments['snapshots']
      readonly workspaceId?: string
      readonly repoBindingId?: string
      readonly expectsPostgres?: boolean
    }
  ) =>
    Effect.flatMap(
      secrets === undefined ? SubscriptionRef.make<EnvironmentSecrets>({}) : Effect.succeed(secrets),
      held =>
        openStepEnvironment(
          {
            engine,
            files: engineFiles('/nowhere', 'runner-1'),
            environments,
            certificate: Effect.succeed('certificate of runner-1'),
            harnesses,
            budget: () => Effect.succeed({ nanoCpus: 2e9, memoryBytes: 2 * gibibyte }),
            image: kitmanTestImage,
            ...(login === undefined ? undefined : { login }),
            ...(codexLogin === undefined ? undefined : { codexLogin }),
            ...(onCodexLoginWait === undefined ? undefined : { onCodexLoginWait }),
            ...(snapshots === undefined ? undefined : { snapshots })
          },
          {
            runnerId: 'runner-1',
            attemptId: 'attempt-1',
            runId: 'run-1',
            ...(workspaceId === undefined ? undefined : { workspaceId }),
            repoBindingId,
            ...(expectsPostgres === undefined ? undefined : { expectsPostgres }),
            worktree,
            configDir,
            policy: { network: { hosts: [] }, privateHosts: ['db.internal'], blockedHosts: [], writablePaths: [] },
            secrets: held,
            launch: {
              brief: { stepAttemptId: 'attempt-1', harness: 'claude', prompt: 'Do the Task.', outputSchema: {} },
              stepCredential: 'ksa1.credential',
              apiUrl: 'https://kitman.test',
              kitmanMcp: { command: 'kitman', args: ['mcp', 'run'] },
              preflight: () => Effect.void,
              ...launch
            }
          }
        )
    )

  /** Why a Step with `launch` gets none, and the Environments that were made for it. */
  const refused = (launch: Partial<AgentStepLaunch>, unavailable: Error) =>
    Effect.gen(function* () {
      const engine = Context.get(yield* Layer.build(makeInMemoryEngine().layer), Engine)
      const error = yield* opening(engine, { launch, harnesses: () => Effect.fail(unavailable) }).pipe(Effect.flip)

      expect(yield* engine.list({ runnerId: 'runner-1' })).toEqual([])

      return error
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))

  const notReached = new Error('nothing asks for a Harness')

  it.effect.each([
    {
      name: 'another Harness',
      launch: {
        brief: { stepAttemptId: 'attempt-1', harness: 'antigravity', prompt: 'Do the Task.', outputSchema: {} }
      },
      reason: 'harness_unsupported_in_sandbox',
      says: 'antigravity cannot run in vm yet'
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
      expect(lost).not.toHaveProperty('opened')
      expect(lost.message).toContain('no space left')
    })
  )

  const mountedHarnesses: StepEnvironments['harnesses'] = () =>
    Effect.succeed({
      mounts: [{ source: '/nowhere/harnesses', target: '/opt/kitman' }],
      env: {},
      harnesses: { claude: { version: '2.0.0', program: '/opt/kitman/claude' } },
      kitman: '/opt/kitman/kitman'
    })

  const temporaryDirectory = Effect.flatMap(FileSystem.FileSystem, fs => fs.makeTempDirectoryScoped())

  it.effect("that this machine cannot make ready is the attempt's failure, which giving it back would repeat", () =>
    Effect.gen(function* () {
      const engine = Context.get(yield* Layer.build(makeInMemoryEngine().layer), Engine)
      const worktree = yield* temporaryDirectory
      yield* runCommand('git', ['init', '--quiet', worktree])
      yield* settleCheckout(worktree)
      yield* runCommand('rm', ['-r', `${worktree}/.git`])

      const error = yield* opening(engine, { harnesses: mountedHarnesses, worktree }).pipe(Effect.flip)

      expect(error).toBeInstanceOf(AgentStepFailure)
      expect(error).toMatchObject({ reason: 'sandbox_unavailable', summary: expect.stringContaining('git') })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('is kept with its work as the Step is parked, and until the agent of its next attempt started', () =>
    Effect.gen(function* () {
      const engine = Context.get(yield* Layer.build(makeInMemoryEngine().layer), Engine)
      const environments = makeCheckEnvironments({ engine, runnerId: 'runner-1', noteKey: 'note-key' })
      const fs = yield* FileSystem.FileSystem
      const programs = yield* temporaryDirectory
      yield* fs.writeFileString(`${programs}/herdr-core`, '\u007FELF', { mode: 0o755 })
      const worktree = yield* temporaryDirectory
      const states = Effect.map(engine.list({}), found => found.map(({ state }) => state))

      const attempt = ({ parks, starts }: { readonly parks: boolean; readonly starts: boolean }) =>
        Effect.gen(function* () {
          const parkedIn = yield* parkedStep(
            { engine, environments, files: engineFiles('/nowhere', 'runner-1') },
            'attempt-1'
          )

          const { started } = yield* opening(engine, {
            harnesses: mountedHarnesses,
            worktree,
            environments,
            launch: {
              session: {
                id: 'session-1',
                workspaceRestored: false,
                parks: Effect.succeed(parks),
                ...(parkedIn === undefined ? undefined : { parkedIn })
              }
            }
          })

          if (starts) yield* started

          return parkedIn?.sessionId
        }).pipe(
          Effect.scoped,
          Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { PATH: programs } }))
        )

      expect(yield* attempt({ parks: true, starts: true })).toBeUndefined()
      expect(yield* states).toEqual(['paused'])

      expect(yield* attempt({ parks: false, starts: false })).toBe('session-1')
      expect(yield* states).toEqual(['paused'])

      expect(yield* attempt({ parks: false, starts: true })).toBe('session-1')
      expect(yield* states).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect(
    'mounts a setup token read-only, starts from no snapshot, which can have no mount, and says where the login is',
    () =>
      Effect.gen(function* () {
        const engine = Context.get(yield* Layer.build(makeInMemoryEngine().layer), Engine)
        const fs = yield* FileSystem.FileSystem
        const programs = yield* temporaryDirectory
        const loginDir = yield* temporaryDirectory
        yield* fs.writeFileString(`${programs}/herdr-core`, '\u007FELF', { mode: 0o755 })
        yield* fs.writeFileString(
          `${loginDir}/claude.json`,
          encodeJsonStringSync({ kind: 'setup_token', token: 'sk-ant-oat01-planted-token' })
        )

        const { launch, workspace, subscription } = yield* opening(engine, {
          harnesses: mountedHarnesses,
          worktree: yield* temporaryDirectory,
          login: { directory: loginDir, file: 'claude.json' },
          launch: { wayIn: 'subscription' },
          workspaceId: 'workspace-1',
          repoBindingId: 'repo-1',
          snapshots: () => {
            throw new Error('a snapshot was looked for')
          }
        }).pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { PATH: programs } }))
        )

        const [environment] = yield* engine.list({})
        const mounted = environment?.mounts?.find(({ source }) => source === loginDir)

        expect(mounted?.writable).toBeUndefined()
        expect(subscription).toEqual({ kind: 'setup_token', file: `${mounted?.target}/claude.json` })
        expect(launch.loginFile).toBe(`${mounted?.target}/claude.json`)
        expect(launch.loginFile?.startsWith(workspace)).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('mounts a normal login writable and links ~/.claude/.credentials.json to it', () =>
    Effect.gen(function* () {
      const memory = makeInMemoryEngine()
      const engine = Context.get(yield* Layer.build(memory.layer), Engine)
      const fs = yield* FileSystem.FileSystem
      const programs = yield* temporaryDirectory
      const loginDir = yield* temporaryDirectory
      const configDir = yield* temporaryDirectory
      yield* fs.writeFileString(`${programs}/herdr-core`, '\u007FELF', { mode: 0o755 })
      yield* fs.writeFileString(
        `${loginDir}/claude.json`,
        encodeJsonStringSync({
          kind: 'normal',
          claudeAiOauth: { accessToken: 'sk-ant-oat01-access', refreshToken: 'sk-ant-ort01-refresh' }
        })
      )

      const { bringConfig, subscription, launch } = yield* opening(engine, {
        harnesses: mountedHarnesses,
        worktree: configDir,
        configDir,
        login: { directory: loginDir, file: 'claude.json' },
        launch: { wayIn: 'subscription' }
      }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { PATH: programs } })))

      const [environment] = yield* engine.list({})
      const mounted = environment?.mounts?.find(({ source }) => source === loginDir)

      expect(mounted?.writable).toBe(true)
      expect(subscription).toEqual({ kind: 'normal', file: `${mounted?.target}/claude.json` })
      expect(launch.loginFile).toBe(`${mounted?.target}/claude.json`)

      yield* bringConfig.pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { PATH: programs } }))
      )

      expect(memory.ran.some(({ command }) => command.join(' ').includes('.claude/.credentials.json'))).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('mounts a Codex login directory writable, symlinks ~/.codex/auth.json, and serializes turns', () =>
    Effect.gen(function* () {
      const memory = makeInMemoryEngine()
      const engine = Context.get(yield* Layer.build(memory.layer), Engine)
      const fs = yield* FileSystem.FileSystem
      const programs = yield* temporaryDirectory
      const loginDir = yield* temporaryDirectory
      const configDir = yield* temporaryDirectory
      yield* fs.writeFileString(`${programs}/herdr-core`, '\u007FELF', { mode: 0o755 })
      yield* fs.writeFileString(
        `${loginDir}/auth.json`,
        encodeJsonStringSync({
          auth_mode: 'chatgpt',
          tokens: { access_token: 'fake-access-token', refresh_token: 'fake-refresh-token' }
        })
      )

      const codexHarnesses: StepEnvironments['harnesses'] = () =>
        Effect.succeed({
          mounts: [{ source: '/harnesses', target: '/opt/kitman' }],
          env: {},
          harnesses: { codex: { version: '0.180.0', program: '/opt/kitman/codex/codex' } },
          kitman: '/opt/kitman/kitman/kitman'
        })

      const waited: string[] = []
      const order: string[] = []
      const firstEntered = yield* Deferred.make<void>()
      const secondWaited = yield* Deferred.make<void>()
      const releaseFirst = yield* Deferred.make<void>()

      const openOne = (name: string) =>
        Effect.scoped(
          Effect.gen(function* () {
            const opened = yield* opening(engine, {
              harnesses: codexHarnesses,
              worktree: configDir,
              configDir,
              codexLogin: { directory: loginDir, file: 'auth.json' },
              onCodexLoginWait: attemptId =>
                Effect.sync(() => {
                  waited.push(`${name}:${attemptId}`)
                }).pipe(Effect.andThen(Deferred.succeed(secondWaited, undefined))),
              launch: {
                wayIn: 'subscription',
                brief: { stepAttemptId: 'attempt-1', harness: 'codex', prompt: 'Do it.', outputSchema: {} }
              }
            }).pipe(
              Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { PATH: programs } }))
            )

            order.push(`entered:${name}`)
            const [environment] = yield* engine.list({})
            const mounted = environment?.mounts?.find(({ source }) => source === loginDir)
            expect(mounted?.writable).toBe(true)
            expect(opened.subscription).toEqual({ kind: 'normal', file: `${mounted?.target}/auth.json` })
            expect(opened.launch.loginFile).toBe(`${mounted?.target}/auth.json`)

            yield* opened.bringConfig.pipe(
              Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { PATH: programs } }))
            )

            if (name === 'first') {
              yield* Deferred.succeed(firstEntered, undefined)
              yield* Deferred.await(releaseFirst)
            }

            order.push(`leaving:${name}`)
          })
        )

      const first = yield* Effect.forkChild(openOne('first'))
      yield* Deferred.await(firstEntered)
      const second = yield* Effect.forkChild(openOne('second'))
      yield* Deferred.await(secondWaited)

      expect(order).toEqual(['entered:first'])
      expect(waited).toEqual(['second:attempt-1'])

      yield* Deferred.succeed(releaseFirst, undefined)
      yield* Fiber.join(first)
      yield* Fiber.join(second)

      expect(order).toEqual(['entered:first', 'leaving:first', 'entered:second', 'leaving:second'])
      expect(memory.ran.some(({ command }) => command.join(' ').includes('.codex/auth.json'))).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('never parks a Codex subscription Environment even when session.parks is true', () =>
    Effect.gen(function* () {
      const engine = Context.get(yield* Layer.build(makeInMemoryEngine().layer), Engine)
      const environments = makeCheckEnvironments({ engine, runnerId: 'runner-1', noteKey: 'note-key' })
      const fs = yield* FileSystem.FileSystem
      const programs = yield* temporaryDirectory
      const loginDir = yield* temporaryDirectory
      yield* fs.writeFileString(`${programs}/herdr-core`, '\u007FELF', { mode: 0o755 })
      yield* fs.writeFileString(
        `${loginDir}/auth.json`,
        encodeJsonStringSync({
          auth_mode: 'chatgpt',
          tokens: { access_token: 'fake-access-token', refresh_token: 'fake-refresh-token' }
        })
      )

      const codexHarnesses: StepEnvironments['harnesses'] = () =>
        Effect.succeed({
          mounts: [{ source: '/harnesses', target: '/opt/kitman' }],
          env: {},
          harnesses: { codex: { version: '0.180.0', program: '/opt/kitman/codex/codex' } },
          kitman: '/opt/kitman/kitman/kitman'
        })

      yield* Effect.scoped(
        Effect.gen(function* () {
          const { started } = yield* opening(engine, {
            harnesses: codexHarnesses,
            worktree: yield* temporaryDirectory,
            environments,
            codexLogin: { directory: loginDir, file: 'auth.json' },
            launch: {
              wayIn: 'subscription',
              brief: { stepAttemptId: 'attempt-1', harness: 'codex', prompt: 'Do it.', outputSchema: {} },
              session: { id: 'session-1', workspaceRestored: false, parks: Effect.succeed(true) }
            }
          }).pipe(
            Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { PATH: programs } }))
          )

          yield* started
        })
      )

      expect(yield* engine.list({ runnerId: 'runner-1' })).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('waits when another live Environment still mounts the Codex login directory', () =>
    Effect.gen(function* () {
      const memory = makeInMemoryEngine()
      const engine = Context.get(yield* Layer.build(memory.layer), Engine)
      const fs = yield* FileSystem.FileSystem
      const programs = yield* temporaryDirectory
      const loginDir = yield* temporaryDirectory
      const worktree = yield* temporaryDirectory
      yield* fs.writeFileString(`${programs}/herdr-core`, '\u007FELF', { mode: 0o755 })
      yield* fs.writeFileString(
        `${loginDir}/auth.json`,
        encodeJsonStringSync({
          auth_mode: 'chatgpt',
          tokens: { access_token: 'fake-access-token', refresh_token: 'fake-refresh-token' }
        })
      )

      const codexHarnesses: StepEnvironments['harnesses'] = () =>
        Effect.succeed({
          mounts: [{ source: '/harnesses', target: '/opt/kitman' }],
          env: {},
          harnesses: { codex: { version: '0.180.0', program: '/opt/kitman/codex/codex' } },
          kitman: '/opt/kitman/kitman/kitman'
        })

      // Simulates a VM left running after a Runner restart or failed engine.remove.
      const stale = yield* engine.create({
        runnerId: 'runner-1',
        work: { kind: 'agent', runId: 'run-old', workUnitId: 'attempt-old', repoBindingId: undefined },
        image: kitmanTestImage,
        cpus: 1,
        memory: GiB.make(2),
        mounts: [{ source: loginDir, target: '/opt/kitman-login', writable: true }]
      })

      yield* engine.start(stale.id)

      const waited: string[] = []
      const secondWaited = yield* Deferred.make<void>()

      const fiber = yield* Effect.forkChild(
        Effect.scoped(
          opening(engine, {
            harnesses: codexHarnesses,
            worktree,
            codexLogin: { directory: loginDir, file: 'auth.json' },
            onCodexLoginWait: attemptId =>
              Effect.sync(() => {
                waited.push(attemptId)
              }).pipe(Effect.andThen(Deferred.succeed(secondWaited, undefined))),
            launch: {
              wayIn: 'subscription',
              brief: { stepAttemptId: 'attempt-1', harness: 'codex', prompt: 'Do it.', outputSchema: {} }
            }
          }).pipe(
            Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { PATH: programs } }))
          )
        )
      )

      yield* Deferred.await(secondWaited)
      expect(waited).toEqual(['attempt-1'])
      expect((yield* engine.list({ runnerId: 'runner-1' })).map(({ id }) => id)).toEqual([stale.id])

      yield* engine.remove(stale.id)
      yield* TestClock.adjust('1 second')
      yield* Fiber.join(fiber)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('decrements waiting count when onCodexLoginWait defects', () =>
    Effect.gen(function* () {
      const memory = makeInMemoryEngine()
      const engine = Context.get(yield* Layer.build(memory.layer), Engine)
      const fs = yield* FileSystem.FileSystem
      const programs = yield* temporaryDirectory
      const loginDir = yield* temporaryDirectory
      const worktree = yield* temporaryDirectory
      yield* fs.writeFileString(`${programs}/herdr-core`, '\u007FELF', { mode: 0o755 })
      yield* fs.writeFileString(
        `${loginDir}/auth.json`,
        encodeJsonStringSync({
          auth_mode: 'chatgpt',
          tokens: { access_token: 'fake-access-token', refresh_token: 'fake-refresh-token' }
        })
      )

      const codexHarnesses: StepEnvironments['harnesses'] = () =>
        Effect.succeed({
          mounts: [{ source: '/harnesses', target: '/opt/kitman' }],
          env: {},
          harnesses: { codex: { version: '0.180.0', program: '/opt/kitman/codex/codex' } },
          kitman: '/opt/kitman/kitman/kitman'
        })

      const firstEntered = yield* Deferred.make<void>()
      const releaseFirst = yield* Deferred.make<void>()

      const openCodex = (onCodexLoginWait: StepEnvironments['onCodexLoginWait']) =>
        Effect.scoped(
          opening(engine, {
            harnesses: codexHarnesses,
            worktree,
            codexLogin: { directory: loginDir, file: 'auth.json' },
            onCodexLoginWait,
            launch: {
              wayIn: 'subscription',
              brief: { stepAttemptId: 'attempt-1', harness: 'codex', prompt: 'Do it.', outputSchema: {} }
            }
          }).pipe(
            Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { PATH: programs } }))
          )
        )

      const first = yield* Effect.forkChild(
        Effect.scoped(
          Effect.gen(function* () {
            yield* opening(engine, {
              harnesses: codexHarnesses,
              worktree,
              codexLogin: { directory: loginDir, file: 'auth.json' },
              launch: {
                wayIn: 'subscription',
                brief: { stepAttemptId: 'attempt-1', harness: 'codex', prompt: 'Do it.', outputSchema: {} }
              }
            }).pipe(
              Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { PATH: programs } }))
            )
            yield* Deferred.succeed(firstEntered, undefined)
            yield* Deferred.await(releaseFirst)
          })
        )
      )

      yield* Deferred.await(firstEntered)
      const failing = yield* openCodex(() => Effect.die('wait callback boom')).pipe(Effect.exit)
      expect(failing._tag).toBe('Failure')

      yield* Deferred.succeed(releaseFirst, undefined)
      yield* Fiber.join(first)

      // If waiting had leaked at 1, this third Step would invoke onCodexLoginWait even with no active holder.
      const thirdWaited: string[] = []
      yield* openCodex(attemptId => Effect.sync(() => void thirdWaited.push(attemptId)))
      expect(thirdWaited).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect(
    'stops a finished Codex subscription Step instead of idling its Run Environment or reusing an idle one',
    () =>
      Effect.gen(function* () {
        const memory = makeInMemoryEngine()
        const engine = Context.get(yield* Layer.build(memory.layer), Engine)
        const baseEnvironments = makeCheckEnvironments({ engine, runnerId: 'runner-1', noteKey: 'note-key' })
        let idleCalls = 0
        let takeCalls = 0

        const environments: typeof baseEnvironments = {
          ...baseEnvironments,
          idleForRun: (environment, info) => {
            idleCalls += 1

            return baseEnvironments.idleForRun(environment, info)
          },
          takeForRun: spec => {
            takeCalls += 1

            return baseEnvironments.takeForRun(spec)
          }
        }

        const fs = yield* FileSystem.FileSystem
        const programs = yield* temporaryDirectory
        const loginDir = yield* temporaryDirectory
        const worktree = yield* temporaryDirectory
        yield* fs.writeFileString(`${programs}/herdr-core`, '\u007FELF', { mode: 0o755 })
        yield* fs.writeFileString(
          `${loginDir}/auth.json`,
          encodeJsonStringSync({
            auth_mode: 'chatgpt',
            tokens: { access_token: 'fake-access-token', refresh_token: 'fake-refresh-token' }
          })
        )

        const codexHarnesses: StepEnvironments['harnesses'] = () =>
          Effect.succeed({
            mounts: [{ source: '/harnesses', target: '/opt/kitman' }],
            env: {},
            harnesses: { codex: { version: '0.180.0', program: '/opt/kitman/codex/codex' } },
            kitman: '/opt/kitman/kitman/kitman'
          })

        const secrets = yield* SubscriptionRef.make<EnvironmentSecrets>({})
        const envLayer = ConfigProvider.fromEnv({ env: { PATH: programs } })
        const waited: string[] = []

        const runCodex = (attemptId: string, runId: string) =>
          Effect.scoped(
            Effect.gen(function* () {
              const env = yield* openStepEnvironment(
                {
                  engine,
                  files: engineFiles('/nowhere', 'runner-1'),
                  environments,
                  certificate: Effect.succeed('certificate of runner-1'),
                  harnesses: codexHarnesses,
                  budget: () => Effect.succeed({ nanoCpus: 2e9, memoryBytes: 2 * gibibyte }),
                  image: kitmanTestImage,
                  codexLogin: { directory: loginDir, file: 'auth.json' },
                  onCodexLoginWait: id => Effect.sync(() => void waited.push(id))
                },
                {
                  runnerId: 'runner-1',
                  attemptId,
                  runId,
                  repoBindingId: 'repo-1',
                  worktree,
                  configDir: '/nowhere/config',
                  policy: { network: { hosts: [] }, privateHosts: [], blockedHosts: [], writablePaths: [] },
                  secrets,
                  launch: {
                    wayIn: 'subscription',
                    brief: { stepAttemptId: attemptId, harness: 'codex', prompt: 'Do it.', outputSchema: {} },
                    stepCredential: `ksa1.${attemptId}`,
                    apiUrl: 'https://kitman.test',
                    kitmanMcp: { command: 'kitman', args: ['mcp', 'run'] },
                    preflight: () => Effect.void
                  }
                }
              ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, envLayer))

              yield* env.finish
            })
          )

        yield* runCodex('attempt-codex-sub-1', 'run-codex-sub')
        expect(idleCalls).toBe(0)
        expect(takeCalls).toBe(0)
        expect(yield* engine.list({ runnerId: 'runner-1', runId: 'run-codex-sub' })).toEqual([])

        // A second Codex subscription Step on the same Run starts immediately without blocking on an idle VM.
        yield* runCodex('attempt-codex-sub-2', 'run-codex-sub')
        expect(idleCalls).toBe(0)
        expect(takeCalls).toBe(0)
        expect(waited).toEqual([])
        expect(yield* engine.list({ runnerId: 'runner-1', runId: 'run-codex-sub' })).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('binds a normal login once, skips truncation when already mounted, and rejects or replaces symlinks', () =>
    Effect.gen(function* () {
      const memory = makeInMemoryEngine()
      const engine = Context.get(yield* Layer.build(memory.layer), Engine)
      const fs = yield* FileSystem.FileSystem
      const programs = yield* temporaryDirectory
      const loginDir = yield* temporaryDirectory
      const configDir = yield* temporaryDirectory
      const stubs = yield* temporaryDirectory
      const loginFile = `${loginDir}/claude.json`
      const mountLog = `${stubs}/mounts.log`

      yield* fs.writeFileString(`${programs}/herdr-core`, '\u007FELF', { mode: 0o755 })
      yield* fs.writeFileString(
        loginFile,
        encodeJsonStringSync({
          kind: 'normal',
          claudeAiOauth: { accessToken: 'sk-ant-oat01-access', refreshToken: 'sk-ant-ort01-refresh' }
        })
      )
      yield* fs.writeFileString(
        `${stubs}/mountpoint`,
        '#!/bin/sh\n[ "$1" = "-q" ] && [ -n "$MOUNTED_TARGET" ] && [ "$2" = "$MOUNTED_TARGET" ]\n',
        { mode: 0o755 }
      )
      yield* fs.writeFileString(`${stubs}/mount`, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$MOUNT_LOG"\n', { mode: 0o755 })

      const { bringConfig } = yield* opening(engine, {
        harnesses: mountedHarnesses,
        worktree: configDir,
        configDir,
        login: { directory: loginDir, file: 'claude.json' },
        launch: { wayIn: 'subscription' }
      }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { PATH: programs } })))

      yield* bringConfig.pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { PATH: programs } }))
      )

      const script = memory.ran.find(({ command }) => command.join(' ').includes('.claude/.credentials.json'))
        ?.command[2]

      expect(script).toBeDefined()

      const systemPath = yield* Config.String('PATH')

      const runScript = (home: string, mountedTarget = '') =>
        Effect.gen(function* () {
          yield* fs.writeFileString(mountLog, '')

          const error = yield* runCommand('sh', ['-c', script ?? '', 'sh', home, loginFile], {
            env: {
              PATH: `${stubs}:${systemPath}`,
              MOUNTED_TARGET: mountedTarget,
              MOUNT_LOG: mountLog
            }
          }).pipe(Effect.match({ onFailure: failure => failure, onSuccess: () => undefined }))

          const logged = (yield* fs.readFileString(mountLog)).trim()

          return { error, logged }
        })

      // Fresh home: creates regular mountpoint file and bind-mounts login.
      const freshHome = yield* temporaryDirectory
      const fresh = yield* runScript(freshHome)
      expect(fresh.error).toBeUndefined()
      expect(yield* fs.stat(`${freshHome}/.claude/.credentials.json`)).toMatchObject({ type: 'File' })
      expect(fresh.logged).toBe(`--bind ${loginFile} ${freshHome}/.claude/.credentials.json`)

      // Already mounted (parked resume): leaves file contents untouched and does not re-mount.
      const resumedHome = yield* temporaryDirectory
      const resumedTarget = `${resumedHome}/.claude/.credentials.json`
      yield* fs.makeDirectory(`${resumedHome}/.claude`)
      yield* fs.writeFileString(resumedTarget, 'keep-me')
      const resumed = yield* runScript(resumedHome, resumedTarget)
      expect(resumed.error).toBeUndefined()
      expect(yield* fs.readFileString(resumedTarget)).toBe('keep-me')
      expect(resumed.logged).toBe('')

      // Existing unmounted regular file: does not truncate it before mounting.
      const existingHome = yield* temporaryDirectory
      const existingTarget = `${existingHome}/.claude/.credentials.json`
      yield* fs.makeDirectory(`${existingHome}/.claude`)
      yield* fs.writeFileString(existingTarget, 'existing')
      const existing = yield* runScript(existingHome)
      expect(existing.error).toBeUndefined()
      expect(yield* fs.readFileString(existingTarget)).toBe('existing')
      expect(existing.logged).toBe(`--bind ${loginFile} ${existingTarget}`)

      // Symlink at .credentials.json (even when mountpoint would match): removes symlink, preserves target, mounts.
      const symlinkHome = yield* temporaryDirectory
      const outside = yield* temporaryDirectory
      const sentinel = `${outside}/sentinel`
      const symlinkTarget = `${symlinkHome}/.claude/.credentials.json`
      yield* fs.makeDirectory(`${symlinkHome}/.claude`)
      yield* fs.writeFileString(sentinel, 'sentinel')
      yield* fs.symlink(sentinel, symlinkTarget)
      const replaced = yield* runScript(symlinkHome, symlinkTarget)
      expect(replaced.error).toBeUndefined()
      expect(yield* fs.readFileString(sentinel)).toBe('sentinel')
      expect(yield* Effect.flip(fs.readLink(symlinkTarget))).toBeDefined()
      expect(yield* fs.stat(symlinkTarget)).toMatchObject({ type: 'File' })
      expect(replaced.logged).toBe(`--bind ${loginFile} ${symlinkTarget}`)

      // Symlink at .claude: refuses without touching target or mounting.
      const dirSymlinkHome = yield* temporaryDirectory
      const outsideDir = yield* temporaryDirectory
      yield* fs.symlink(outsideDir, `${dirSymlinkHome}/.claude`)
      const refusedDir = yield* runScript(dirSymlinkHome)
      expect(refusedDir.error?.message).toContain('refusing symlink')
      expect(yield* fs.readDirectory(outsideDir)).toEqual([])
      expect(refusedDir.logged).toBe('')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('mounts no login and looks for a snapshot when the Step does not use a subscription', () =>
    Effect.gen(function* () {
      const engine = Context.get(yield* Layer.build(makeInMemoryEngine().layer), Engine)
      const fs = yield* FileSystem.FileSystem
      const programs = yield* temporaryDirectory
      yield* fs.writeFileString(`${programs}/herdr-core`, '\u007FELF', { mode: 0o755 })
      let looked = false

      const { launch, subscription } = yield* opening(engine, {
        harnesses: mountedHarnesses,
        worktree: yield* temporaryDirectory,
        login: { directory: '/nowhere/logins/runner-1', file: 'claude.json' },
        launch: { wayIn: 'api_key' },
        workspaceId: 'workspace-1',
        repoBindingId: 'repo-1',
        snapshots: () => {
          looked = true

          return undefined
        }
      }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { PATH: programs } })))

      const [environment] = yield* engine.list({})

      expect(looked).toBe(true)
      expect(environment?.mounts?.find(({ source }) => source === '/nowhere/logins/runner-1')).toBeUndefined()
      expect(subscription).toBeUndefined()
      expect(launch.loginFile).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('is not lost to a Step that carries on in it while its agent has not started, as it is kept', () =>
    Effect.gen(function* () {
      const memory = makeInMemoryEngine()
      const engine = Context.get(yield* Layer.build(memory.layer), Engine)
      const environments = makeCheckEnvironments({ engine, runnerId: 'runner-1', noteKey: 'note-key' })
      const fs = yield* FileSystem.FileSystem
      const programs = yield* temporaryDirectory
      yield* fs.writeFileString(`${programs}/herdr-core`, '\u007FELF', { mode: 0o755 })
      const worktree = yield* temporaryDirectory

      const open = (parkedIn?: ParkedStep) =>
        opening(engine, {
          harnesses: mountedHarnesses,
          worktree,
          environments,
          launch: {
            session: {
              id: 'session-1',
              workspaceRestored: false,
              parks: Effect.succeed(true),
              ...(parkedIn === undefined ? undefined : { parkedIn })
            }
          }
        }).pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { PATH: programs } }))
        )

      yield* Effect.scoped(Effect.flatMap(open(), ({ started }) => started))

      const parkedIn = yield* parkedStep(
        { engine, environments, files: engineFiles('/nowhere', 'runner-1') },
        'attempt-1'
      )

      const { requireRunning, started } = yield* open(parkedIn)
      yield* Effect.andThen(memory.stopEgress, memory.startEgress)

      expect(yield* Effect.flip(requireRunning(() => false))).not.toHaveProperty('opened')
      yield* started
      expect(yield* Effect.flip(requireRunning(() => false))).toMatchObject({ opened: true })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('runs on as its Runner stops, and is taken up again as it was once Egress answers', () =>
    Effect.gen(function* () {
      const memory = makeInMemoryEngine()
      const engine = Context.get(yield* Layer.build(memory.layer), Engine)
      const runner = () => makeCheckEnvironments({ engine, runnerId: 'runner-1', noteKey: 'note-key' })
      const fs = yield* FileSystem.FileSystem
      const programs = yield* temporaryDirectory
      yield* fs.writeFileString(`${programs}/herdr-core`, '\u007FELF', { mode: 0o755 })
      const worktree = yield* temporaryDirectory

      const open = (on: EngineValue, environments: StepEnvironments['environments'], parkedIn?: ParkedStep) =>
        opening(on, {
          harnesses: mountedHarnesses,
          worktree,
          environments,
          launch: {
            session: {
              id: 'session-1',
              workspaceRestored: false,
              parks: Effect.succeed(false),
              ...(parkedIn === undefined ? undefined : { parkedIn })
            }
          }
        }).pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { PATH: programs } }))
        )

      const stopped = runner()

      yield* Effect.gen(function* () {
        const { started, setHosts } = yield* open(engine, stopped)
        yield* started
        yield* setHosts(['added.example.com'])
        yield* stopped.leave('attempt-1')
      }).pipe(Effect.scoped)

      const [environment] = yield* engine.list({})
      const id = environment?.id ?? ''
      const network = memory.spec(id)?.network

      expect(environment).toMatchObject({ state: 'running' })
      expect(network?.allowed).toContain('added.example.com')

      const restarted = runner()

      const parkedIn = yield* parkedStep(
        { engine, environments: restarted, files: engineFiles('/nowhere', 'runner-1') },
        'attempt-1'
      )

      expect(parkedIn).toMatchObject({ environment: id, isWorking: true })

      let refusals = 3

      const withoutEgress: EngineValue = {
        ...engine,
        setSecrets: (environment, secrets) =>
          Effect.suspend(() =>
            (refusals -= 1) < 0
              ? engine.setSecrets(environment, secrets)
              : Effect.fail(new EgressUnavailable({ reason: 'it is stopped' }))
          )
      }

      const opened = yield* Effect.forkScoped(open(withoutEgress, restarted, parkedIn))

      while (refusals >= 0) {
        yield* TestClock.adjust('10 seconds')
        yield* Effect.yieldNow
      }

      const { isWorking, setHosts } = yield* Fiber.join(opened)

      expect(isWorking).toBe(true)
      expect(memory.spec(id)?.network).toEqual(network)
      yield* setHosts([])
      expect(memory.spec(id)?.network?.allowed).not.toContain('added.example.com')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect("has Egress swap the Step's Secrets as they are held, beside its Kitman credential, while it is open", () =>
    Effect.gen(function* () {
      const memory = makeInMemoryEngine()
      const engine = Context.get(yield* Layer.build(memory.layer), Engine)
      const fs = yield* FileSystem.FileSystem
      const programs = yield* temporaryDirectory
      yield* fs.writeFileString(`${programs}/herdr-core`, '\u007FELF', { mode: 0o755 })
      const held = { value: 'planted', hosts: ['grafana.example.com'] }
      const secrets = yield* SubscriptionRef.make<EnvironmentSecrets>({ 'secret://team/GRAFANA_TOKEN': held })

      const { secretRefusals } = yield* opening(engine, {
        harnesses: mountedHarnesses,
        worktree: yield* temporaryDirectory,
        secrets
      }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { PATH: programs } })))

      const [environment] = yield* engine.list({ runnerId: 'runner-1' })
      const id = environment?.id ?? ''

      const kitmans = {
        'secret://runner/step-attempt-1': { value: 'ksa1.credential', hosts: ['kitman.test'] }
      }

      expect(memory.secrets.get(id)).toEqual({ ...kitmans, 'secret://team/GRAFANA_TOKEN': held })

      yield* SubscriptionRef.set(secrets, { 'secret://team/GRAFANA_TOKEN': { hosts: held.hosts } })
      yield* TestClock.adjust('1 second')
      expect(memory.secrets.get(id)).toEqual({ ...kitmans, 'secret://team/GRAFANA_TOKEN': { hosts: held.hosts } })

      const refused = {
        reason: 'secret_refused',
        reference: 'secret://team/GRAFANA_TOKEN',
        host: 'evil.example.com',
        port: 443,
        detail: 'The Secret may be sent only to grafana.example.com.'
      } as const

      yield* memory.refuse(id, refused)
      expect(yield* secretRefusals).toMatchObject([refused])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect.each([
    { name: 'its VM ended', lose: 'vm', reason: 'its VM ended: vm_exited' },
    {
      name: 'Egress stopped, though it is back',
      lose: 'egress',
      reason: 'its Egress stopped while it ran, and it failed'
    }
  ] as const)('is lost to a Step that failed once $name', ({ lose, reason }) =>
    Effect.gen(function* () {
      const memory = makeInMemoryEngine()
      const engine = Context.get(yield* Layer.build(memory.layer), Engine)
      const fs = yield* FileSystem.FileSystem
      const programs = yield* temporaryDirectory
      yield* fs.writeFileString(`${programs}/herdr-core`, '\u007FELF', { mode: 0o755 })

      const { requireRunning } = yield* opening(engine, {
        harnesses: mountedHarnesses,
        worktree: yield* temporaryDirectory
      }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { PATH: programs } })))

      yield* requireRunning(() => false)
      const [environment] = yield* engine.list({ runnerId: 'runner-1' })
      yield* lose === 'vm' ? memory.kill(environment?.id ?? '') : Effect.andThen(memory.stopEgress, memory.startEgress)

      expect(yield* Effect.flip(requireRunning(() => false))).toEqual(
        new CheckEnvironmentLost({ reason, opened: true })
      )
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('stepOfferedSnapshots delegates find/refused/unusable/used with withCheckout true and zero builds', () =>
    Effect.gen(function* () {
      const owner: SnapshotOwner = { workspaceId: 'ws-1', repoBindingId: 'repo-1' }
      const like = { image: kitmanTestImage, cpus: 2, memory: GiB.make(4) }

      const snapshot: Snapshot = {
        revision: 'rev-1',
        lfsObjects: [],
        file: '/snapshots/s1/snapshot',
        directory: '/snapshots/s1'
      }

      const calls: string[] = []

      const fakeSnapshots = {
        findExistingForStep: (
          gotOwner: SnapshotOwner,
          gotLike: { readonly image: typeof kitmanTestImage; readonly cpus: number; readonly memory: number }
        ) =>
          Effect.sync(() => {
            calls.push(`find:${gotOwner.workspaceId}/${gotOwner.repoBindingId}:${gotLike.cpus}x${gotLike.memory}`)

            return snapshot
          }),
        refuse: (got: Snapshot, reason: string) =>
          Effect.sync(() => void calls.push(`refuse:${got.directory}:${reason}`)),
        unusable: (got: Snapshot, reason: string) =>
          Effect.sync(() => {
            calls.push(`unusable:${got.directory}:${reason}`)

            return true
          }),
        used: (got: Snapshot) => Effect.sync(() => void calls.push(`used:${got.directory}`))
      }

      const offered = stepOfferedSnapshots(fakeSnapshots, owner)
      expect(offered.withCheckout).toBe(true)
      expect(yield* offered.find(like)).toBe(snapshot)
      yield* offered.refused(snapshot, like, 'engine refused')
      expect(yield* offered.unusable(snapshot, like, 'checkout broke')).toBeUndefined()
      yield* offered.used(snapshot)

      expect(calls).toEqual([
        'find:ws-1/repo-1:2x4',
        'refuse:/snapshots/s1:engine refused',
        'unusable:/snapshots/s1:checkout broke',
        'used:/snapshots/s1'
      ])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect(
    'passes workspaceId and repoBindingId to snapshots, exports POSTGRES_URL with ready notice when healthy, and persists postgres on ParkedStep',
    () =>
      Effect.gen(function* () {
        const postgres: RunningPostgres = {
          id: 'pg-1',
          container: 'kitman-pg-1',
          hostPort: 54321,
          user: 'kitman',
          password: 'pw'
        }

        const probes: (readonly string[])[] = []
        const seenOwners: SnapshotOwner[] = []

        const memory = makeInMemoryEngine({
          run: given => {
            if (given.command[0] === 'docker') probes.push(given.command)

            return Effect.succeed({ exitCode: 0 })
          }
        })

        const engine = Context.get(yield* Layer.build(memory.layer), Engine)
        const environments = makeCheckEnvironments({ engine, runnerId: 'runner-1', noteKey: 'note-key' })
        const fs = yield* FileSystem.FileSystem

        const programs = yield* temporaryDirectory
        yield* fs.writeFileString(`${programs}/herdr-core`, '\u007FELF', { mode: 0o755 })
        const harnessesDir = `${programs}/harnesses`
        yield* fs.makeDirectory(harnessesDir)
        const worktree = yield* temporaryDirectory

        const snapshotHarnesses: StepEnvironments['harnesses'] = () =>
          Effect.succeed({
            mounts: [{ source: harnessesDir, target: '/opt/kitman' }],
            env: {},
            harnesses: { claude: { version: '2.0.0', program: '/opt/kitman/claude' } },
            kitman: '/opt/kitman/kitman'
          })

        const seedSnapshot = (engine: EngineValue, file: string) =>
          Effect.gen(function* () {
            const seed = yield* engine.create({
              runnerId: 'runner-1',
              work: { kind: 'agent', runId: 'run-seed', workUnitId: 'seed', repoBindingId: undefined },
              image: kitmanTestImage,
              cpus: 2,
              memory: GiB.make(2)
            })

            yield* engine.start(seed.id)
            yield* engine.save(seed.id, file)
            yield* engine.remove(seed.id)
          })

        const snapshot: Snapshot = {
          revision: 'rev-1',
          lfsObjects: [],
          postgres,
          file: '/snapshots/s1/snapshot',
          directory: '/snapshots/s1'
        }

        yield* seedSnapshot(engine, snapshot.file)

        const env = yield* opening(engine, {
          harnesses: snapshotHarnesses,
          worktree,
          environments,
          workspaceId: 'ws-1',
          repoBindingId: 'repo-1',
          expectsPostgres: true,
          snapshots: owner => {
            seenOwners.push(owner)

            return {
              find: () => Effect.succeed(snapshot),
              withCheckout: true,
              refused: () => Effect.void,
              unusable: () => Effect.void,
              used: () => Effect.void
            }
          },
          launch: {
            session: { id: 'session-1', workspaceRestored: false, parks: Effect.succeed(true) }
          }
        }).pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { PATH: programs } }))
        )

        expect(seenOwners).toEqual([{ workspaceId: 'ws-1', repoBindingId: 'repo-1' }])
        expect(probes.length).toBeGreaterThanOrEqual(1)
        expect(env.variables({ POSTGRES_URL: 'postgres://caller/ignored' }).POSTGRES_URL).toBe(
          'postgres://kitman:pw@127.0.0.1:54321/kitman'
        )
        expect(env.environmentNotice).toContain('POSTGRES_URL')
        expect(env.environmentNotice).toContain('ready')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('persists healthy postgres on ParkedStep and verifies readiness again on resume', () =>
    Effect.gen(function* () {
      const postgres: RunningPostgres = {
        id: 'pg-1',
        container: 'kitman-pg-1',
        hostPort: 54321,
        user: 'kitman',
        password: 'pw'
      }

      let ready = true
      const unreadyProbeStarted = yield* Deferred.make<void>()

      const memory = makeInMemoryEngine({
        run: given =>
          Effect.gen(function* () {
            if (given.command[0] === 'docker' && !ready) {
              yield* Deferred.succeed(unreadyProbeStarted, undefined)

              return { exitCode: 1 }
            }

            return { exitCode: 0 }
          })
      })

      const engine = Context.get(yield* Layer.build(memory.layer), Engine)
      const environments = makeCheckEnvironments({ engine, runnerId: 'runner-1', noteKey: 'note-key' })
      const fs = yield* FileSystem.FileSystem

      const programs = yield* temporaryDirectory
      yield* fs.writeFileString(`${programs}/herdr-core`, '\u007FELF', { mode: 0o755 })
      const harnessesDir = `${programs}/harnesses`
      yield* fs.makeDirectory(harnessesDir)
      const worktree = yield* temporaryDirectory

      const snapshotHarnesses: StepEnvironments['harnesses'] = () =>
        Effect.succeed({
          mounts: [{ source: harnessesDir, target: '/opt/kitman' }],
          env: {},
          harnesses: { claude: { version: '2.0.0', program: '/opt/kitman/claude' } },
          kitman: '/opt/kitman/kitman'
        })

      const seed = yield* engine.create({
        runnerId: 'runner-1',
        work: { kind: 'agent', runId: 'run-seed', workUnitId: 'seed', repoBindingId: undefined },
        image: kitmanTestImage,
        cpus: 2,
        memory: GiB.make(2)
      })

      yield* engine.start(seed.id)
      yield* engine.save(seed.id, '/snapshots/s1/snapshot')
      yield* engine.remove(seed.id)

      const snapshot: Snapshot = {
        revision: 'rev-1',
        lfsObjects: [],
        postgres,
        file: '/snapshots/s1/snapshot',
        directory: '/snapshots/s1'
      }

      const envLayer = ConfigProvider.fromEnv({ env: { PATH: programs } })

      // First attempt: healthy postgres, parks when scope exits.
      yield* Effect.scoped(
        opening(engine, {
          harnesses: snapshotHarnesses,
          worktree,
          environments,
          workspaceId: 'ws-1',
          repoBindingId: 'repo-1',
          expectsPostgres: true,
          snapshots: () => ({
            find: () => Effect.succeed(snapshot),
            withCheckout: true,
            refused: () => Effect.void,
            unusable: () => Effect.void,
            used: () => Effect.void
          }),
          launch: { session: { id: 'session-1', workspaceRestored: false, parks: Effect.succeed(true) } }
        }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, envLayer))
      )

      // Resumed attempt while postgres is healthy.
      const resumedHealthy = yield* Effect.scoped(
        Effect.gen(function* () {
          const parkedIn = yield* parkedStep(
            { engine, environments, files: engineFiles('/nowhere', 'runner-1') },
            'attempt-1'
          )

          expect(parkedIn?.postgres).toEqual(postgres)

          return yield* opening(engine, {
            harnesses: mountedHarnesses,
            worktree,
            environments,
            expectsPostgres: true,
            launch: {
              session: {
                id: 'session-1',
                workspaceRestored: false,
                parks: Effect.succeed(true),
                ...(parkedIn === undefined ? undefined : { parkedIn })
              }
            }
          }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, envLayer))
        })
      )

      expect(resumedHealthy.variables({}).POSTGRES_URL).toBe('postgres://kitman:pw@127.0.0.1:54321/kitman')
      expect(resumedHealthy.environmentNotice).toContain('POSTGRES_URL')
      expect(resumedHealthy.environmentNotice).toContain('ready')

      // Resumed attempt while postgres is unready: degraded notice, omits/strips POSTGRES_URL.
      ready = false

      const resumedUnready = yield* Effect.scoped(
        Effect.gen(function* () {
          const parkedIn = yield* parkedStep(
            { engine, environments, files: engineFiles('/nowhere', 'runner-1') },
            'attempt-1'
          )

          const fiber = yield* Effect.forkChild(
            opening(engine, {
              harnesses: mountedHarnesses,
              worktree,
              environments,
              expectsPostgres: true,
              launch: {
                session: {
                  id: 'session-1',
                  workspaceRestored: false,
                  parks: Effect.succeed(false),
                  ...(parkedIn === undefined ? undefined : { parkedIn })
                }
              }
            }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, envLayer))
          )

          yield* Deferred.await(unreadyProbeStarted)
          yield* TestClock.adjust('10 seconds')

          return yield* Fiber.join(fiber)
        })
      )

      expect(resumedUnready.variables({ POSTGRES_URL: 'postgres://caller/strip' }).POSTGRES_URL).toBeUndefined()
      expect(resumedUnready.environmentNotice).toContain('no healthy Postgres')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect(
    'returns degraded notice without POSTGRES_URL when Postgres is declared but missing, and no notice when undeclared',
    () =>
      Effect.gen(function* () {
        const probes: (readonly string[])[] = []

        const memory = makeInMemoryEngine({
          run: given => {
            if (given.command[0] === 'docker') probes.push(given.command)

            return Effect.succeed({ exitCode: 0 })
          }
        })

        const engine = Context.get(yield* Layer.build(memory.layer), Engine)
        const fs = yield* FileSystem.FileSystem
        const programs = yield* temporaryDirectory
        yield* fs.writeFileString(`${programs}/herdr-core`, '\u007FELF', { mode: 0o755 })
        const worktree = yield* temporaryDirectory
        const envLayer = ConfigProvider.fromEnv({ env: { PATH: programs } })

        const degraded = yield* opening(engine, {
          harnesses: mountedHarnesses,
          worktree,
          expectsPostgres: true
        }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, envLayer))

        expect(degraded.variables({ POSTGRES_URL: 'postgres://caller/strip' }).POSTGRES_URL).toBeUndefined()
        expect(degraded.environmentNotice).toContain('no healthy Postgres')
        expect(probes).toEqual([])

        const undeclared = yield* opening(engine, {
          harnesses: mountedHarnesses,
          worktree
        }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, envLayer))

        expect(undeclared.variables({}).POSTGRES_URL).toBeUndefined()
        expect(undeclared.environmentNotice).toBeUndefined()
        expect(probes).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('does not persist unready postgres on ParkedStep', () =>
    Effect.gen(function* () {
      const postgres: RunningPostgres = {
        id: 'pg-1',
        container: 'kitman-pg-1',
        hostPort: 54321,
        user: 'kitman',
        password: 'pw'
      }

      const probeStarted = yield* Deferred.make<void>()

      const memory = makeInMemoryEngine({
        run: given =>
          Effect.gen(function* () {
            if (given.command[0] === 'docker') {
              yield* Deferred.succeed(probeStarted, undefined)

              return { exitCode: 1 }
            }

            return { exitCode: 0 }
          })
      })

      const engine = Context.get(yield* Layer.build(memory.layer), Engine)
      const environments = makeCheckEnvironments({ engine, runnerId: 'runner-1', noteKey: 'note-key' })
      const fs = yield* FileSystem.FileSystem

      const programs = yield* temporaryDirectory
      yield* fs.writeFileString(`${programs}/herdr-core`, '\u007FELF', { mode: 0o755 })
      const harnessesDir = `${programs}/harnesses`
      yield* fs.makeDirectory(harnessesDir)
      const worktree = yield* temporaryDirectory
      const envLayer = ConfigProvider.fromEnv({ env: { PATH: programs } })

      const snapshotHarnesses: StepEnvironments['harnesses'] = () =>
        Effect.succeed({
          mounts: [{ source: harnessesDir, target: '/opt/kitman' }],
          env: {},
          harnesses: { claude: { version: '2.0.0', program: '/opt/kitman/claude' } },
          kitman: '/opt/kitman/kitman'
        })

      const seed = yield* engine.create({
        runnerId: 'runner-1',
        work: { kind: 'agent', runId: 'run-seed', workUnitId: 'seed', repoBindingId: undefined },
        image: kitmanTestImage,
        cpus: 2,
        memory: GiB.make(2)
      })

      yield* engine.start(seed.id)
      yield* engine.save(seed.id, '/snapshots/s1/snapshot')
      yield* engine.remove(seed.id)

      const snapshot: Snapshot = {
        revision: 'rev-1',
        lfsObjects: [],
        postgres,
        file: '/snapshots/s1/snapshot',
        directory: '/snapshots/s1'
      }

      yield* Effect.scoped(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            opening(engine, {
              harnesses: snapshotHarnesses,
              worktree,
              environments,
              workspaceId: 'ws-1',
              repoBindingId: 'repo-1',
              expectsPostgres: true,
              snapshots: () => ({
                find: () => Effect.succeed(snapshot),
                withCheckout: true,
                refused: () => Effect.void,
                unusable: () => Effect.void,
                used: () => Effect.void
              }),
              launch: { session: { id: 'session-1', workspaceRestored: false, parks: Effect.succeed(true) } }
            }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, envLayer))
          )

          yield* Deferred.await(probeStarted)
          yield* TestClock.adjust('10 seconds')
          const env = yield* Fiber.join(fiber)

          expect(env.variables({ POSTGRES_URL: 'postgres://caller/strip' }).POSTGRES_URL).toBeUndefined()
          expect(env.environmentNotice).toContain('no healthy Postgres')
        })
      )

      const parkedIn = yield* parkedStep(
        { engine, environments, files: engineFiles('/nowhere', 'runner-1') },
        'attempt-1'
      )

      expect(parkedIn?.postgres).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect(
    'reuses a Run Environment across Steps, pauses after 2 minutes, resumes with its network, clears previous Step references, and assigns to each Step',
    () =>
      Effect.gen(function* () {
        const memory = makeInMemoryEngine()
        const engine = Context.get(yield* Layer.build(memory.layer), Engine)
        const fs = yield* FileSystem.FileSystem
        const programs = yield* temporaryDirectory
        yield* fs.writeFileString(`${programs}/herdr-core`, '\u007FELF', { mode: 0o755 })
        const worktree = yield* temporaryDirectory
        const envLayer = ConfigProvider.fromEnv({ env: { PATH: programs } })

        let resumedCount = 0
        let trustCount = 0

        const assigned: {
          readonly id: string
          readonly workUnitId: string | undefined
          readonly idle?: true
        }[] = []

        const spied: EngineValue = {
          ...engine,
          trust: (id, cert) =>
            Effect.suspend(() => {
              trustCount += 1

              return engine.trust(id, cert)
            }),
          resume: id =>
            Effect.suspend(() => {
              resumedCount += 1

              return engine.resume(id)
            }),
          assign: (id, work) =>
            Effect.suspend(() => {
              assigned.push({
                id,
                workUnitId: work.workUnitId,
                ...('idle' in work && work.idle === true ? { idle: true as const } : undefined)
              })

              return engine.assign(id, work)
            })
        }

        const environments = makeCheckEnvironments({ engine: spied, runnerId: 'runner-1', noteKey: 'note-key' })

        const openFor = (
          attemptId: string,
          secrets: SubscriptionRef.SubscriptionRef<EnvironmentSecrets>,
          overrides: {
            readonly repoBindingId?: string
            readonly runId?: string
            readonly hosts?: readonly string[]
            readonly wayIn?: 'api_key' | 'subscription'
          } = {}
        ) =>
          openStepEnvironment(
            {
              engine: spied,
              files: engineFiles('/nowhere', 'runner-1'),
              environments,
              certificate: Effect.succeed('certificate of runner-1'),
              harnesses: mountedHarnesses,
              budget: () => Effect.succeed({ nanoCpus: 2e9, memoryBytes: 2 * gibibyte }),
              image: kitmanTestImage
            },
            {
              runnerId: 'runner-1',
              attemptId,
              runId: overrides.runId ?? 'run-1',
              repoBindingId: overrides.repoBindingId,
              worktree,
              configDir: '/nowhere/config',
              policy: {
                network: { hosts: [...(overrides.hosts ?? [])] },
                privateHosts: [],
                blockedHosts: [],
                writablePaths: []
              },
              secrets,
              launch: {
                brief: { stepAttemptId: attemptId, harness: 'claude', prompt: 'Do the Task.', outputSchema: {} },
                stepCredential: `ksa1.${attemptId}`,
                apiUrl: 'https://kitman.test',
                kitmanMcp: { command: 'kitman', args: ['mcp', 'run'] },
                preflight: () => Effect.void,
                ...(overrides.wayIn === undefined ? undefined : { wayIn: overrides.wayIn })
              }
            }
          ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, envLayer))

        const secrets1 = yield* SubscriptionRef.make<EnvironmentSecrets>({
          'secret://team/STEP_ONE_ONLY': { value: 'one', hosts: ['one.example.com'] }
        })

        // Step 1 finishes cleanly -> kept idle for the Run with Step 1's secrets cleared.
        const env1Id = yield* Effect.scoped(
          Effect.gen(function* () {
            const env = yield* openFor('attempt-1', secrets1, {
              repoBindingId: 'repo-1',
              hosts: ['one.example.com']
            })

            const [listed] = yield* engine.list({ runnerId: 'runner-1' })
            expect(memory.secrets.get(listed?.id ?? '')).toEqual({
              'secret://runner/step-attempt-1': { value: 'ksa1.attempt-1', hosts: ['kitman.test'] },
              'secret://team/STEP_ONE_ONLY': { value: 'one', hosts: ['one.example.com'] }
            })
            yield* env.finish

            return listed?.id ?? ''
          })
        )

        expect(memory.secrets.get(env1Id)).toEqual({})
        expect(memory.spec(env1Id)?.network).toEqual({ allowed: [], blocked: [] })
        expect(yield* engine.list({ runnerId: 'runner-1' })).toMatchObject([{ id: env1Id, state: 'running' }])

        // Updating Step 1's SubscriptionRef after Step 1 ended must not re-apply secrets to the idle Environment.
        yield* SubscriptionRef.set(secrets1, {
          'secret://team/STEP_ONE_ONLY': { value: 'leaked', hosts: ['one.example.com'] }
        })
        yield* TestClock.adjust('1 second')
        expect(memory.secrets.get(env1Id)).toEqual({})

        // Paused after 2 minutes idle (not before).
        yield* TestClock.adjust('118 seconds')
        yield* environments.sweep(
          () => Effect.succeed([]),
          () => Effect.succeed([])
        )
        expect(yield* engine.list({ runnerId: 'runner-1' })).toMatchObject([{ id: env1Id, state: 'running' }])

        yield* TestClock.adjust('1 second')
        yield* environments.sweep(
          () => Effect.succeed([]),
          () => Effect.succeed([])
        )
        expect(yield* engine.list({ runnerId: 'runner-1' })).toMatchObject([{ id: env1Id, state: 'paused' }])

        // Step 2 reuses env1: resumed, reassigned to attempt-2, skips trust, and holds only Step 2's references.
        const secrets2 = yield* SubscriptionRef.make<EnvironmentSecrets>({
          'secret://team/STEP_TWO_ONLY': { value: 'two', hosts: ['two.example.com'] }
        })

        yield* Effect.scoped(
          Effect.gen(function* () {
            const env2 = yield* openFor('attempt-2', secrets2, {
              repoBindingId: 'repo-1',
              hosts: ['two.example.com']
            })

            const listed = yield* engine.list({ runnerId: 'runner-1' })
            expect(listed).toMatchObject([{ id: env1Id, state: 'running', work: { workUnitId: 'attempt-2' } }])
            expect(resumedCount).toBe(1)
            expect(trustCount).toBe(1)
            expect(assigned).toEqual([
              { id: env1Id, workUnitId: 'attempt-1', idle: true },
              { id: env1Id, workUnitId: 'attempt-2' }
            ])
            expect(memory.spec(env1Id)?.network).toEqual({
              allowed: ['two.example.com'],
              blocked: []
            })
            expect(memory.secrets.get(env1Id)).toEqual({
              'secret://runner/step-attempt-2': { value: 'ksa1.attempt-2', hosts: ['kitman.test'] },
              'secret://team/STEP_TWO_ONLY': { value: 'two', hosts: ['two.example.com'] }
            })

            // Concurrent Step 3 starts while Step 2 works -> gets a fresh Environment, deleted when Step 3 ends.
            const secrets3 = yield* SubscriptionRef.make<EnvironmentSecrets>({})
            yield* Effect.scoped(
              Effect.gen(function* () {
                const env3 = yield* openFor('attempt-3', secrets3, { repoBindingId: 'repo-1' })
                const both = yield* engine.list({ runnerId: 'runner-1' })
                expect(both).toHaveLength(2)
                yield* env3.finish
              })
            )

            // Concurrent Environment deleted; Run's Environment still active.
            expect(yield* engine.list({ runnerId: 'runner-1' })).toMatchObject([{ id: env1Id, state: 'running' }])

            yield* env2.finish
          })
        )

        // Failed Step with discardAfterFinish deletes its Environment instead of keeping it.
        const secretsFail = yield* SubscriptionRef.make<EnvironmentSecrets>({})
        yield* Effect.scoped(
          Effect.gen(function* () {
            const envFail = yield* openFor('attempt-fail', secretsFail, {
              runId: 'run-fail',
              repoBindingId: 'repo-1'
            })

            yield* envFail.discardAfterFinish
            yield* envFail.finish
          })
        )

        expect(yield* engine.list({ runnerId: 'runner-1', runId: 'run-fail' })).toEqual([])

        // Deleting the Run's paused Environment causes the next Step to start cleanly in a fresh Environment.
        yield* TestClock.adjust('2 minutes')
        yield* environments.sweep(
          () => Effect.succeed([]),
          () => Effect.succeed([])
        )
        expect(yield* engine.list({ runnerId: 'runner-1', runId: 'run-1' })).toMatchObject([
          { id: env1Id, state: 'paused' }
        ])
        yield* engine.remove(env1Id)

        yield* Effect.scoped(
          Effect.gen(function* () {
            const env4 = yield* openFor('attempt-4', secrets2, { repoBindingId: 'repo-1' })
            const [fresh] = yield* engine.list({ runnerId: 'runner-1', runId: 'run-1' })
            expect(fresh?.id).not.toBe(env1Id)
            expect(fresh?.work.workUnitId).toBe('attempt-4')
            yield* env4.finish
          })
        )
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('preserves brought-back checkout and checkpoint state when post-finish Run Environment cleanup fails', () =>
    Effect.gen(function* () {
      const memory = makeInMemoryEngine({
        run: command =>
          command.command.join(' ').includes('patch')
            ? Effect.as(command.print('0\n'), { exitCode: 0 })
            : Effect.succeed({ exitCode: 0 })
      })

      const engine = Context.get(yield* Layer.build(memory.layer), Engine)
      const fs = yield* FileSystem.FileSystem
      const programs = yield* temporaryDirectory
      yield* fs.writeFileString(`${programs}/herdr-core`, '\u007FELF', { mode: 0o755 })
      const worktree = yield* temporaryDirectory
      yield* runCommand('git', ['init', '--quiet', '-b', 'main', worktree])
      yield* fs.writeFileString(`${worktree}/file.txt`, 'hello\n')
      yield* runCommand('git', ['-C', worktree, 'add', 'file.txt'])
      yield* runCommand('git', ['-C', worktree, 'remote', 'add', 'origin', 'https://example.test/repo.git'])
      yield* runCommand('git', [
        '-C',
        worktree,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.test',
        'commit',
        '--quiet',
        '-m',
        'init'
      ])
      yield* settleCheckout(worktree)
      const envLayer = ConfigProvider.fromEnv({ env: { PATH: programs } })
      let runNoteAttempts = 0

      const failingCleanup: EngineValue = {
        ...engine,
        writeFile: (id, path, bytes) => {
          if (path === '/var/tmp/kitman-checks/run') {
            runNoteAttempts += 1

            return Effect.fail(new EngineRefused({ operation: 'write a file', reason: 'transient disk error' }))
          }

          return engine.writeFile(id, path, bytes)
        }
      }

      const environments = makeCheckEnvironments({ engine: failingCleanup, runnerId: 'runner-1', noteKey: 'note-key' })
      const secrets = yield* SubscriptionRef.make<EnvironmentSecrets>({})
      const reportedTrees: unknown[] = []

      yield* Effect.scoped(
        Effect.gen(function* () {
          const env = yield* openStepEnvironment(
            {
              engine: failingCleanup,
              files: engineFiles('/nowhere', 'runner-1'),
              environments,
              certificate: Effect.succeed('certificate of runner-1'),
              harnesses: mountedHarnesses,
              budget: () => Effect.succeed({ nanoCpus: 2e9, memoryBytes: 2 * gibibyte }),
              image: kitmanTestImage
            },
            {
              runnerId: 'runner-1',
              attemptId: 'attempt-cleanup-fail',
              runId: 'run-cleanup-fail',
              repoBindingId: 'repo-1',
              worktree,
              configDir: '/nowhere/config',
              policy: { network: { hosts: [] }, privateHosts: [], blockedHosts: [], writablePaths: [] },
              secrets,
              launch: {
                brief: {
                  stepAttemptId: 'attempt-cleanup-fail',
                  harness: 'claude',
                  prompt: 'Do the Task.',
                  outputSchema: {}
                },
                stepCredential: 'ksa1.attempt-cleanup-fail',
                apiUrl: 'https://kitman.test',
                kitmanMcp: { command: 'kitman', args: ['mcp', 'run'] },
                preflight: () => Effect.void,
                session: {
                  id: 'session-cleanup-fail',
                  workspaceRestored: false,
                  checkpointsRead: tree => Effect.sync(() => void reportedTrees.push(tree))
                }
              }
            }
          ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, envLayer))

          yield* env.finish
        })
      )

      // Post-finish cleanup actually ran and failed.
      expect(runNoteAttempts).toBe(1)
      // Cleanup failed after finish succeeded: checkpoint state was never cleared with `undefined`.
      expect(reportedTrees.length).toBeGreaterThan(0)
      expect(reportedTrees).not.toContain(undefined)
      // Checkout was NOT forgotten by forgetCheckouts(worktree).
      expect((yield* gitAt(worktree)('rev-parse', '--is-inside-work-tree')).trim()).toBe('true')
      // Because idleForRun was skipped, release deleted the Environment (fail-safe isolation).
      expect(yield* engine.list({ runnerId: 'runner-1', runId: 'run-cleanup-fail' })).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect(
    'discards an idle Run Environment instead of reusing it when the harness changes or its note lacks harnessId',
    () =>
      Effect.gen(function* () {
        const memory = makeInMemoryEngine()
        const engine = Context.get(yield* Layer.build(memory.layer), Engine)
        const environments = makeCheckEnvironments({ engine, runnerId: 'runner-1', noteKey: 'note-key' })
        const fs = yield* FileSystem.FileSystem
        const programs = yield* temporaryDirectory
        yield* fs.writeFileString(`${programs}/herdr-core`, '\u007FELF', { mode: 0o755 })
        const worktree = yield* temporaryDirectory
        const envLayer = ConfigProvider.fromEnv({ env: { PATH: programs } })

        const bothHarnesses: StepEnvironments['harnesses'] = () =>
          Effect.succeed({
            mounts: [{ source: '/nowhere/harnesses', target: '/opt/kitman' }],
            env: {},
            harnesses: {
              claude: { version: '2.0.0', program: '/opt/kitman/claude' },
              codex: { version: '1.0.0', program: '/opt/kitman/codex' }
            },
            kitman: '/opt/kitman/kitman'
          })

        const secrets = yield* SubscriptionRef.make<EnvironmentSecrets>({})

        const openFor = (attemptId: string, runId: string, harness: 'claude' | 'codex') =>
          openStepEnvironment(
            {
              engine,
              files: engineFiles('/nowhere', 'runner-1'),
              environments,
              certificate: Effect.succeed('certificate of runner-1'),
              harnesses: bothHarnesses,
              budget: () => Effect.succeed({ nanoCpus: 2e9, memoryBytes: 2 * gibibyte }),
              image: kitmanTestImage
            },
            {
              runnerId: 'runner-1',
              attemptId,
              runId,
              repoBindingId: 'repo-1',
              worktree,
              configDir: '/nowhere/config',
              policy: { network: { hosts: [] }, privateHosts: [], blockedHosts: [], writablePaths: [] },
              secrets,
              launch: {
                brief: { stepAttemptId: attemptId, harness, prompt: 'Do the Task.', outputSchema: {} },
                stepCredential: `ksa1.${attemptId}`,
                apiUrl: 'https://kitman.test',
                kitmanMcp: { command: 'kitman', args: ['mcp', 'run'] },
                preflight: () => Effect.void
              }
            }
          ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, envLayer))

        // Step 1 (claude) -> Step 2 (codex) in the same Run must discard claude's Environment and use codex's binary.
        const claudeEnvId = yield* Effect.scoped(
          Effect.gen(function* () {
            const env = yield* openFor('attempt-claude-1', 'run-switch', 'claude')
            expect(env.harness).toBe('/opt/kitman/claude')
            const [listed] = yield* engine.list({ runnerId: 'runner-1', runId: 'run-switch' })
            yield* env.finish

            return listed?.id ?? ''
          })
        )

        const codexEnvId = yield* Effect.scoped(
          Effect.gen(function* () {
            const env = yield* openFor('attempt-codex-2', 'run-switch', 'codex')
            expect(env.harness).toBe('/opt/kitman/codex')
            const listed = yield* engine.list({ runnerId: 'runner-1', runId: 'run-switch' })
            expect(listed).toHaveLength(1)
            expect(listed[0]?.id).not.toBe(claudeEnvId)
            expect(listed[0]?.work.workUnitId).toBe('attempt-codex-2')
            yield* env.finish

            return listed[0]?.id ?? ''
          })
        )

        // Step 3 (claude) after Step 2 (codex) must also discard codex's Environment.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const env = yield* openFor('attempt-claude-3', 'run-switch', 'claude')
            expect(env.harness).toBe('/opt/kitman/claude')
            const listed = yield* engine.list({ runnerId: 'runner-1', runId: 'run-switch' })
            expect(listed).toHaveLength(1)
            expect(listed[0]?.id).not.toBe(codexEnvId)
            yield* env.finish
          })
        )

        // An idle note written before harnessId existed (missing harnessId) is treated as a mismatch and discarded.
        const legacyEnvId = yield* Effect.scoped(
          Effect.gen(function* () {
            const env = yield* openFor('attempt-legacy-1', 'run-legacy', 'claude')
            const [listed] = yield* engine.list({ runnerId: 'runner-1', runId: 'run-legacy' })
            yield* env.finish

            return listed?.id ?? ''
          })
        )

        const legacyNote = encodeJsonStringSync({
          runId: 'run-legacy',
          repoBindingId: 'repo-1',
          hasLogin: false,
          harness: '/opt/kitman/wrong',
          kitman: '/opt/kitman/kitman',
          env: {}
        })

        yield* engine.writeFile(
          legacyEnvId,
          '/var/tmp/kitman-checks/run',
          new TextEncoder().encode(environments.sign(legacyEnvId, legacyNote))
        )

        yield* Effect.scoped(
          Effect.gen(function* () {
            const env = yield* openFor('attempt-legacy-2', 'run-legacy', 'claude')
            expect(env.harness).toBe('/opt/kitman/claude')
            const listed = yield* engine.list({ runnerId: 'runner-1', runId: 'run-legacy' })
            expect(listed).toHaveLength(1)
            expect(listed[0]?.id).not.toBe(legacyEnvId)
            yield* env.finish
          })
        )
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect(
    'cleans each harness sessionsRoot and skips malformed sessionsRoot paths when idling a Run Environment',
    () =>
      Effect.gen(function* () {
        const memory = makeInMemoryEngine()
        const engine = Context.get(yield* Layer.build(memory.layer), Engine)
        const environments = makeCheckEnvironments({ engine, runnerId: 'runner-1', noteKey: 'note-key' })
        const fs = yield* FileSystem.FileSystem
        const programs = yield* temporaryDirectory
        yield* fs.writeFileString(`${programs}/herdr-core`, '\u007FELF', { mode: 0o755 })
        const worktree = yield* temporaryDirectory
        const envLayer = ConfigProvider.fromEnv({ env: { PATH: programs } })

        const bothHarnesses: StepEnvironments['harnesses'] = () =>
          Effect.succeed({
            mounts: [{ source: '/nowhere/harnesses', target: '/opt/kitman' }],
            env: {},
            harnesses: {
              claude: { version: '2.0.0', program: '/opt/kitman/claude' },
              codex: { version: '1.0.0', program: '/opt/kitman/codex' }
            },
            kitman: '/opt/kitman/kitman'
          })

        const secrets = yield* SubscriptionRef.make<EnvironmentSecrets>({})

        const runIdleFor = (attemptId: string, runId: string, harness: 'claude' | 'codex') =>
          Effect.scoped(
            Effect.gen(function* () {
              const env = yield* openStepEnvironment(
                {
                  engine,
                  files: engineFiles('/nowhere', 'runner-1'),
                  environments,
                  certificate: Effect.succeed('certificate of runner-1'),
                  harnesses: bothHarnesses,
                  budget: () => Effect.succeed({ nanoCpus: 2e9, memoryBytes: 2 * gibibyte }),
                  image: kitmanTestImage
                },
                {
                  runnerId: 'runner-1',
                  attemptId,
                  runId,
                  repoBindingId: 'repo-1',
                  worktree,
                  configDir: '/nowhere/config',
                  policy: { network: { hosts: [] }, privateHosts: [], blockedHosts: [], writablePaths: [] },
                  secrets,
                  launch: {
                    brief: { stepAttemptId: attemptId, harness, prompt: 'Do the Task.', outputSchema: {} },
                    stepCredential: `ksa1.${attemptId}`,
                    apiUrl: 'https://kitman.test',
                    kitmanMcp: { command: 'kitman', args: ['mcp', 'run'] },
                    preflight: () => Effect.void
                  }
                }
              ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, envLayer))

              yield* env.finish
            })
          )

        const isCleanStepFiles = (command: readonly string[]) =>
          command[0] === 'sh' && command[1] === '-c' && (command[2]?.includes('$1/checkout-1') ?? false)

        yield* runIdleFor('attempt-clean-claude', 'run-clean-claude', 'claude')
        const claudeClean = memory.ran.find(({ command }) => isCleanStepFiles(command))
        expect(claudeClean?.command.slice(4)).toEqual(['/var/tmp/kitman-checks', '', '.claude/projects'])

        const beforeCodex = memory.ran.length
        yield* runIdleFor('attempt-clean-codex', 'run-clean-codex', 'codex')
        const codexClean = memory.ran.slice(beforeCodex).find(({ command }) => isCleanStepFiles(command))
        expect(codexClean?.command.slice(4)).toEqual(['/var/tmp/kitman-checks', '', '.codex/sessions'])

        const script = codexClean?.command[2] ?? ''
        const sandbox = yield* temporaryDirectory
        const root = `${sandbox}/root`
        const home = `${sandbox}/home`
        const sentinel = `${sandbox}/sentinel`
        yield* fs.makeDirectory(root)
        yield* fs.makeDirectory(`${home}/.claude/projects`, { recursive: true })
        yield* fs.makeDirectory(`${home}/.codex/sessions`, { recursive: true })
        yield* fs.writeFileString(`${home}/.claude/projects/c.jsonl`, 'claude')
        yield* fs.writeFileString(`${home}/.codex/sessions/x.jsonl`, 'codex')
        yield* fs.writeFileString(sentinel, 'keep')

        // Malformed sessionsRoot values must be ignored without deleting anything outside or under home.
        for (const bad of [
          '',
          '/abs',
          '../sentinel',
          'a/../b',
          'a/..',
          './x',
          'a/./b',
          'a/.',
          'a//b',
          'a/',
          '.',
          '..'
        ]) {
          yield* runCommand('sh', ['-c', script, 'sh', root, home, bad])
        }

        expect(yield* fs.readFileString(sentinel)).toBe('keep')
        expect(yield* fs.readFileString(`${home}/.claude/projects/c.jsonl`)).toBe('claude')
        expect(yield* fs.readFileString(`${home}/.codex/sessions/x.jsonl`)).toBe('codex')

        // Codex sessionsRoot removes only .codex/sessions.
        yield* runCommand('sh', ['-c', script, 'sh', root, home, '.codex/sessions'])
        expect(yield* Effect.flip(fs.stat(`${home}/.codex/sessions`))).toBeDefined()
        expect(yield* fs.readFileString(`${home}/.claude/projects/c.jsonl`)).toBe('claude')

        // Claude sessionsRoot removes only .claude/projects.
        yield* runCommand('sh', ['-c', script, 'sh', root, home, '.claude/projects'])
        expect(yield* Effect.flip(fs.stat(`${home}/.claude/projects`))).toBeDefined()
        expect(yield* fs.readFileString(sentinel)).toBe('keep')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('keeps the next Step policy and rewrites hosted launch files when reusing an idle Run Environment', () =>
    Effect.gen(function* () {
      const memory = makeInMemoryEngine()
      const engine = Context.get(yield* Layer.build(memory.layer), Engine)
      const environments = makeCheckEnvironments({ engine, runnerId: 'runner-1', noteKey: 'note-key' })
      const fs = yield* FileSystem.FileSystem
      const programs = yield* temporaryDirectory
      yield* fs.writeFileString(`${programs}/herdr-core`, '\u007FELF', { mode: 0o755 })
      const worktree = yield* temporaryDirectory
      const envLayer = ConfigProvider.fromEnv({ env: { PATH: programs } })
      const secrets = yield* SubscriptionRef.make<EnvironmentSecrets>({})

      const openStep = (attemptId: string, policies?: AgentStepLaunch['policies']) =>
        openStepEnvironment(
          {
            engine,
            files: engineFiles('/nowhere', 'runner-1'),
            environments,
            certificate: Effect.succeed('certificate of runner-1'),
            harnesses: mountedHarnesses,
            budget: () => Effect.succeed({ nanoCpus: 2e9, memoryBytes: 2 * gibibyte }),
            image: kitmanTestImage
          },
          {
            runnerId: 'runner-1',
            attemptId,
            runId: 'run-policy-reuse',
            repoBindingId: 'repo-1',
            worktree,
            configDir: '/nowhere/config',
            policy: { network: { hosts: [] }, privateHosts: [], blockedHosts: [], writablePaths: [] },
            secrets,
            launch: {
              brief: { stepAttemptId: attemptId, harness: 'claude', prompt: 'Do the Task.', outputSchema: {} },
              stepCredential: `ksa1.${attemptId}`,
              apiUrl: 'https://kitman.test',
              kitmanMcp: { command: 'kitman', args: ['mcp', 'run'] },
              preflight: () => Effect.void,
              ...(policies === undefined ? undefined : { policies })
            }
          }
        ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, envLayer))

      const first = yield* Effect.scoped(
        Effect.gen(function* () {
          const env = yield* openStep('attempt-1')
          const seen = env.launch.policies
          yield* env.finish

          return seen
        })
      )

      expect(first).toBeUndefined()

      const second = yield* Effect.scoped(
        Effect.gen(function* () {
          const env = yield* openStep('attempt-2', { webSearch: { level: 'run' } })

          const hosted = env.hosted({
            binary: env.harness,
            args: ['--disallowedTools', 'WebSearch'],
            env: { KEEP: '1' },
            files: [{ path: `${env.configDir}/nested/config.json`, content: '{}' }]
          })

          yield* env.finish

          return { policies: env.launch.policies, hosted }
        })
      )

      expect(second.policies).toEqual({ webSearch: { level: 'run' } })
      expect(second.hosted).toMatchObject({
        args: ['--disallowedTools', 'WebSearch'],
        env: { KEEP: '1' },
        files: [{ path: '/nowhere/config/nested/config.json', content: '{}' }]
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
