import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Context from 'effect/Context'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as SubscriptionRef from 'effect/SubscriptionRef'
import { TestClock } from 'effect/testing'
import { AgentStepFailure, type AgentStepLaunch } from '../agent-step-attempt'
import { kitmanTestImage } from '../check-engine.test-support'
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- each test's own, as its Runner's would be
import { makeCheckEnvironments } from '../check-environments'
import { CheckEnvironmentLost } from '../environment-shell'
import { settleCheckout } from '../checkout-git'
import { runCommand } from '../command'
import type { EnvironmentSecrets } from '../egress/policy'
import { Engine, type EngineValue } from './engine'
import { engineFiles } from './engine-files'
import { HarnessUnavailable } from './harnesses'
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- a test double, built once for each test
import { makeInMemoryEngine } from './in-memory-engine.test-support'
import type { MountedLogin } from '../runner-logins'
import { type ParkedStep, parkedStep } from './parked-step'
import {
  environmentLostIn,
  environmentLostOutcome,
  openStepEnvironment,
  type StepEnvironments,
  stepEnvironmentSize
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
      login,
      snapshots,
      repoBindingId,
      environments = makeCheckEnvironments({ engine, runnerId: 'runner-1', noteKey: 'note-key' })
    }: {
      readonly launch?: Partial<AgentStepLaunch>
      readonly secrets?: SubscriptionRef.SubscriptionRef<EnvironmentSecrets>
      readonly harnesses: StepEnvironments['harnesses']
      readonly worktree?: string
      readonly environments?: StepEnvironments['environments']
      readonly login?: StepEnvironments['login']
      readonly snapshots?: StepEnvironments['snapshots']
      readonly repoBindingId?: string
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
            budget: Effect.succeed({ nanoCpus: 2e9, memoryBytes: 2 * gibibyte }),
            image: kitmanTestImage,
            ...(login === undefined ? undefined : { login }),
            ...(snapshots === undefined ? undefined : { snapshots })
          },
          {
            runnerId: 'runner-1',
            attemptId: 'attempt-1',
            runId: 'run-1',
            repoBindingId,
            worktree,
            configDir: '/nowhere/config',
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
      launch: { brief: { stepAttemptId: 'attempt-1', harness: 'codex', prompt: 'Do the Task.', outputSchema: {} } },
      reason: 'harness_unsupported_in_sandbox',
      says: 'codex cannot run in vm yet'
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

  const ownersLogin = (kind: MountedLogin['kind']) =>
    Effect.succeed({ kind, directory: '/nowhere/logins/runner-1/claude', file: '.credentials.json' })

  it.effect.each([
    { kind: 'normal' as const, writable: true, variables: { CLAUDE_SECURESTORAGE_CONFIG_DIR: '/opt/kitman-login' } },
    { kind: 'setup_token' as const, writable: undefined, variables: {} }
  ])('mounts a $kind login and starts from no snapshot, which can have no mount', ({ kind, writable, variables }) =>
    Effect.gen(function* () {
      const engine = Context.get(yield* Layer.build(makeInMemoryEngine().layer), Engine)
      const fs = yield* FileSystem.FileSystem
      const programs = yield* temporaryDirectory
      yield* fs.writeFileString(`${programs}/herdr-core`, '\u007FELF', { mode: 0o755 })

      const step = yield* opening(engine, {
        harnesses: mountedHarnesses,
        worktree: yield* temporaryDirectory,
        login: ownersLogin(kind),
        launch: { wayIn: 'subscription' },
        repoBindingId: 'repo-1',
        snapshots: () => {
          throw new Error('a snapshot was looked for')
        }
      }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { PATH: programs } })))

      const [environment] = yield* engine.list({})
      const mounted = environment?.mounts?.find(({ source }) => source === '/nowhere/logins/runner-1/claude')

      expect(mounted).toEqual({
        source: '/nowhere/logins/runner-1/claude',
        target: '/opt/kitman-login',
        ...(writable === undefined ? undefined : { writable })
      })
      expect(step.launch.loginFile).toBe('/opt/kitman-login/.credentials.json')
      expect(step.launch.loginFile?.startsWith(step.workspace)).toBe(false)

      const given = Object.entries(step.variables({})).filter(([name]) => name.startsWith('CLAUDE'))
      expect(Object.fromEntries(given)).toEqual(variables)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('mounts no login for a Step on an API key', () =>
    Effect.gen(function* () {
      const engine = Context.get(yield* Layer.build(makeInMemoryEngine().layer), Engine)
      const fs = yield* FileSystem.FileSystem
      const programs = yield* temporaryDirectory
      yield* fs.writeFileString(`${programs}/herdr-core`, '\u007FELF', { mode: 0o755 })

      const step = yield* opening(engine, {
        harnesses: mountedHarnesses,
        worktree: yield* temporaryDirectory,
        login: ownersLogin('setup_token'),
        launch: { wayIn: 'api_key' }
      }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { PATH: programs } })))

      const [environment] = yield* engine.list({})

      expect(environment?.mounts?.map(({ target }) => target)).toEqual(['/opt/kitman'])
      expect(step.launch.loginFile).toBeUndefined()
      expect(step.signedIn(['claude', '--print'])).toEqual(['claude', '--print'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('gives a Step on the subscription back when its Runner has no login any more', () =>
    Effect.gen(function* () {
      const error = yield* refused({ wayIn: 'subscription' }, notReached)

      expect(error).toBeInstanceOf(CheckEnvironmentLost)
      expect(error).not.toHaveProperty('opened')
      expect(error.message).toContain("no longer has its owner's Claude login")
    })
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

      expect(yield* Effect.flip(requireRunning)).not.toHaveProperty('opened')
      yield* started
      expect(yield* Effect.flip(requireRunning)).toMatchObject({ opened: true })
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

      yield* requireRunning
      const [environment] = yield* engine.list({ runnerId: 'runner-1' })
      yield* lose === 'vm' ? memory.kill(environment?.id ?? '') : Effect.andThen(memory.stopEgress, memory.startEgress)

      expect(yield* Effect.flip(requireRunning)).toEqual(new CheckEnvironmentLost({ reason, opened: true }))
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
