import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as TestClock from 'effect/testing/TestClock'
import { kitmanTestImage } from './check-engine.test-support'
import { probeDockerBuild } from './docker-build-probe'
import { type CommandExit, Engine, EngineRefused, type EngineValue } from './environment/engine'
import { type InMemoryCommand, makeInMemoryEngine } from './environment/in-memory-engine.test-support'

/** What a probe finds where `docker` does as `run` says, and the Environments it leaves. */
const probing = (
  run: (command: InMemoryCommand) => Effect.Effect<CommandExit>,
  changed: (engine: EngineValue) => Partial<EngineValue> = () => ({}),
  processor = 'x64'
) =>
  Effect.gen(function* () {
    const memory = makeInMemoryEngine({ run })
    const inMemory = yield* Effect.provide(Effect.service(Engine), memory.layer)
    const engine = { ...inMemory, ...changed(inMemory) }

    const probe = yield* Effect.forkChild(
      probeDockerBuild({ engine, runnerId: 'runner-1', image: kitmanTestImage, processor }),
      { startImmediately: true }
    )

    yield* TestClock.adjust('1 hour')

    return { found: yield* Fiber.join(probe), ran: memory.ran, left: yield* inMemory.list({}) }
  })

const exits = (exitCode: number) => () => Effect.succeed({ exitCode })

describe('a test Docker build in an Environment', () => {
  it.effect('finds the architecture of its machine, as Docker names it, and leaves no Environment', () =>
    Effect.gen(function* () {
      const onIntel = yield* probing(exits(0))
      const onArm = yield* probing(exits(0), undefined, 'arm64')

      expect(onIntel.found).toEqual({ architecture: 'amd64' })
      expect(onArm.found).toEqual({ architecture: 'arm64' })
      expect(onIntel.ran).toMatchObject([{ command: ['sh', '-c', expect.stringContaining('docker build')] }])
      expect(onIntel.left).toEqual([])
    })
  )

  it.effect('says how a build that fails ended, with the end of what it wrote', () =>
    Effect.gen(function* () {
      const { found, left } = yield* probing(({ print }) =>
        Effect.as(print(`${'x'.repeat(5_000)}\nCannot connect to the Docker daemon\n`), { exitCode: 1 })
      )

      expect(found).toEqual({
        unavailable: expect.stringMatching(/ended with exit code 1: x+\nCannot connect to the Docker daemon$/u)
      })
      expect('unavailable' in found && found.unavailable.length).toBeLessThanOrEqual(500)
      expect(left).toEqual([])
    })
  )

  it.effect('says why an Environment did not start, or that its build took too long, and leaves none', () =>
    Effect.gen(function* () {
      const refused = yield* probing(exits(0), () => ({
        start: () => Effect.fail(new EngineRefused({ operation: 'start an Environment', reason: 'no room' }))
      }))

      const hung = yield* probing(() => Effect.never)

      expect(refused.found).toEqual({ unavailable: expect.stringContaining('no room') })
      expect(hung.found).toEqual({ unavailable: expect.stringContaining('the test build took too long') })
      expect([...refused.left, ...hung.left]).toEqual([])
    })
  )

  it.effect('starts nothing on a processor Kitman builds no images for', () =>
    Effect.gen(function* () {
      const { found, ran } = yield* probing(exits(0), undefined, 'riscv64')

      expect(found).toEqual({ unavailable: 'Kitman builds no images on a riscv64 processor.' })
      expect(ran).toEqual([])
    })
  )
})
