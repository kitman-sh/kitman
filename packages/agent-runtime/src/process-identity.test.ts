import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Predicate from 'effect/Predicate'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { processIdentity, processState, psProcessStart } from './process-identity'

const identityOf = (pid: number) =>
  processIdentity(pid).pipe(Effect.filterOrElse(Predicate.isNotUndefined, () => Effect.die('no process identity')))

describe('processState', () => {
  it.live('tells a running process from the same one once killed', () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const child = yield* spawner.spawn(ChildProcess.make('sleep', ['300']))
      const identity = yield* identityOf(child.pid)

      expect(identity).not.toMatch(/\s/)
      expect(yield* processState(identity)).toBe('running')

      yield* child.kill({ killSignal: 'SIGKILL' })
      expect(yield* processState(identity)).toBe('gone')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('takes a later process with the same pid for another', () =>
    Effect.gen(function* () {
      const identity = yield* identityOf(process.pid)

      expect(yield* processState(identity.replace(/[^/]+$/, '1'))).toBe('gone')
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('cannot tell for another machine, boot or PID namespace, or for what names no process', () =>
    Effect.gen(function* () {
      const identity = yield* identityOf(process.pid)

      expect(yield* processState(identity.replace(/^[^/]+/, 'elsewhere'))).toBe('unknown')
      expect(yield* processState('')).toBe('unknown')
      expect(yield* processState(identity.replace(/\/\d+\//, '/-1/'))).toBe('unknown')
    }).pipe(Effect.provide(BunServices.layer))
  )
})

describe('psProcessStart', () => {
  it('reads the state and start time', () => {
    expect(psProcessStart('Ss+  Mon Dec 21 18:06:39 2026    \n')).toEqual({
      startedAt: 'Mon-Dec-21-18:06:39-2026',
      zombie: false
    })
    expect(psProcessStart('Z    Mon Dec 21 18:06:39 2026\n')?.zombie).toBe(true)
    expect(psProcessStart('')).toBeUndefined()
  })
})
