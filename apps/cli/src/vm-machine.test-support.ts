import { CommandFailed } from '@kitman/agent-runtime/command'
import { Engine } from '@kitman/agent-runtime/environment/engine'
import { EngineRelease, pinnedEngine } from '@kitman/agent-runtime/environment/engine-release'
import { EnvironmentImageRelease } from '@kitman/agent-runtime/environment/environment-image'
import { makeInMemoryEngine } from '@kitman/agent-runtime/environment/in-memory-engine.test-support'
import type { KvmAccess } from '@kitman/agent-runtime/kvm-host'
import * as Effect from 'effect/Effect'
import { identity } from 'effect/Function'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import { runEffect, RunnerKvmDevice } from './commands'
import { archiveOf, archiveServer, engineProgram, sha256 } from './fake-engine-release.test-support'
import { ServiceManager } from './init'
import { apiUrl, fakeKitman, refusedKvm } from './pairing.test-support'
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- a test double, built once for each test
import { makeProcessServiceManager } from './process-service-manager.test-support'
import { OpenRunnerEngine } from './runner-engine'
import { fakeFetch, runnerRelease, withFetch } from './test-support'

/** A machine that starts VMs, whose services run as processes, and what a Kitman whose codes are `codes` says to it. */
export const vmMachine = (
  home: string,
  options: {
    readonly codes?: readonly string[]
    readonly start?: Parameters<typeof engineProgram>[1]
    readonly changedArchive?: boolean
    /** Whether the user may still open the KVM device at the `nth` time, from 1. */
    readonly opens?: (nth: number) => boolean
    /** How the first check exits. */
    readonly check?: () => number
    readonly refusesLinger?: boolean
    /** Whether the service manager never answers `call`. */
    readonly stuckAt?: (call: string) => boolean
    /** Whether Kitman cannot be reached now. */
    readonly unreachable?: () => boolean
    /** The start of the ids of its Runners. */
    readonly named?: string
    /** Once joined, its Runners use the Engine installed beside them, not one in memory. */
    readonly installedEngine?: boolean
  } = {}
) =>
  Effect.gen(function* () {
    // New in each run: the ports of an Engine and Egress come from the Runner's id, and test runs share a machine's.
    const named = options.named ?? `r${SecureRandom.uuidV4Unsafe().slice(0, 5)}`
    const api = fakeKitman(options.codes ?? ['kp_one'], runnerRelease(apiUrl, 'v1.2.3', undefined, true, true), named)
    const services = yield* makeProcessServiceManager(home)

    const archive = yield* archiveOf(
      `${home}/release`,
      pinnedEngine.version,
      engineProgram(pinnedEngine.version, options.start)
    )

    const server = yield* archiveServer(options.changedArchive === true ? new Uint8Array([...archive, 0]) : archive)
    const pinned = { url: server.url, sha256: sha256(archive) }

    const memory = makeInMemoryEngine({
      run: ({ command, print }) =>
        command.at(-1) === 'check.sh'
          ? Effect.as(print('the total is wrong'), { exitCode: options.check?.() ?? 0 })
          : Effect.succeed({ exitCode: 0 })
    })

    const engine = yield* Effect.provide(Effect.service(Engine), memory.layer)
    let opened = 0

    const run = (command: string, args: readonly string[]) => {
      if (options.stuckAt?.([command, ...args].join(' ')) === true) return Effect.never

      return options.refusesLinger === true && args.includes('enable-linger')
        ? Effect.fail(new CommandFailed({ command, reason: 'Access denied' }))
        : services.manager.run(command, args)
    }

    const download = yield* FetchHttpClient.Fetch

    const fetch = fakeFetch((url, init) => {
      if (url.startsWith(server.url)) return download(url, init)

      return options.unreachable?.() === true
        ? Promise.reject(new TypeError('Unable to connect'))
        : api.fetch(url, init)
    })

    const kitman = (args: readonly string[]) =>
      runEffect([...args, '--api-url', apiUrl]).pipe(
        withFetch(fetch),
        Effect.provideService(ServiceManager, { ...services.manager, run }),
        Effect.provideService(EngineRelease, {
          version: pinnedEngine.version,
          archives: { x64: pinned, arm64: pinned }
        }),
        options.installedEngine === true && args[0] !== 'pair'
          ? identity
          : Effect.provideService(OpenRunnerEngine, () => Effect.succeed(engine)),
        Effect.provideService(EnvironmentImageRelease, `registry.test/environment@sha256:${'0'.repeat(64)}`),
        Effect.provideService(
          RunnerKvmDevice,
          Effect.succeed({
            open: Effect.sync((): KvmAccess => {
              opened += 1

              return options.opens?.(opened) === false ? refusedKvm : { kind: 'open' }
            })
          })
        )
      )

    return { api, services, server, memory, engine, kitman, runner1: `${named}-1` }
  })
