import * as BunServices from '@effect/platform-bun/BunServices'
import { generateCa } from '@anthropic-ai/sandbox-runtime/dist/sandbox/mitm-ca.js'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { engineRunningHere, inVm, verifying } from './check-engine.test-support'
import { checkedOrigin, checkedWork } from './checked-origin.test-support'
import { runnerAuthority } from './runner-authority'

const directoryForAuthority = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem

  return `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-authority-' })}/authorities/runner-1`
})

/** Has `directory` hold an authority with `daysLeft`, and gives its certificate. */
const plantAuthority = (directory: string, daysLeft: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { certPem, keyPem } = generateCa({ validityDays: daysLeft })
    yield* fs.makeDirectory(directory, { recursive: true })
    yield* fs.writeFileString(`${directory}/1.pem`, `${certPem.trim()}\n${keyPem}`)

    return `${certPem.trim()}\n`
  })

describe("a Runner's certificate authority", () => {
  it.live('is made once, with a key only its user reads, by however many ask at the same time', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* directoryForAuthority

      const [first, ...others] = yield* Effect.all(
        Array.from({ length: 4 }, () => runnerAuthority(directory)),
        { concurrency: 'unbounded' }
      )

      if (first === undefined) return yield* Effect.die('no authority was made')
      expect(first.certificate).toMatch(/^-----BEGIN CERTIFICATE-----/u)
      expect(first.certificate).not.toContain('PRIVATE KEY')
      expect(first.key).toMatch(/^-----BEGIN RSA PRIVATE KEY-----/u)
      expect([...others, yield* runnerAuthority(directory)]).toEqual(Array.from({ length: 4 }, () => first))

      expect(yield* fs.readDirectory(directory)).toEqual(['1.pem'])
      expect(((yield* fs.stat(directory)).mode & 0o777).toString(8)).toBe('700')
      expect(((yield* fs.stat(`${directory}/1.pem`)).mode & 0o777).toString(8)).toBe('600')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('is made anew when what is kept is damaged', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* directoryForAuthority
      yield* fs.makeDirectory(directory, { recursive: true })
      yield* fs.writeFileString(`${directory}/1.pem`, generateCa({}).certPem)

      expect((yield* runnerAuthority(directory)).key).toMatch(/^-----BEGIN RSA PRIVATE KEY-----/u)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('is renewed at 30 days left, for the next Environment to trust', () =>
    Effect.gen(function* () {
      const directory = yield* directoryForAuthority
      const here = yield* engineRunningHere()

      const sandbox = inVm(here.engine, undefined, {
        certificate: Effect.map(runnerAuthority(directory), ({ certificate }) => certificate)
      })

      const checks = [{ name: 'test', command: 'true' }]
      const work = checkedWork(yield* checkedOrigin({ main: {}, feature: {} }), checks)

      const trustedByNext = Effect.gen(function* () {
        const before = here.memory.trusted.size
        yield* verifying({ sandbox, resolveChecks: () => Effect.succeed({ checks }) }, work)

        return [...here.memory.trusted.values()].slice(before)
      })

      const early = yield* plantAuthority(directory, 31)
      expect(yield* trustedByNext).toEqual([early])

      const late = yield* plantAuthority(directory, 30)
      const [renewed] = yield* trustedByNext
      expect(renewed).toMatch(/^-----BEGIN CERTIFICATE-----/u)
      expect(renewed).not.toBe(late)
      expect(yield* trustedByNext).toEqual([renewed])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
