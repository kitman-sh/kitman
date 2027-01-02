import { describe, expect, it, vi } from '@effect/vitest'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- stands in for the Engine's service on its Unix socket
import { createServer } from 'node:http'
// The CLI loads it on first use, which would run while the test clock moves.
import { hostname } from 'node:os'
import {
  dockerCheckDaemon,
  readHostPressureSample,
  type RunnerContainers,
  runnerSliceName
} from '@kitman/agent-runtime'
import { makeFakeHerdrCore } from '@kitman/agent-runtime/herdr-core-connection.test-support'
import { unixSocketsAllowed } from '@kitman/agent-runtime/unix-sockets.test-support'
import { type CommandWork, type VerificationWorkUnit, type WorkUnit } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { type RunnerRpcClient } from '@kitman/live/rpc/runner-client'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Option from 'effect/Option'
import * as Queue from 'effect/Queue'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import * as TestClock from 'effect/testing/TestClock'
import {
  type OpenRunnerRpc,
  RunnerDockerDaemon,
  RunnerHostPressureReader,
  RunnerProcCgroupFile,
  RunnerMachine,
  RunnerStepContainers,
  runEffect
} from './commands'
import { RunnerRpcError } from '@kitman/live/rpc/runner'
import { forgetRemoval, workHeld, writeRemovalNote } from './removal-note'
import { runnerRecord } from './runner-record'
import { OpenRunnerEngine } from './runner-engine'
import { UpdateHerdrCore } from './runner-startup'
import { RootDockerSocket } from './accepted-deploys'
import { ServiceManager } from './init'
import {
  apiUrl,
  defaultSettings,
  fakeKitman,
  personalRunner,
  storeRunnerCredential,
  createRunnerStartWork,
  scopedMachine,
  onCore,
  agentStep,
  verification,
  fakeRunnerRpc
} from './runner-start.test-support'
import {
  cliTest,
  type CliTestServices,
  exists,
  failureMessage,
  fakeServiceManager,
  loggedErrors,
  makeDir,
  readText,
  writeText
} from './test-support'
import { cpuContendedByOthers, idleHost, replicaHeartbeatRoute } from './runner-start.operations.test-support'

const { work, start, settle } = createRunnerStartWork()

const importKey = crypto.subtle.importKey.bind(crypto.subtle)

const sign = crypto.subtle.sign.bind(crypto.subtle)

vi.spyOn(crypto.subtle, 'importKey').mockImplementation((...args: Parameters<typeof importKey>) =>
  work.during(importKey(...args))
)

vi.spyOn(crypto.subtle, 'sign').mockImplementation((...args) => work.during(sign(...args)))

const contendedHost = () => {
  const cores = 24
  const usedUsec = new Map<string, number>()
  let ticks = 0
  let readings = 0

  const files = new Map([
    ['/proc/stat', () => `cpu  ${ticks} 0 0 0 0 0 0 0 0 0\n`],
    ['/proc/pressure/cpu', () => 'some avg10=42.70 avg60=40.00 avg300=20.00 total=0\n'],
    [
      '/proc/pressure/memory',
      () => 'some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n'
    ],
    ['/proc/meminfo', () => 'MemTotal: 33554432 kB\nMemAvailable: 16777216 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n'],
    [
      '/proc/self/cgroup',
      () =>
        `0::/user.slice/user-1000.slice/user@1000.service/${runnerSliceName('runner-1')}/kitman-runner-runner-1.service\n`
    ]
  ])

  return {
    /** Keeps every core busy for a second with the processes of `cgroup`. */
    keepBusy: (cgroup: string) => {
      ticks += cores * 100
      usedUsec.set(cgroup, (usedUsec.get(cgroup) ?? 0) + cores * 1_000_000)
    },
    cpuReadings: () => readings,
    read: (file: string) => {
      if (file === '/proc/stat') readings += 1

      const cgroup = /^\/sys\/fs\/cgroup\/(.+)\/cpu\.stat$/u.exec(file)?.[1]

      if (cgroup === undefined) return files.get(file)?.()

      const usage = [...usedUsec]
        .filter(([used]) => used === cgroup || used.startsWith(`${cgroup}/`))
        .reduce((sum, [, usec]) => sum + usec, 0)

      return `usage_usec ${usage}\n`
    }
  }
}

const ReportedCodes = Schema.Struct({ problems: Schema.Array(Schema.Struct({ code: Schema.String })) })

type FakeContainer = {
  readonly id: string
  readonly name: string
  readonly labels: readonly string[]
  readonly cgroupParent: string
}

const flagValues = (args: readonly string[], flag: string) =>
  args.flatMap((arg, index) => (args[index - 1] === flag ? [arg] : []))

/** The cgroup systemd gives a container: a `-` in its slice's name nests that slice in its prefix's. */
const containerCgroup = ({ id, cgroupParent }: FakeContainer) => {
  const parts = cgroupParent.replace(/\.slice$/u, '').split('-')

  return [...parts.map((_, index) => `${parts.slice(0, index + 1).join('-')}.slice`), `docker-${id}.scope`].join('/')
}

/** A root Docker daemon with systemd's cgroup driver, which puts a container in system.slice unless given a parent. */
const fakeRootDocker = () => {
  const containers: FakeContainer[] = []

  const run = (args: readonly string[]) => {
    const container = {
      id: String(containers.length + 1).padStart(64, 'a'),
      name: flagValues(args, '--name')[0] ?? '',
      labels: flagValues(args, '--label'),
      cgroupParent: flagValues(args, '--cgroup-parent')[0] ?? 'system.slice'
    }

    containers.push(container)

    return container
  }

  const ps = (args: readonly string[]) => {
    const wanted = flagValues(args, '--filter').flatMap(filter =>
      filter.startsWith('label=') ? [filter.slice('label='.length)] : []
    )

    const shownId = (id: string) => (args.includes('--no-trunc') ? id : id.slice(0, 12))

    return containers
      .flatMap(({ id, name, labels }) =>
        wanted.every(label => labels.some(each => each === label || each.startsWith(`${label}=`)))
          ? [
              (flagValues(args, '--format')[0] ?? '{{.ID}}')
                .replaceAll('{{.ID}}', () => shownId(id))
                .replaceAll('{{.Names}}', () => name)
            ]
          : []
      )
      .join('\n')
  }

  const inspect = (args: readonly string[]) => {
    const format = flagValues(args, '--format')[0] ?? ''

    if (format.includes('.IPAddress')) return '172.30.0.2'

    return containers
      .flatMap(({ id, name, cgroupParent }) =>
        args.some(arg => arg === name || (arg.length >= 12 && id.startsWith(arg)))
          ? [format.replaceAll('{{.Id}}', () => id).replaceAll('{{.HostConfig.CgroupParent}}', () => cgroupParent)]
          : []
      )
      .join('\n')
  }

  const answer = (args: readonly string[]) => {
    switch (args[0]) {
      case 'run':
        return run(args).id
      case 'ps':
        return ps(args)
      case 'inspect':
        return inspect(args)
      case 'port':
        return '127.0.0.1:49153'
      default:
        return ''
    }
  }

  return {
    containers,
    run,
    answering: Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, spawner =>
      ChildProcessSpawner.make(command =>
        spawner.spawn(
          ChildProcess.isStandardCommand(command) && command.command === 'docker'
            ? ChildProcess.make('printf', ['%s\n', answer(command.args.map(String))])
            : command
        )
      )
    )
  }
}

describe('kitman runner start for a Runner with the role deploy', () => {
  const roleless = () =>
    fakeKitman(route => (route === 'POST /v1/runners/runner-1/heartbeat' ? Response.json(personalRunner) : undefined))

  const deployRunner = () =>
    fakeKitman(route =>
      route === 'POST /v1/runners/runner-1/heartbeat'
        ? Response.json({
            ...personalRunner,
            ownership: { kind: 'workspace', teamAccess: 'all' },
            role: 'deploy',
            settings: { ...defaultSettings, sandbox: 'vm' }
          })
        : undefined
    )

  it.effect('looks only for deploys, on a machine with no sandbox, Harness, KVM or herdr-core', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const kitman = deployRunner()
        const rpc = yield* fakeRunnerRpc(undefined)
        const claims: Parameters<RunnerRpcClient['claim']>[0][] = []

        const open: (typeof OpenRunnerRpc)['Service'] = () =>
          Effect.map(rpc.open(), client => ({
            ...client,
            claim: input =>
              Effect.as(
                Effect.sync(() => claims.push(input)),
                {}
              )
          }))

        const untouched = (what: string) => Effect.die(new Error(`a deploy Runner used ${what}`))

        const runner = yield* Effect.forkChild(
          start(kitman.fetch, open, () => Effect.succeed(false)).pipe(
            Effect.provideService(UpdateHerdrCore, () => untouched('herdr-core')),
            Effect.provideService(OpenRunnerEngine, () => untouched('the Engine'))
          )
        )

        for (let seconds = 0; seconds < 90; seconds += 1) {
          yield* settle
          yield* TestClock.adjust('1 second')
        }

        yield* Fiber.interrupt(runner)

        expect(claims.length).toBeGreaterThan(0)
        expect(claims.every(claim => claim.deployOnly === true && claim.capacitySlot === 'deploy-1')).toBe(true)
        const beats = kitman.calls.filter(call => call.route === 'POST /v1/runners/runner-1/heartbeat').slice(1)
        expect(beats.length).toBeGreaterThan(1)

        for (const beat of beats)
          expect(beat.body).toMatchObject({
            problems: [],
            capabilities: {
              harnesses: [],
              deploy: true,
              command: true,
              deployBesideSlots: true,
              unnamedDeployBesideSlots: true,
              deployUnderMemoryPressure: true,
              deployFromRelease: true,
              deploySecrets: true
            }
          })
      })
    )
  )

  it.live('takes the deploys of macOS projects on a Mac with neither srt nor a Harness', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const { platform } = process
        const setPlatform = (value: string) => Effect.sync(() => Object.defineProperty(process, 'platform', { value }))
        yield* Effect.acquireRelease(setPlatform('darwin'), () => setPlatform(platform))
        const kitman = deployRunner()

        yield* failureMessage(start(kitman.fetch, undefined, () => Effect.succeed(false)))

        expect(
          kitman.calls.filter(call => call.route === 'POST /v1/runners/runner-1/heartbeat')[1]?.body
        ).toMatchObject({
          capabilities: { harnesses: [], projectPlatforms: ['macos', 'linux'] }
        })
      })
    )
  )

  const repository = 'https://github.com/acme/platform.git'

  /** The deploy of acme/platform's tag v2, whose script writes `<home>/deployed`; `repository` clones from there. */
  const deployable = (home: string) =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const seed = `${home}/seed`
      const origin = `${home}/origin.git`

      const git = (...args: string[]) =>
        spawner.string(
          ChildProcess.make('git', ['-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test', ...args])
        )

      yield* makeDir(seed)
      yield* makeDir(`${seed}/.kitman`)
      yield* writeText(`${seed}/.kitman/deploy`, `#!/bin/sh\necho "$1" > "${home}/deployed"\n`, { mode: 0o755 })
      yield* writeText(
        `${seed}/kitman.config.ts`,
        "import { defineRepository } from '@kitman-sh/sdk/repository'\n\nexport default defineRepository({ commands: { deploy: '.kitman/deploy' } })\n"
      )
      yield* git('init', '-b', 'main', seed)
      yield* git('-C', seed, 'add', '--all')
      yield* git('-C', seed, 'commit', '-m', 'main')
      yield* git('-C', seed, 'tag', 'v2')
      yield* git('clone', '--bare', seed, origin)
      yield* writeText(`${home}/gitconfig`, `[url "${origin}"]\n\tinsteadOf = ${repository}\n`)
      yield* Effect.acquireRelease(
        Effect.sync(() => vi.stubEnv('GIT_CONFIG_GLOBAL', `${home}/gitconfig`)),
        () => Effect.sync(() => vi.unstubAllEnvs())
      )

      return {
        ...verification('deploy', 'deploy-1'),
        resourceClass: 'exclusive',
        repoBinding: {
          id: 'repo-1',
          provider: 'github',
          host: 'github.com',
          owner: 'acme',
          name: 'platform',
          repositoryUrl: repository,
          defaultTargetBranch: 'main'
        },
        revision: 'origin/main',
        checks: [],
        deploy: { tag: 'v2', runsScript: true }
      } satisfies VerificationWorkUnit
    })

  /** Offers each of `offers`' work in turn once the one before is completed; what the Runner completed each with. */
  const outcomesOf = (
    kitman: ReturnType<typeof fakeKitman>,
    offers: readonly Effect.Effect<WorkUnit, Effect.Error<ReturnType<typeof runEffect>>, CliTestServices>[]
  ) =>
    Effect.gen(function* () {
      const rpc = yield* fakeRunnerRpc(undefined)
      const services = yield* Effect.context<CliTestServices>()
      const completions = yield* Queue.unbounded<Parameters<RunnerRpcClient['complete']>[0]>()
      const ready = yield* Queue.unbounded<WorkUnit>()

      const open: (typeof OpenRunnerRpc)['Service'] = () =>
        Effect.map(rpc.open(), client => ({
          ...client,
          holdConstraints: () => Effect.succeed({ added: [] }),
          createRunFile: () =>
            Effect.fail(new RunnerRpcError({ code: 'invalid_request', message: 'keeps no logs', status: 400 })),
          claim: () => Effect.map(Queue.take(ready), workUnit => ({ workUnit })),
          complete: completion => Effect.asVoid(Queue.offer(completions, completion))
        }))

      const runner = yield* Effect.forkChild(start(kitman.fetch, open, () => Effect.succeed(false)))

      const outcomes = yield* Effect.forEach(offers, offer =>
        Effect.gen(function* () {
          yield* Queue.offer(ready, yield* Effect.provide(offer, services))

          return (yield* Queue.take(completions)).outcome
        })
      )

      yield* Fiber.interrupt(runner)

      return outcomes
    })

  const accept = (action: 'accept' | 'revoke', target = 'production', ...allow: readonly string[]) =>
    runEffect(['runner', 'deploys', action, 'github.com/acme/platform', target, ...allow])

  it.live('runs the deploy its machine accepts on its host, though it is shared and has no sandbox', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const deploy = yield* deployable(home)
        yield* accept('accept')

        const [outcome] = yield* outcomesOf(deployRunner(), [Effect.succeed(deploy)])

        expect(outcome).toMatchObject({ evidence: { deployed: { status: 'deployed' } } })
        expect((yield* readText(`${home}/deployed`)).trim()).toBe('v2')
      })
    )
  )

  it.live('runs nothing for a target its machine did not accept, and reports the refusal', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const deploy = yield* deployable(home)
        yield* accept('accept', 'staging')

        const [outcome] = yield* outcomesOf(deployRunner(), [Effect.succeed(deploy)])

        expect(outcome).toEqual({
          status: 'failed',
          failureSummary:
            'This machine does not accept deploys of github.com/acme/platform to production. To accept them, run `kitman runner deploys accept github.com/acme/platform production` on it.'
        })
        expect(yield* exists(`${home}/deployed`)).toBe(false)
      })
    )
  )

  it.live('runs nothing for the accepted target when the work clones from another address', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const deploy = yield* deployable(home)
        yield* accept('accept')

        const elsewhere = {
          ...deploy,
          repoBinding: { ...deploy.repoBinding, repositoryUrl: `${home}/origin.git` }
        }

        const [outcome] = yield* outcomesOf(deployRunner(), [Effect.succeed(elsewhere)])

        expect(outcome).toMatchObject({
          status: 'failed',
          failureSummary: expect.stringContaining('but this one clones from another address')
        })
        expect(yield* exists(`${home}/deployed`)).toBe(false)
      })
    )
  )

  it.live('runs nothing for the accepted target with a variable or Secret its machine did not accept', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const { deploy: _script, ...work } = yield* deployable(home)
        yield* accept('accept')

        const setting = (id: string, command: Partial<CommandWork>) => ({
          ...work,
          id,
          lease: { ...work.lease, leaseId: `lease-${id}` },
          command: { run: 'deploy', args: ['v2'], ...command }
        })

        const region = { env: { KITMAN_DEPLOY_TARGET: 'production', REGION: 'eu' } }
        const token = { secrets: ['NPM_TOKEN'], secretValues: { NPM_TOKEN: 'npm-value' } }
        let ranBeforeAccepted = true

        const outcomes = yield* outcomesOf(deployRunner(), [
          Effect.succeed(setting('variable', region)),
          Effect.succeed(setting('secret', token)),
          Effect.gen(function* () {
            ranBeforeAccepted = yield* exists(`${home}/deployed`)
            yield* accept('accept', 'production', '--allow', 'REGION')

            return setting('accepted', region)
          })
        ])

        const refusedWithout = (name: string) => ({
          status: 'failed',
          failureSummary: expect.stringContaining(
            `not with ${name} set. To accept that too, run \`kitman runner deploys accept github.com/acme/platform production --allow ${name}\` on it.`
          )
        })

        expect(outcomes).toMatchObject([
          refusedWithout('REGION'),
          refusedWithout('NPM_TOKEN'),
          { evidence: { commanded: { status: 'exited', exitCode: 0 } } }
        ])
        expect(ranBeforeAccepted).toBe(false)
        expect((yield* readText(`${home}/deployed`)).trim()).toBe('v2')
      })
    )
  )

  it.live('says when it starts that Docker makes its user root, wherever its credential was written', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const rootDocker = Effect.provideService(RootDockerSocket, Effect.succeed('/var/run/docker.sock'))
        const warning = 'can reach the Docker socket /var/run/docker.sock, so it is root on this machine'

        yield* failureMessage(start(fakeKitman().fetch)).pipe(rootDocker)
        expect(yield* loggedErrors).not.toContain(warning)

        yield* failureMessage(start(deployRunner().fetch)).pipe(rootDocker)
        expect(yield* loggedErrors).toContain(warning)
      })
    )
  )

  it.live('refuses an agent Step and a check, also once Kitman no longer says it only deploys', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const agentWork = Effect.succeed(agentStep)
        const refused = { status: 'failed', failureSummary: expect.stringContaining('refused an agent Step') }

        expect(
          yield* outcomesOf(deployRunner(), [agentWork, Effect.succeed(verification('check', 'deploy-1'))])
        ).toMatchObject([
          { ...refused, harnessStarted: false },
          { status: 'failed', failureSummary: expect.stringContaining('a check or command that is no deploy') }
        ])

        expect(yield* outcomesOf(roleless(), [agentWork])).toMatchObject([refused])
        expect(yield* exists(`${home}/deployed`)).toBe(false)
      })
    )
  )

  it.live('asks its machine before each deploy, so accepting and revoking need no restart', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const deploy = yield* deployable(home)
        const next = (id: string) => ({ ...deploy, id, lease: { ...deploy.lease, leaseId: `lease-${id}` } })

        const outcomes = yield* outcomesOf(deployRunner(), [
          Effect.succeed(next('one')),
          Effect.as(accept('accept'), next('two')),
          Effect.as(accept('revoke'), next('three'))
        ])

        expect(outcomes).toMatchObject([
          { status: 'failed' },
          { evidence: { deployed: { status: 'deployed' } } },
          { status: 'failed' }
        ])
      })
    )
  )

  it.live('reports the deploys its machine accepts, and no sandbox', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        yield* accept('accept')
        const kitman = deployRunner()

        yield* failureMessage(start(kitman.fetch))

        expect(
          kitman.calls.filter(call => call.route === 'POST /v1/runners/runner-1/heartbeat')[1]?.body
        ).toMatchObject({
          capabilities: {
            acceptedDeploys: [{ host: 'github.com', path: 'acme/platform', target: 'production' }],
            sandboxBackends: []
          }
        })
      })
    )
  )
})

describe('kitman runner start under host memory pressure', () => {
  it.effect('claims a waiting deploy to a target that names it, and nothing else until memory recovers', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const kitman = fakeKitman()
        const rpc = yield* fakeRunnerRpc(undefined)
        const waiting = new Set(['deploy-1', 'unnamed-deploy-1', 'io-1', 'compute-1'])
        const claimed: string[] = []
        let availableGib = 2

        const open: (typeof OpenRunnerRpc)['Service'] = () =>
          Effect.map(rpc.open(), client => ({
            ...client,
            claim: ({ capacitySlot }) =>
              Effect.suspend(() => {
                if (waiting.delete(capacitySlot)) claimed.push(capacitySlot)

                return Effect.never
              })
          }))

        const pressured = () => ({
          ...idleHost(),
          memory: { ...idleHost().memory, availableBytes: availableGib * 1024 ** 3 }
        })

        const runner = yield* Effect.forkChild(
          start(kitman.fetch, open).pipe(Effect.provideService(RunnerHostPressureReader, pressured))
        )

        const advance = (seconds: number, until: () => boolean = () => false) =>
          Effect.gen(function* () {
            for (let second = 0; second < seconds && !until(); second += 1) {
              yield* settle
              yield* TestClock.adjust('1 second')
            }
          })

        yield* advance(60, () => claimed.length > 0)
        yield* advance(30)

        const underPressure = [...claimed]
        const beats = kitman.calls.filter(call => call.route === replicaHeartbeatRoute)

        availableGib = 40
        yield* advance(90, () => waiting.size === 0)
        yield* Fiber.interrupt(runner)

        expect(underPressure).toEqual(['deploy-1'])
        // Kitman holds everything else back from a replica that says so.
        expect(beats.at(-1)?.body).toMatchObject({ healthStatus: 'degraded', drainState: 'draining' })
        expect(claimed.toSorted()).toEqual(['compute-1', 'deploy-1', 'io-1', 'unnamed-deploy-1'])
      })
    )
  )
})

describe('kitman runner start while kitman runner remove asks its question', () => {
  it.effect('claims nothing until the person declines', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const kitman = fakeKitman()
        const rpc = yield* fakeRunnerRpc(undefined)
        let claims = 0

        const open: (typeof OpenRunnerRpc)['Service'] = () =>
          Effect.map(rpc.open(), client => ({
            ...client,
            claim: () => Effect.suspend(() => ((claims += 1), Effect.never))
          }))

        yield* writeRemovalNote('runner-1', { apiUrl, dataDir: '/nowhere', logins: [], deleted: [] })

        const runner = yield* Effect.forkChild(
          start(kitman.fetch, open).pipe(Effect.provideService(RunnerHostPressureReader, idleHost))
        )

        const beats = () => kitman.calls.filter(call => call.route === replicaHeartbeatRoute)

        const advance = (until: () => boolean) =>
          Effect.gen(function* () {
            for (let second = 0; second < 90 && !until(); second += 1) {
              yield* settle
              yield* TestClock.adjust('1 second')
            }
          })

        yield* advance(() => beats().length > 1)

        // By which another Runner's removal knows of it.
        expect(yield* runnerRecord('runner-1')).toMatchObject({ apiUrl, processes: [expect.any(String)] })
        expect(yield* workHeld('runner-1')).toBe(0)

        const whileAsked = { claims, drainState: beats().at(-1)?.body }

        yield* forgetRemoval('runner-1')
        yield* advance(() => claims > 0)
        yield* Fiber.interrupt(runner)

        expect(whileAsked).toEqual({ claims: 0, drainState: expect.objectContaining({ drainState: 'draining' }) })
        expect(claims).toBeGreaterThan(0)
      })
    )
  )
})

describe('kitman runner start under host CPU pressure', () => {
  it.effect('claims resolveRevisions Steps beside its slots while other processes contend for the host CPU', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const kitman = fakeKitman()
        const rpc = yield* fakeRunnerRpc(undefined)
        const claims: Parameters<RunnerRpcClient['claim']>[0][] = []

        const open: (typeof OpenRunnerRpc)['Service'] = () =>
          Effect.map(rpc.open(), client => ({
            ...client,
            claim: input =>
              Effect.andThen(
                Effect.sync(() => claims.push(input)),
                Effect.never
              )
          }))

        const runner = yield* Effect.forkChild(
          start(kitman.fetch, open).pipe(Effect.provideService(RunnerHostPressureReader, cpuContendedByOthers()))
        )

        const resolving = () => claims.filter(claim => claim.resolveOnly === true)

        for (let seconds = 0; seconds < 60 && (claims.length < 5 || resolving().length === 0); seconds += 1) {
          yield* settle
          yield* TestClock.adjust('1 second')
        }

        yield* Fiber.interrupt(runner)

        expect(resolving()).toMatchObject([{ capacitySlot: 'resolve-1' }])
        expect(claims.flatMap(claim => (claim.resolveOnly === true ? [] : [claim.capacitySlot])).toSorted()).toEqual([
          'compute-1',
          'deploy-1',
          'io-1',
          'unnamed-deploy-1'
        ])
      })
    )
  )

  it.effect('still claims a new agent Step while other processes contend for the host CPU', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const kitman = fakeKitman()
        const rpc = yield* fakeRunnerRpc(undefined)
        let claim: Parameters<RunnerRpcClient['claim']>[0] | undefined

        const open: (typeof OpenRunnerRpc)['Service'] = () =>
          Effect.map(rpc.open(), client => ({
            ...client,
            claim: input =>
              Effect.andThen(
                Effect.sync(() => {
                  if (input.pool === 'io' && input.resolveOnly !== true) claim ??= input
                }),
                Effect.never
              )
          }))

        const runner = yield* Effect.forkChild(
          start(kitman.fetch, open).pipe(Effect.provideService(RunnerHostPressureReader, cpuContendedByOthers()))
        )

        // The replica's heartbeats after the one it starts with, which reports it healthy before it reads the host.
        const replicaHeartbeats = () =>
          kitman.calls.filter(call => call.route === replicaHeartbeatRoute && call.body).slice(1)

        const reportsContention = () =>
          kitman.calls.some(
            call =>
              call.route === 'POST /v1/runners/runner-1/heartbeat' &&
              JSON.stringify(call.body).includes('"code":"host_overloaded"')
          )

        for (
          let seconds = 0;
          seconds < 60 && (claim === undefined || replicaHeartbeats().length === 0 || !reportsContention());
          seconds += 1
        ) {
          yield* settle
          yield* TestClock.adjust('1 second')
        }

        yield* Fiber.interrupt(runner)

        expect(claim).toBeDefined()
        expect(claim?.heldOnly).toBeUndefined()

        // Kitman offers a degraded or draining replica no Verification: a contended CPU leaves it healthy and accepting.
        expect(replicaHeartbeats()[0]?.body).toMatchObject({ healthStatus: 'healthy', drainState: 'accepting' })
        expect(kitman.calls.filter(call => call.route === 'POST /v1/runners/runner-1/heartbeat')).toContainEqual(
          expect.objectContaining({
            body: expect.objectContaining({
              problems: expect.arrayContaining([
                expect.objectContaining({
                  code: 'host_overloaded',
                  reading: 'other processes use 100% of the host CPU, CPU PSI some=60.0%',
                  measurement: { cpu: { otherProcessesPercent: 100 }, memory: { availablePercent: 62.5 } }
                })
              ])
            })
          })
        )
      })
    )
  )

  it.effect('holds back checks for CPU other processes use, not for one Docker-backed check at full CPU', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const host = contendedHost()
        const docker = fakeRootDocker()

        yield* writeText(`${home}/cgroup`, host.read('/proc/self/cgroup') ?? '')
        yield* storeRunnerCredential
        const kitman = fakeKitman()
        const rpc = yield* fakeRunnerRpc(undefined)
        const placed = yield* Deferred.make<RunnerContainers>()

        const runner = yield* Effect.forkChild(
          start(kitman.fetch, rpc.open).pipe(
            Effect.provideService(RunnerHostPressureReader, runnerId =>
              readHostPressureSample({ platform: 'linux', read: host.read, runnerId })
            ),
            Effect.provideService(RunnerProcCgroupFile, `${home}/cgroup`),
            Effect.provideService(RunnerMachine, Effect.succeed(scopedMachine())),
            Effect.provideService(RunnerDockerDaemon, {
              kind: 'daemon',
              daemon: { cgroupDriver: 'systemd', cgroupVersion: '2', rootless: false, name: hostname() },
              socket: '/run/docker.sock',
              socketOwner: 0
            }),
            Effect.provideService(RunnerStepContainers, placement =>
              Effect.as(Deferred.succeed(placed, placement), {
                environment: () => Effect.succeed({}),
                checkEnvironment: () => Effect.succeed({}),
                remove: () => Effect.succeed(true)
              })
            ),
            docker.answering
          )
        )

        const { cgroupParent } = yield* Deferred.await(placed)

        const check = yield* dockerCheckDaemon({
          runnerId: 'runner-1',
          replicaId: 'replica-1',
          image: 'docker:dind-rootless',
          registryImage: 'registry:3',
          cgroupParent
        })({ id: 'check-1', network: 'open' }).pipe(docker.answering)

        const checkContainer = docker.containers.find(({ name }) => name === check.container)
        const othersContainer = docker.run(['run', '--name', 'someone-elses'])

        const heartbeatProblems = () =>
          kitman.calls.flatMap(({ route, body }) =>
            route === 'POST /v1/runners/runner-1/heartbeat'
              ? Option.toArray(Schema.decodeUnknownOption(ReportedCodes)(body)).map(({ problems }) =>
                  problems.map(({ code }) => code)
                )
              : []
          )

        const holdsBackChecksFor = (container: FakeContainer) =>
          Effect.gen(function* () {
            const readingsBefore = host.cpuReadings()
            let heartbeatsBefore: number | undefined

            for (let seconds = 0; seconds < 600; seconds += 1) {
              yield* settle
              const heartbeats = heartbeatProblems()

              // The first interval between readings may hold CPU time from before; the next ones are all `container`'s.
              if (host.cpuReadings() >= readingsBefore + 3) heartbeatsBefore ??= heartbeats.length

              // The first heartbeat after them may have been under way already.
              if (heartbeatsBefore !== undefined && heartbeats.length >= heartbeatsBefore + 2)
                return heartbeats.at(-1)?.includes('host_overloaded')

              host.keepBusy(containerCgroup(container))
              yield* TestClock.adjust('1 second')
            }

            return 'no heartbeat after its readings'
          })

        const heldBack = {
          forItsOwnCheck: checkContainer === undefined ? 'no container' : yield* holdsBackChecksFor(checkContainer),
          forOtherProcesses: yield* holdsBackChecksFor(othersContainer)
        }

        yield* Fiber.interrupt(runner)

        expect(heldBack).toEqual({ forItsOwnCheck: false, forOtherProcesses: true })
      })
    )
  )
})

describe('kitman runner start without HOME', () => {
  it.live('starts with KITMAN_HOME and XDG_CONFIG_HOME alone', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const rpc = yield* fakeRunnerRpc(undefined)
        const opened = yield* Deferred.make<void>()

        const runner = yield* Effect.forkChild(
          start(fakeKitman().fetch, () => Effect.andThen(Deferred.succeed(opened, undefined), rpc.open())).pipe(
            onCore(makeFakeHerdrCore()),
            Effect.provideService(ServiceManager, fakeServiceManager('linux').manager),
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromEnvRecord({ XDG_CONFIG_HOME: home, KITMAN_HOME: `${home}/.kitman` })
            )
          )
        )

        yield* Effect.raceFirst(Deferred.await(opened), Fiber.join(runner)).pipe(Effect.timeout('20 seconds'))
        yield* Fiber.interrupt(runner)
        expect(yield* Deferred.isDone(opened)).toBe(true)
      })
    )
  )
})

describe.skipIf(!unixSocketsAllowed)('kitman runner start with an installed Engine', () => {
  it.live('measures the Environments of its installed Engine, whoever made them, and sends Kitman each size', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const engine = `${home}/.kitman/runner/data/engines/runner-1`
        yield* storeRunnerCredential
        yield* makeDir(`${home}/.config/systemd/user`, { recursive: true })
        yield* makeDir(engine, { recursive: true })
        yield* writeText(
          `${home}/.config/systemd/user/kitman-engine-runner-1.service`,
          `[Service]\nWorkingDirectory=${engine}\n`
        )

        const machine = {
          name: 'env-1',
          state: 'running',
          labels: {
            'kitman.runner': 'runner-1',
            'kitman.kind': 'agent',
            'kitman.run': 'run-1',
            'kitman.work-unit': 'unit-1'
          }
        }

        let machines = [machine]

        yield* Effect.acquireRelease(
          Effect.sync(() =>
            createServer(({ url = '' }, response) => {
              response.setHeader('content-type', 'application/json')
              response.end(
                encodeJsonStringSync(
                  url.endsWith('/metrics')
                    ? { state: 'running', cpuMillis: 40, memoryMb: 321 }
                    : url.endsWith('/machines')
                      ? { machines }
                      : machine
                )
              )
            }).listen(`${engine}/engine.sock`)
          ),
          server => Effect.sync(() => server.close())
        )

        const rpc = yield* fakeRunnerRpc(undefined)
        const taken = yield* Deferred.make<Parameters<RunnerRpcClient['reportSizes']>[0]>()

        const taking = () =>
          Effect.map(rpc.open(), client => ({
            ...client,
            reportSizes: (input: Parameters<RunnerRpcClient['reportSizes']>[0]) =>
              Effect.asVoid(Deferred.succeed(taken, input))
          }))

        const runner = yield* Effect.forkChild(
          start(fakeKitman().fetch, taking).pipe(
            onCore(makeFakeHerdrCore()),
            Effect.provideService(ServiceManager, fakeServiceManager('linux').manager)
          )
        )

        const kept = readText(`${home}/.kitman/runner/data/sizes/runner-1.json`).pipe(Effect.orElseSucceed(() => ''))

        const sizes = yield* kept.pipe(
          Effect.repeat({
            until: text => text.includes('"peakMemoryMib":321'),
            schedule: Schedule.spaced('100 millis'),
            times: 400
          })
        )

        machines = []

        const sent = yield* Effect.raceFirst(Deferred.await(taken), Fiber.join(runner)).pipe(
          Effect.timeout('20 seconds')
        )

        yield* Fiber.interrupt(runner)

        expect(sizes).toContain('"environment":"env-1"')
        expect(sizes).toContain('"peakMemoryMib":321')
        expect(sent).toMatchObject({
          sizes: [{ environment: 'env-1', workUnitId: 'unit-1', work: { kind: 'agent' }, peakMemoryMib: 321 }]
        })
      })
    )
  )
})
