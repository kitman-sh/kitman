import { describe, expect, it } from '@effect/vitest'
import { digestSha256 } from '@kitman/core/crypto'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as TestClock from 'effect/testing/TestClock'
import { downloadNeededArchive } from './pinned-archive'

const content = new TextEncoder().encode('the archive')

const url = 'https://releases.test/archive.tar.gz'

/** What a download that gets `answers` one after another gives, and how often it asked. */
const downloaded = (...answers: readonly (() => Response | Promise<Response>)[]) =>
  Effect.gen(function* () {
    let asked = 0

    const fetch = Object.assign(
      () => {
        const answer = answers[Math.min(asked, answers.length - 1)]
        asked += 1

        return Promise.resolve(answer?.() ?? new Response(null, { status: 404 }))
      },
      { preconnect: () => {} }
    )

    const download = yield* downloadNeededArchive({ url, sha256: digestSha256(content, 'hex') }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, fetch),
      Effect.exit,
      Effect.forkChild
    )

    yield* TestClock.adjust('5 minutes')

    return { exit: yield* Fiber.join(download), asked }
  })

const refused = (status: number) => () => new Response(null, { status })

const given = () => new Response(content)

const disconnected = () => Promise.reject(new TypeError('the connection was closed'))

describe('downloadNeededArchive', () => {
  it.effect.each([
    ['403', refused(403)],
    ['429', refused(429)],
    ['503', refused(503)],
    ['no connection', disconnected]
  ] as const)('asks again after %s', ([, refusal]) =>
    Effect.gen(function* () {
      const { exit, asked } = yield* downloaded(refusal, refusal, given)

      expect(Exit.getSuccess(exit)).toMatchObject({ value: content })
      expect(asked).toBe(3)
    })
  )

  it.effect('gives up on a server that keeps refusing, with its last answer', () =>
    Effect.gen(function* () {
      const { exit, asked } = yield* downloaded(refused(403))

      expect(String(exit)).toContain('the server answered 403')
      expect(asked).toBe(5)
    })
  )

  it.effect('does not ask again for an archive that is not there or is another', () =>
    Effect.gen(function* () {
      expect((yield* downloaded(refused(404))).asked).toBe(1)
      expect((yield* downloaded(() => new Response('another archive'))).asked).toBe(1)
    })
  )
})
