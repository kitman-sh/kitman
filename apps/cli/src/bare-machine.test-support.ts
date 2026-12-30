import { EngineRelease } from '@kitman/agent-runtime/environment/engine-release'
import { EnvironmentImageRelease } from '@kitman/agent-runtime/environment/environment-image'
import { kvmDevice, type KvmAccess } from '@kitman/agent-runtime/kvm-host'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import { runEffect, RunnerKvmDevice } from './commands'
import { images } from './environments.test-support'
import { ServiceManager } from './init'
import { apiUrl, fakeKitman } from './pairing.test-support'
import { prependToPath, setPath } from './runner-start.test-support'
import { fakeFetch, runnerRelease, withFetch } from './test-support'

/** Programs every Debian has: no Docker, herdr-core, bubblewrap, git or Bun. */
const programs = ['bash', 'cat', 'env', 'gzip', 'id', 'mkdir', 'readlink', 'rm', 'sh', 'sleep', 'tar', 'uname']

export const bareEnv = { KITMAN_RUNNER_NAME: 'bare', PATH: '/nothing-here' }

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

/** This machine as one with `programs` alone, whose services are `services`; `open` replaces the KVM device's. */
export const bareMachine = <Services extends { readonly manager: (typeof ServiceManager)['Service'] }>(
  home: string,
  services: Services,
  archive: string,
  open: (device: Effect.Effect<KvmAccess>) => Effect.Effect<KvmAccess> = device => device
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const named = `r${SecureRandom.uuidV4Unsafe().slice(0, 5)}`
    const api = fakeKitman(['kp_vm'], runnerRelease(apiUrl, 'v1.2.3', undefined, true, true), named)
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
