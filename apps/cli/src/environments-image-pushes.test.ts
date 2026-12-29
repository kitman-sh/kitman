import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import { egressControl } from '@kitman/agent-runtime/egress/control'
import { startEgress } from '@kitman/agent-runtime/egress/egress'
import { egressFilesIn } from '@kitman/agent-runtime/egress/egress-files'
import { testAuthority } from '@kitman/agent-runtime/egress/signed-for.test-support'
import { machineLookup } from '@kitman/agent-runtime/egress/upstream'
import { Engine, type EngineValue } from '@kitman/agent-runtime/environment/engine'
import { engineLayer } from '@kitman/agent-runtime/environment/engine-http'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { toIso, wallClockMillis } from '@kitman/core/time'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import { verifyingOn } from './checks-in-vm.test-support'
import { checkedWork } from './environment-checks.test-support'
import { EngineFilesUnderTest, kitmanImage, Machines, realEngineTests } from './environments.test-support'
import { registryWithLogin } from './registry-with-login.test-support'
import { freePort } from './user-unit'

const credential = 'kitman-planted-credential-8d27'

const reference = 'secret://registry/images'

/**
 * Runs a repository's `build` as a Runner does whose checks run in `srt`, beside a registry that needs a login. Of each
 * Environment, `held` says which of the login, the push tokens and the reference its files and processes had at its end.
 */
const buildsPushing = Effect.gen(function* () {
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

  const { verify } = yield* verifyingOn(watched, {
    files,
    image: yield* kitmanImage,
    runnerId,
    authorityDirectory
  })

  return {
    registry,
    tokens,
    held,
    /** What the `build` that runs `script` came to. */
    build: (script: string) =>
      Effect.gen(function* () {
        const profile = {
          commands: { build: { command: 'sh build.sh', platforms: ['linux/amd64', 'linux/arm64'] } },
          sandbox: { registry: 'images' }
        }

        const config = `import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository(${encodeUnknownJsonStringSync(profile)})
`

        const origin = yield* checkedOrigin({
          main: { 'kitman.config.ts': config, 'build.sh': script, Dockerfile: 'FROM scratch\nCOPY build.sh /\n' },
          feature: {}
        })

        const outcome = yield* verify(
          { ...checkedWork({ url: origin.url, feature: origin.main }, []), command: { run: 'build' } },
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

        return outcome.evidence?.commanded ?? outcome.failureSummary
      })
  }
})

realEngineTests(it => {
  it.effect(
    'pushes with `docker push` and `buildx --push` to a registry that needs a login, without its credential',
    () =>
      Effect.gen(function* () {
        const { build, held, registry, tokens } = yield* buildsPushing
        const image = `${registry.at}/acme/app`

        const result = yield* build(
          [
            'set -e',
            `docker build --quiet --tag ${image}:docker .`,
            `docker push ${image}:docker`,
            `docker buildx build --push --tag ${image}:buildx .`,
            // A builder in a container sends its own requests, with a trust store of its own.
            'docker buildx create --name apart --driver docker-container --use',
            `docker buildx build --push --platform linux/amd64,linux/arm64 --tag ${image}:apart .`
          ].join('\n')
        )

        expect(result).toMatchObject({ status: 'exited', exitCode: 0 })

        const pushed = ['docker', 'buildx', 'apart'].map(tag => ({
          host: registry.at,
          repository: 'acme/app',
          tag,
          digest: registry.digest(`acme/app:${tag}`)
        }))

        expect(pushed.map(({ digest }) => digest)).not.toContain(undefined)
        expect(result).toMatchObject({ images: expect.arrayContaining(pushed) })
        expect(tokens).toHaveLength(1)
        expect(encodeUnknownJsonStringSync(registry.requests)).not.toContain(reference)
        // Only Kitman logged in.
        expect(registry.requests.filter(({ path }) => path.startsWith('/token'))).toHaveLength(1)
        expect(held).toEqual([{ secrets: [], reference: true }])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 600_000 }
  )

  it.effect(
    'pushes to no other repository, and gets no token of its own for one',
    () =>
      Effect.gen(function* () {
        const { build, registry } = yield* buildsPushing
        const image = `${registry.at}/acme/other`

        const result = yield* build(
          [
            `docker build --quiet --tag ${image}:docker .`,
            `docker push ${image}:docker && exit 9`,
            `docker buildx build --push --tag ${image}:buildx . && exit 9`,
            `curl --silent --header "Authorization: Bearer ${reference}" 'https://${registry.at}/token?scope=repository:acme/other:pull,push'`,
            'exit 7'
          ].join('\n')
        )

        expect(result).toMatchObject({
          status: 'exited',
          exitCode: 7,
          outputTail: expect.stringMatching(/only in pushes to acme\/app and pulls from it, not in acme\/other/u)
        })
        expect(result).not.toHaveProperty('images')
        // Docker asks without a token first.
        expect(
          registry.requests.filter(
            ({ path, authorization }) => authorization !== undefined && path.includes('acme/other')
          )
        ).toEqual([])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 600_000 }
  )
})
