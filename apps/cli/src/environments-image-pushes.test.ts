import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import * as Effect from 'effect/Effect'
import { buildsPushing, reference } from './builds-pushing.test-support'
import { realEngineTests } from './environments.test-support'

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
