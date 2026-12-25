import * as BunServices from '@effect/platform-bun/BunServices'
import { expect, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { readDeclaredProfile } from './repository-config-evaluator'

const sdk = "import { defineRepository } from '@kitman-sh/sdk/repository'\n"

const readAt = (files: Readonly<Record<string, string>>, pathPrefix = '') =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const checkout = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-config-evaluator-' })

    for (const [name, content] of Object.entries(files)) {
      yield* fs.makeDirectory(path.dirname(path.join(checkout, name)), { recursive: true })
      yield* fs.writeFileString(path.join(checkout, name), content)
    }

    return yield* readDeclaredProfile(checkout, pathPrefix)
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer))

test('reads what a config declares as a Runner normalizes it', () =>
  Effect.gen(function* () {
    const config = `${sdk}
export default defineRepository({
  checks: { lint: 'bun run lint', test: { command: 'bun test', changedCommand: 'bun test --changed', paths: ['src/**'] } },
  commands: { deploy: './deploy' },
  constraints: ['  Keep it short  '],
  network: ['Registry.Example.com'],
  sandbox: { services: [{ kind: 'postgres', checks: ['test'] }] }
})`

    expect(yield* readAt({ 'kitman.config.ts': config })).toEqual({
      file: 'kitman.config.ts',
      declared: {
        checks: [{ name: 'lint' }, { name: 'test', changedCommand: 'bun test --changed', paths: ['src/**'] }],
        commands: ['deploy'],
        constraints: ['Keep it short'],
        network: ['registry.example.com'],
        postgresChecks: ['test']
      }
    })
  }).pipe(Effect.runPromise))

test('takes a config that only mentions defineKit, and one that re-exports its default', () =>
  Effect.gen(function* () {
    const mentions = `${sdk}// Unlike a Kit's defineKit, this describes the repository.\nexport default defineRepository({ checks: { a: 'a' } })`

    expect(yield* readAt({ 'kitman.config.ts': mentions })).toMatchObject({ declared: { checks: [{ name: 'a' }] } })
    expect(
      yield* readAt({
        'kitman.config.ts': "export { default } from './config/repository'",
        'config/repository.ts': `${sdk}export default defineRepository({ checks: { b: 'b' } })`
      })
    ).toMatchObject({ file: 'kitman.config.ts', declared: { checks: [{ name: 'b' }] } })
  }).pipe(Effect.runPromise))

test("passes over a Kit's config for the repository's above it, and finds none without one", () =>
  Effect.gen(function* () {
    const kit = "import { defineKit } from '@kitman-sh/sdk/loop'\nexport default defineKit({})"

    const files = {
      'kits/own/kitman.config.ts': kit,
      'kitman.config.ts': `${sdk}export default defineRepository({ checks: { root: 'root' } })`
    }

    expect(yield* readAt(files, 'kits/own')).toMatchObject({
      file: 'kitman.config.ts',
      declared: { checks: [{ name: 'root' }] }
    })
    expect(yield* readAt({ 'kits/own/kitman.config.ts': kit }, 'kits/own')).toBeUndefined()
  }).pipe(Effect.runPromise))

test.each([
  ['a syntax error', 'export default {'],
  ['a misspelled import', "import { defineRepo } from '@kitman-sh/sdk/repository'\nexport default defineRepo({})"],
  ['an unknown key', 'export default { gate: true }']
])('reports a config with %s as invalid', (_, source) =>
  Effect.gen(function* () {
    expect(yield* readAt({ 'kitman.config.ts': source })).toEqual({
      file: 'kitman.config.ts',
      invalid: expect.any(String)
    })
  }).pipe(Effect.runPromise)
)
