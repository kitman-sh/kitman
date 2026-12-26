import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as TestClock from 'effect/testing/TestClock'
import { drainServer } from './server-drain'

describe('drainServer', () => {
  it.effect('closes the server once its requests finish, without waiting for its websockets', () =>
    Effect.gen(function* () {
      const stops: (boolean | undefined)[] = []

      // Bun's graceful stop also waits for open websockets: it never settles here.
      const server = {
        pendingRequests: 2,
        stop: (force?: boolean) => {
          stops.push(force)

          return force === true ? Promise.resolve() : Promise.withResolvers<void>().promise
        }
      }

      const drain = yield* Effect.forkChild(drainServer(server, '5 seconds'))

      yield* TestClock.adjust('100 millis')
      expect(stops).toEqual([undefined])

      server.pendingRequests = 0
      yield* TestClock.adjust('20 millis')
      yield* Fiber.join(drain)

      expect(stops).toEqual([undefined, true])
    })
  )

  it.effect('closes the server at the timeout when a request does not finish', () =>
    Effect.gen(function* () {
      const stops: (boolean | undefined)[] = []

      const server = {
        pendingRequests: 1,
        stop: (force?: boolean) => {
          stops.push(force)

          return Promise.resolve()
        }
      }

      const drain = yield* Effect.forkChild(drainServer(server, '5 seconds'))

      yield* TestClock.adjust('4 seconds')
      expect(stops).toEqual([undefined])

      yield* TestClock.adjust('1 second')
      yield* Fiber.join(drain)

      expect(stops).toEqual([undefined, true])
    })
  )

  it.effect('closes active WebSockets cleanly before forcing server shutdown', () =>
    Effect.gen(function* () {
      const events: string[] = []

      const server = {
        pendingRequests: 0,
        stop: (force?: boolean) => {
          events.push(force === true ? 'stop:force' : 'stop:graceful')

          return Promise.resolve()
        }
      }

      const drain = yield* Effect.forkChild(
        drainServer(server, '5 seconds', () => {
          events.push('ws:close:1001')
        })
      )

      yield* TestClock.adjust('20 millis')
      yield* Fiber.join(drain)

      expect(events).toEqual(['stop:graceful', 'ws:close:1001', 'stop:force'])
    })
  )
})
