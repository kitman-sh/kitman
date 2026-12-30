import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import { egressControl } from '@kitman/agent-runtime/egress/control'
import { startEgress } from '@kitman/agent-runtime/egress/egress'
import { egressFilesIn } from '@kitman/agent-runtime/egress/egress-files'
import { testAuthority } from '@kitman/agent-runtime/egress/signed-for.test-support'
import { probeDockerBuild } from '@kitman/agent-runtime/docker-build-probe'
import { machineLookup } from '@kitman/agent-runtime/egress/upstream'
import { Engine, type EngineValue } from '@kitman/agent-runtime/environment/engine'
import { engineLayer } from '@kitman/agent-runtime/environment/engine-http'
import type { CommandWork } from '@kitman/core/work-unit'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { toIso, wallClockMillis } from '@kitman/core/time'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import { verifyingOn } from './checks-in-vm.test-support'
import { checkedWork } from './environment-checks.test-support'
import { EngineFilesUnderTest, kitmanImage, Machines } from './environments.test-support'
import { registryWithLogin } from './registry-with-login.test-support'
import { freePort } from './user-unit'

const credential = 'kitman-planted-credential-8d27'

export const reference = 'secret://registry/images'

/**
 * Runs a repository's `build` as a Runner does whose checks run in `srt`, beside a registry that needs a login. Of each
 * Environment, `held` says which of the login, the push tokens and the reference its files and processes had at its end.
 */
export const buildsPushing = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const files = yield* EngineFilesUnderTest
  const machines = yield* Machines
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kegr-' })
  const runnerId = `runner-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`
  const authorityDirectory = `${directory}/authority`
  const registryAuthority = testAuthority('Authority of the registry')

  const registry = yield* registryWithLogin({
    host: 'registry.test',
    authority: registryAuthority,
    login: { username: 'deployer', credential }
  })

  const egressFiles = egressFilesIn(`${directory}/egress`)
  yield* fs.makeDirectory(egressFiles.directory)

  yield* startEgress({
    files: egressFiles,
    port: yield* freePort(`egress-${runnerId}`),
    authorities: authorityDirectory,
    upstreamCA: registryAuthority.certPem,
    lookup: host => (host === 'registry.test' ? Effect.succeed(['127.0.0.1']) : machineLookup(host)),
    // The registry listens on this machine's loopback, which Egress otherwise never reaches.
    addressGuard: { allowedDomains: ['127.0.0.1'] },
    report: () => Effect.void
  })

  const engine = Context.get(yield* Layer.build(engineLayer(files.socket, egressControl(egressFiles.socket))), Engine)
  const tokens: string[] = []
  const held: { readonly secrets: readonly string[]; readonly reference: boolean }[] = []

  const holds = (environment: string, text: string) =>
    machines
      .shell(
        environment,
        `if grep -rqsF --exclude-dir=proc --exclude-dir=sys --devices=skip -e '${text}' / ||
  cat /proc/[0-9]*/environ 2>/dev/null | grep -qaF -e '${text}'; then echo held; fi`,
        '0'
      )
      .pipe(
        Effect.map(said => said !== ''),
        Effect.orDie
      )

  const watched: EngineValue = {
    ...engine,
    remove: environment =>
      Effect.gen(function* () {
        const secrets = [credential, btoa(`deployer:${credential}`), ...tokens]

        held.push({
          secrets: yield* Effect.filter(secrets, secret => holds(environment, secret)),
          reference: yield* holds(environment, reference)
        })
        yield* engine.remove(environment)
      })
  }

  const environmentImage = yield* kitmanImage

  const { verify } = yield* verifyingOn(watched, {
    files,
    image: environmentImage,
    runnerId,
    authorityDirectory
  })

  /**
   * A repository whose `build` runs `script` for either platform, at `commit`. The default branch has since `movedOn` to
   * a `build` that fails.
   */
  const building = (script: string, options: { readonly movedOn?: true } = {}) =>
    Effect.gen(function* () {
      const config = (command: string) => {
        const profile = {
          commands: { build: { command, platforms: ['linux/amd64', 'linux/arm64'] } },
          sandbox: { registry: 'images' }
        }

        return `import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository(${encodeUnknownJsonStringSync(profile)})
`
      }

      const origin = yield* checkedOrigin({
        main: {
          'kitman.config.ts': config('sh build.sh'),
          'build.sh': script,
          Dockerfile: 'FROM scratch\nCOPY build.sh /\n'
        },
        feature: {}
      })

      if (options.movedOn === true) {
        yield* origin.git('checkout', '--quiet', 'main')
        yield* origin.write({ 'kitman.config.ts': config('exit 9') })
        yield* origin.git('commit', '--quiet', '--all', '-m', 'later')
      }

      return {
        commit: origin.main,
        /** What running `command` at the commit came to. */
        run: (command: CommandWork) =>
          verify(
            { ...checkedWork({ url: origin.url, feature: origin.main }, []), command },
            {
              in: 'srt',
              imageBuildsInVm: true,
              registryPush: () =>
                Effect.map(registry.pushToken('acme/app'), token => {
                  tokens.push(token)

                  return {
                    host: registry.at,
                    repository: 'acme/app',
                    token,
                    expiresAt: toIso(wallClockMillis() + 300_000)
                  }
                })
            }
          )
      }
    })

  return {
    registry,
    tokens,
    held,
    /** What a Runner on this machine finds of Docker as it starts. */
    probe: probeDockerBuild({ engine, runnerId, image: environmentImage, processor: process.arch }),
    building,
    /** What the `build` that runs `script` came to. */
    build: (script: string) =>
      Effect.gen(function* () {
        const outcome = yield* (yield* building(script)).run({ run: 'build' })

        return outcome.evidence?.commanded ?? outcome.failureSummary
      })
  }
})
