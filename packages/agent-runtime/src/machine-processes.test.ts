import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { machineProcesses, psProcesses } from './machine-processes'

const second = 1000

const minute = 60 * second

const hour = 60 * minute

describe('psProcesses', () => {
  it('reads each pid, age and command line', () => {
    expect(
      psProcesses(
        '      1 5-11:57:45 /sbin/init splash\n  35460    02:03:04 kitman mcp run\n 628972       17:30 kitman verify run\n'
      )
    ).toEqual([
      { pid: 1, ageMillis: 5 * 24 * hour + 11 * hour + 57 * minute + 45 * second, command: '/sbin/init splash' },
      { pid: 35_460, ageMillis: 2 * hour + 3 * minute + 4 * second, command: 'kitman mcp run' },
      { pid: 628_972, ageMillis: 17 * minute + 30 * second, command: 'kitman verify run' }
    ])
  })

  it('reads none of a listing with a row it cannot read', () => {
    expect(psProcesses(' 1 5-11:57:45 /sbin/init\n 2 - kitman verify run\n')).toBeUndefined()
    expect(psProcesses('')).toBeUndefined()
  })
})

const visible = await Effect.runPromise(machineProcesses.pipe(Effect.provide(BunServices.layer)))

describe.skipIf(visible === undefined)('machineProcesses', () => {
  it.live('finds a running process by its whole command line', () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const child = yield* spawner.spawn(ChildProcess.make('sh', ['-c', 'sleep 300; :', 'kitman', 'verify', 'run']))
      const found = (yield* machineProcesses)?.find(({ pid }) => pid === child.pid)

      expect(found?.command).toMatch(/ kitman verify run$/)
      expect(found?.ageMillis).toBeLessThan(minute)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
