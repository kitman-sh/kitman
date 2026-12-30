import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { runCommand } from '@kitman/agent-runtime/command'
import { EngineRelease } from '@kitman/agent-runtime/environment/engine-release'
import { EnvironmentImageRelease } from '@kitman/agent-runtime/environment/environment-image'
import { kvmDevice, type KvmAccess } from '@kitman/agent-runtime/kvm-host'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import { runEffect, RunnerKvmDevice } from './commands'
import { keptEngineArchive } from './engine-downloads.test-support'
import { images, obstacle } from './environments.test-support'
import { ServiceManager } from './init'
import { apiUrl, checksLeft, fakeKitman, nothingLeft, refusedKvm, servicesOf, steps } from './pairing.test-support'
import { makeProcessServiceManager } from './process-service-manager.test-support'
import { prependToPath, setPath } from './runner-start.test-support'
import { cliTest, exists, failureMessage, fakeFetch, logged, runnerRelease, withFetch } from './test-support'

/** Programs every Debian has: no Docker, herdr-core, bubblewrap, git or Bun. */
const programs = ['bash', 'cat', 'env', 'gzip', 'id', 'mkdir', 'readlink', 'rm', 'sh', 'sleep', 'tar', 'uname']

const env = { KITMAN_RUNNER_NAME: 'bare', PATH: '/nothing-here' }

/** Leaves this process and those it starts `programs` alone until the scope closes. */
const withoutOtherPrograms = (home: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* fs.makeDirectory(`${home}/bin`)

    for (const program of programs) yield* fs.symlink(`/usr/bin/${program}`, `${home}/bin/${program}`)

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const before = prependToPath(`${home}/bin`)
        setPath(`${home}/bin`)

        return before
      }),
      before => Effect.sync(() => setPath(before))
    )
  })

/** This machine as one with `programs` alone, whose services run as processes; `open` replaces the KVM device's. */
const bareMachine = (
  home: string,
  archive: string,
  open: (device: Effect.Effect<KvmAccess>) => Effect.Effect<KvmAccess> = device => device
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const named = `r${SecureRandom.uuidV4Unsafe().slice(0, 5)}`
    const api = fakeKitman(['kp_vm'], runnerRelease(apiUrl, 'v1.2.3', undefined, true, true), named)
    const services = yield* makeProcessServiceManager(home)
    const device = yield* kvmDevice
    const { archives } = yield* EngineRelease
    const release = archives[process.arch]?.url
    const hasArchive = yield* fs.exists(archive)
    const download = yield* FetchHttpClient.Fetch
    yield* withoutOtherPrograms(home)

    const fetch = fakeFetch((url, init) => {
      if (url.startsWith(apiUrl)) return api.fetch(url, init)

      return url === release && hasArchive ? new Response(Bun.file(archive)) : download(url, init)
    })

    const kitman = (args: readonly string[]) =>
      runEffect([...args, '--api-url', apiUrl]).pipe(
        withFetch(fetch),
        Effect.provideService(ServiceManager, services.manager),
        // From a registry, as a released kitman takes its own.
        Effect.provideService(EnvironmentImageRelease, images.git),
        Effect.provideService(RunnerKvmDevice, Effect.succeed({ open: open(device.open) }))
      )

    return { api, services, kitman, runnerId: `${named}-1` }
  })

const archive = await Effect.runPromise(keptEngineArchive.pipe(Effect.provide(BunServices.layer)))

describe.skipIf(obstacle !== undefined)('kitman pair --vm on a machine with KVM and nothing else', () => {
  it.live(
    'joins it and passes a first check in an Environment',
    () =>
      cliTest(
        home =>
          Effect.gen(function* () {
            const { api, services, kitman, runnerId } = yield* bareMachine(home, archive)

            yield* kitman(['pair', 'kp_vm', '--vm'])

            expect(yield* logged).toMatch(/First check: passed in \d+\.\d s/u)
            expect(steps(api)).toEqual(['checking_machine', 'installing', 'first_check', 'ready'])

            for (const unit of servicesOf(runnerId)) expect(services.pid(unit)).toBeDefined()

            expect(yield* checksLeft(home)).toEqual(nothingLeft)
          }),
        env
      ),
    600_000
  )

  it.live(
    'leaves nothing of its Engine when the check of KVM fails after a VM ran, and registers nothing',
    () =>
      cliTest(
        home =>
          Effect.gen(function* () {
            const services = yield* Effect.context<BunServices.BunServices>()
            let opened = 0
            let during: Effect.Success<ReturnType<typeof checksLeft>> | undefined

            const machine = yield* bareMachine(home, archive, device =>
              Effect.suspend(() => {
                opened += 1

                if (opened <= 2) return device

                return checksLeft(home).pipe(
                  Effect.tap(found => Effect.sync(() => void (during = found))),
                  Effect.as(refusedKvm),
                  Effect.orDie,
                  Effect.provide(services)
                )
              })
            )

            const { api, kitman } = machine

            expect(yield* failureMessage(kitman(['pair', 'kp_vm', '--vm']))).toContain('no longer can')

            expect(during?.directories).toHaveLength(1)
            expect(during?.processes.length).toBeGreaterThan(0)
            expect(yield* checksLeft(home)).toEqual(nothingLeft)
            expect(yield* exists(`${home}/.kitman`)).toBe(false)
            expect(yield* exists(`${home}/.config/systemd`)).toBe(false)
            expect(yield* runCommand('/usr/bin/ss', ['--unix', '--listening', '--no-header'])).not.toContain(home)
            expect(api.runners).toEqual([])
            expect(steps(api)).toEqual(['checking_machine', 'failed'])
          }),
        env
      ),
    300_000
  )
})
