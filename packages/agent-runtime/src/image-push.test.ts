import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import type { RegistryPushAccess } from '@kitman/core'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { toIso, wallClockMillis } from '@kitman/core/time'
import { TestFailure } from '@kitman/core/test-failure'
import { Compression } from '@kitman/core/compression'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import { agentStepExecutor } from './agent-step-executor'
import { engineRunningHere, inVm, verifying } from './check-engine.test-support'
import { runCommand } from './command'
import { checkedOrigin, checkedWork, syncWork } from './checked-origin.test-support'
import type { RegistryPush } from './image-push'

const reference = 'secret://registry/images'

const token = 'kitman-planted-push-token-41c7'

const digest = `sha256:${'a'.repeat(64)}`

const access: RegistryPushAccess = {
  host: 'registry.example.test',
  repository: 'acme/app',
  token,
  expiresAt: '2999-01-01T00:00:00.000Z'
}

const platforms = ['linux/amd64']

const shows = 'cat "${DOCKER_CONFIG-/none}/config.json" 2>/dev/null || echo no Docker configuration'

interface Profile {
  readonly commands: {
    readonly [name: string]: string | { readonly command: string; readonly platforms: readonly string[] }
  }
  readonly repositories?: readonly { readonly repository: string; readonly access: string; readonly command: string }[]
  readonly sandbox?: { readonly registry: string }
}

const config = (profile: Profile) => ({
  'kitman.config.ts': `import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository(${encodeUnknownJsonStringSync(profile)})
`
})

const pushing = { commands: { build: { command: shows, platforms }, other: shows }, sandbox: { registry: 'images' } }

/** A Runner whose checks run on this machine, and its image builds in an Environment. */
const runner = (
  given: {
    readonly access?: RegistryPush
    readonly before?: () => Effect.Effect<void>
    readonly runsOutOfMemory?: NonNullable<Parameters<typeof engineRunningHere>[0]>['runsOutOfMemory']
  } = {}
) =>
  Effect.gen(function* () {
    const asked: string[] = []
    const allowed: (readonly string[])[] = []

    const here = yield* engineRunningHere({
      ...(given.runsOutOfMemory === undefined ? undefined : { runsOutOfMemory: given.runsOutOfMemory }),
      before: ({ environment }) =>
        Effect.andThen(
          Effect.sync(() => {
            const network = here.memory.spec(environment)?.network

            if (network !== undefined) allowed.push(network.allowed)
          }),
          given.before?.() ?? Effect.void
        )
    })

    return {
      here,
      asked,
      allowed,
      options: {
        imageBuilds: () => Effect.succeed(inVm(here.engine)),
        registryPush: (work, connection) =>
          Effect.suspend(() => {
            asked.push(connection)

            return given.access?.(work, connection) ?? Effect.succeed(access)
          })
      } satisfies Parameters<typeof verifying>[0]
    }
  })

/** A command of the origin's `main`. */
const commanding = (origin: { readonly url: string; readonly main: string }, run: string) => ({
  ...checkedWork({ url: origin.url, feature: origin.main }, []),
  command: { run }
})

describe.skipIf(process.platform !== 'linux')('a `build` with `platforms`', () => {
  it.live(
    'runs in an Environment whose Docker holds a reference, wherever checks run, and records what it pushed',
    () =>
      Effect.gen(function* () {
        const { here, asked, allowed, options } = yield* runner()
        const origin = yield* checkedOrigin({ main: config(pushing), feature: {} })
        const image = { repository: 'acme/app', tag: 'v1', digest }

        yield* here.memory.push('environment-1', [
          { host: 'registry.example.test:443', ...image },
          { host: 'registry.example.test', ...image },
          { host: 'elsewhere.example.test', ...image }
        ])

        const outcome = yield* verifying(options, commanding(origin, 'build'))

        expect(outcome.evidence?.commanded).toMatchObject({
          status: 'exited',
          exitCode: 0,
          outputTail: `{"auths":{"registry.example.test":{"registrytoken":"${reference}"}}}`,
          images: [{ host: 'registry.example.test', ...image }]
        })
        expect(asked).toEqual(['images'])
        expect(here.memory.secretsGiven[0]).toEqual({
          [reference]: { value: token, hosts: ['registry.example.test:443'], repository: 'acme/app' }
        })
        expect(allowed.at(-1)).toContain('registry.example.test:443')
        expect(encodeUnknownJsonStringSync(here.memory.ran)).not.toContain(token)
        expect(encodeUnknownJsonStringSync(outcome)).not.toContain(token)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('is the only one to get it: no other command, check or `build` without `platforms` does', () =>
    Effect.gen(function* () {
      const { here, asked, allowed, options } = yield* runner()
      const inEnvironments = { ...options, sandbox: inVm(here.engine) }
      const origin = yield* checkedOrigin({ main: config(pushing), feature: {} })

      expect((yield* verifying(inEnvironments, commanding(origin, 'other'))).evidence?.commanded).toMatchObject({
        status: 'exited',
        outputTail: expect.stringContaining('no Docker configuration')
      })

      const checked = yield* verifying(
        {
          ...inEnvironments,
          resolveChecks: () => Effect.succeed({ checks: [{ name: 'build', command: shows }] })
        },
        checkedWork(origin, [])
      )

      expect(checked.evidence?.head.checks).toMatchObject([
        { status: 'passed', outputTail: expect.stringContaining('no Docker configuration') }
      ])

      const plain = yield* checkedOrigin({
        main: config({ ...pushing, commands: { build: shows } }),
        feature: {}
      })

      expect((yield* verifying(inEnvironments, commanding(plain, 'build'))).evidence?.commanded).toMatchObject({
        status: 'exited',
        outputTail: expect.stringContaining('no Docker configuration')
      })
      expect(asked).toEqual([])
      expect(here.memory.secretsGiven.flatMap(Object.keys)).toEqual([])
      expect(allowed.flat()).not.toContain('registry.example.test:443')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('leaves an agent Step of the same Run without it', () =>
    Effect.gen(function* () {
      const { here, asked, options } = yield* runner()
      const fs = yield* FileSystem.FileSystem
      const origin = yield* checkedOrigin({ main: config(pushing), feature: {} })
      yield* verifying(options, commanding(origin, 'build'))
      const given = here.memory.secretsGiven.length

      const { mergeTarget: _, ...step } = syncWork(origin)
      expect(step.runId).toBe(commanding(origin, 'build').runId)
      const seen: string[] = []

      yield* agentStepExecutor({
        rootDir: yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-agent-' }),
        heartbeat: () => Effect.die('it ends before one is due'),
        runAgent: (work, worktree, session) =>
          Effect.gen(function* () {
            seen.push(encodeUnknownJsonStringSync({ work, session }))
            seen.push(
              yield* runCommand('grep', ['-rl', '-e', 'secret://registry', '-e', token, worktree]).pipe(
                Effect.orElseSucceed(() => 'no file')
              )
            )

            return yield* new TestFailure({ message: 'seen' })
          }).pipe(Effect.provide(BunServices.layer))
      })(step).pipe(Effect.provide(Compression.layer), Effect.exit)

      expect(seen).toHaveLength(2)
      expect(seen[0]).not.toContain('secret://registry')
      expect(seen[0]).not.toContain('registry.example.test')
      expect(seen[0]).not.toContain(token)
      expect(seen[1]).toBe('no file')
      expect(asked).toEqual(['images'])
      expect(here.memory.secretsGiven).toHaveLength(given)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('runs in an Environment without a Registry Connection too, with nothing to push with', () =>
    Effect.gen(function* () {
      const { asked, options } = yield* runner()
      const build = { command: `echo "$KITMAN_CHECK_SANDBOX"; ${shows}`, platforms }
      const origin = yield* checkedOrigin({ main: config({ commands: { build } }), feature: {} })

      expect((yield* verifying(options, commanding(origin, 'build'))).evidence?.commanded).toMatchObject({
        outputTail: expect.stringMatching(/^vm\nno Docker configuration/u)
      })
      expect(asked).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('is refused by name on a Runner without `vm`', () =>
    Effect.gen(function* () {
      const { asked, options } = yield* runner()
      const origin = yield* checkedOrigin({ main: config(pushing), feature: {} })

      expect(
        yield* verifying({ ...options, imageBuilds: () => Effect.undefined }, commanding(origin, 'build'))
      ).toMatchObject({ status: 'failed', failureSummary: expect.stringMatching(/`build`.*`vm`/u) })
      expect(asked).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('is refused with the reason a Runner with `vm` can start none now', () =>
    Effect.gen(function* () {
      const { asked, options } = yield* runner()
      const origin = yield* checkedOrigin({ main: config(pushing), feature: {} })
      const imageBuilds = () => Effect.succeed({ noVmNow: 'This machine has no KVM device.' })

      expect(yield* verifying({ ...options, imageBuilds }, commanding(origin, 'build'))).toMatchObject({
        status: 'failed',
        failureSummary: expect.stringMatching(/`build`.*no KVM device/u)
      })
      expect(asked).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('starts with a new token when the first one ran out while its Environment opened', () =>
    Effect.gen(function* () {
      let given = 0

      const { here, options } = yield* runner({
        access: () =>
          Effect.sync(() => {
            given += 1

            return given === 1
              ? { ...access, token: `${token}-1`, expiresAt: toIso(wallClockMillis()) }
              : { ...access, token: `${token}-${given}` }
          })
      })

      const origin = yield* checkedOrigin({ main: config(pushing), feature: {} })
      yield* verifying(options, commanding(origin, 'build'))

      expect(here.memory.secretsGiven[0]?.[reference]?.value).toBe(`${token}-2`)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('gets no token for a Registry Connection that no merge to the default branch named', () =>
    Effect.gen(function* () {
      const { here, asked, options } = yield* runner()
      const { sandbox: _, ...unapproved } = pushing
      const origin = yield* checkedOrigin({ main: config(unapproved), feature: config(pushing) })

      expect(yield* verifying(options, { ...commanding(origin, 'build'), baseline: 'origin/feature' })).toMatchObject({
        status: 'failed',
        failureSummary: expect.stringMatching(/default branch main .*Registry Connection images/u)
      })
      expect(asked).toEqual([])
      expect(here.memory.ran).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('is refused at a commit that is not merged to the default branch, asking for no token', () =>
    Effect.gen(function* () {
      const { here, asked, options } = yield* runner()
      const origin = yield* checkedOrigin({ main: config(pushing), feature: { Dockerfile: 'FROM scratch\n' } })

      expect(yield* verifying(options, { ...commanding(origin, 'build'), revision: origin.feature })).toMatchObject({
        status: 'failed',
        failureSummary: expect.stringMatching(/Registry Connection images only for what the default branch main holds/u)
      })
      expect(asked).toEqual([])
      expect(here.memory.ran).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('is refused with an `env` its Loop program chose, which could have it run other code', () =>
    Effect.gen(function* () {
      const { asked, options } = yield* runner()
      const origin = yield* checkedOrigin({ main: config(pushing), feature: {} })
      const work = commanding(origin, 'build')

      expect(
        yield* verifying(options, { ...work, command: { ...work.command, env: { BASH_ENV: './other' } } })
      ).toMatchObject({ status: 'failed', failureSummary: expect.stringMatching(/may not set BASH_ENV/u) })
      expect(asked).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('runs the command line of the default branch, whatever base the Run was given', () =>
    Effect.gen(function* () {
      const { options } = yield* runner()
      const proposed = { ...pushing, commands: { build: { command: 'echo proposed', platforms } } }
      const approved = { ...pushing, commands: { build: { command: 'echo approved', platforms } } }
      const origin = yield* checkedOrigin({ main: config(approved), feature: config(proposed) })
      const outcome = yield* verifying(options, { ...commanding(origin, 'build'), baseline: 'origin/feature' })

      expect(outcome.evidence?.commanded).toMatchObject({ status: 'exited', lastLine: 'approved' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('has its builder trust Egress for the host that names an image, on Docker Hub too', () =>
    Effect.gen(function* () {
      const { allowed, options } = yield* runner({ access: () => Effect.succeed({ ...access, host: 'docker.io' }) })
      const build = { command: `${shows}; echo; cat "$DOCKER_CONFIG/buildx/buildkitd.default.toml"`, platforms }
      const origin = yield* checkedOrigin({ main: config({ ...pushing, commands: { build } }), feature: {} })
      const outcome = yield* verifying(options, commanding(origin, 'build'))

      expect(outcome.evidence?.commanded).toMatchObject({
        exitCode: 0,
        outputTail: expect.stringMatching(/"https:\/\/index\.docker\.io\/v1\/".*\n\[registry\."docker\.io"\]\n/u)
      })
      expect(allowed.at(-1)).toContain('registry-1.docker.io:443')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('names what it had pushed when it runs past its limit', () =>
    Effect.gen(function* () {
      const { here, options } = yield* runner()
      const build = { command: 'sleep 30', platforms }
      const origin = yield* checkedOrigin({ main: config({ ...pushing, commands: { build } }), feature: {} })

      yield* here.memory.push('environment-1', [
        { host: 'registry.example.test', repository: 'acme/app', tag: 'v1', digest }
      ])

      const work = commanding(origin, 'build')
      const outcome = yield* verifying(options, { ...work, command: { ...work.command, timeoutMillis: 1_000 } })

      expect(outcome).toMatchObject({
        status: 'failed',
        failureSummary: `build did not exit within 1s. It had pushed registry.example.test/acme/app:v1@${digest}`
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  const image = { repository: 'acme/app', tag: 'v1', digest }

  const pushed = [
    { host: 'registry.example.test', ...image },
    { host: 'elsewhere.example.test', ...image }
  ]

  const ranOut = {
    status: 'failed',
    outOfMemory: { work: { kind: 'command' }, images: [{ host: 'registry.example.test', ...image }] }
  }

  it.live('says what it had pushed when its VM had no memory left', () =>
    Effect.gen(function* () {
      const { here, options } = yield* runner({
        runsOutOfMemory: ({ command }) => command.some(word => word.includes('exit 137'))
      })

      const build = { command: 'exit 137', platforms }
      const origin = yield* checkedOrigin({ main: config({ ...pushing, commands: { build } }), feature: {} })
      yield* here.memory.push('environment-1', pushed)

      expect(yield* verifying(options, commanding(origin, 'build'))).toMatchObject(ranOut)
      expect(yield* here.engine.list({})).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('says what it had pushed when the machine ends its VM for memory', () =>
    Effect.gen(function* () {
      const { here, options } = yield* runner()
      const build = { command: 'echo building; sleep 60', platforms }
      const origin = yield* checkedOrigin({ main: config({ ...pushing, commands: { build } }), feature: {} })
      yield* here.memory.push('environment-1', pushed)
      const building = yield* Effect.forkChild(verifying(options, commanding(origin, 'build')))

      while (!here.memory.ran.some(({ command }) => command.includes(build.command))) yield* Effect.sleep('20 millis')
      yield* here.memory.kill('environment-1', 'out_of_memory')

      expect(yield* Fiber.join(building)).toMatchObject(ranOut)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('fails before it starts, naming the Registry Connection, when Kitman gives it no token', () =>
    Effect.gen(function* () {
      const { here, options } = yield* runner({
        access: () => Effect.fail(new TestFailure({ message: 'its registry refused' }))
      })

      const origin = yield* checkedOrigin({ main: config(pushing), feature: {} })

      expect(yield* verifying(options, commanding(origin, 'build'))).toMatchObject({
        status: 'failed',
        failureSummary: expect.stringMatching(/Registry Connection images: its registry refused/u)
      })
      expect(here.memory.ran).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('may not list further repositories, as such a command runs in no Environment yet', () =>
    Effect.gen(function* () {
      const { asked, options } = yield* runner()

      const origin = yield* checkedOrigin({
        main: config({ ...pushing, repositories: [{ repository: 'acme/site', access: 'read', command: 'build' }] }),
        feature: {}
      })

      expect(yield* verifying(options, commanding(origin, 'build'))).toMatchObject({
        status: 'failed',
        failureSummary: expect.stringMatching(/further `repositories`/u)
      })
      expect(asked).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live(
    'gets a new token before its last one expires, and shows none of them',
    () =>
      Effect.gen(function* () {
        let given = 0

        const { here, options } = yield* runner({
          access: () =>
            Effect.sync(() => {
              given += 1

              return { ...access, token: `${token}-${given}`, expiresAt: toIso(wallClockMillis() + 10_000) }
            })
        })

        const build = { command: `echo ${token}-2; sleep 7`, platforms }
        const origin = yield* checkedOrigin({ main: config({ ...pushing, commands: { build } }), feature: {} })
        const outcome = yield* verifying(options, commanding(origin, 'build'))

        expect(here.memory.secretsGiven.map(secrets => secrets[reference]?.value)).toEqual([
          `${token}-1`,
          `${token}-2`,
          undefined
        ])
        expect(encodeUnknownJsonStringSync(outcome)).not.toContain(token)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    30_000
  )
})
