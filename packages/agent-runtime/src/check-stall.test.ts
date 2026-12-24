import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import {
  CheckStalled,
  cgroupCpuTime,
  checkStallFloor,
  makeCheckHistory,
  processTreeCpuTime,
  psCpuSeconds,
  psCpuTable,
  stallWatch
} from './check-stall'

const check = { repository: 'repo-1', name: 'test', command: 'bun run test' }

describe('makeCheckHistory', () => {
  it.effect('bounds a check it has not seen by the floor', () =>
    Effect.gen(function* () {
      expect(yield* makeCheckHistory().stallBound(check)).toEqual(checkStallFloor)
    })
  )

  it.effect("bounds a check by its longest run, of that repository's check alone", () =>
    Effect.gen(function* () {
      const history = makeCheckHistory({ floor: '1 minute' })

      yield* history.ran(check, Duration.minutes(25))
      yield* history.ran(check, Duration.minutes(3))

      expect(yield* history.stallBound(check)).toEqual(Duration.minutes(25))
      expect(yield* history.stallBound({ ...check, repository: 'repo-2' })).toEqual(Duration.minutes(1))
      expect(yield* history.stallBound({ ...check, command: 'bun run test:unit' })).toEqual(Duration.minutes(1))
    })
  )

  it.effect('never bounds a check below the floor', () =>
    Effect.gen(function* () {
      const history = makeCheckHistory({ floor: '10 minutes' })

      yield* history.ran(check, Duration.seconds(5))

      expect(yield* history.stallBound(check)).toEqual(Duration.minutes(10))
    })
  )
})

describe('CheckStalled', () => {
  it('names the check and calls it an infrastructure failure without promising a retry', () => {
    const message = new CheckStalled({ check: 'test', after: Duration.minutes(10) }).message

    expect(message).toContain('test made no progress')
    expect(message).toContain('infrastructure failure')
    expect(message).not.toContain('again')
  })
})

describe.runIf(process.platform === 'linux')('processTreeCpuTime', () => {
  it.live('counts the CPU time of a descendant', () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

      const handle = yield* spawner.spawn(
        ChildProcess.make('sh', [
          '-c',
          String.raw`sh -c "i=0; while [ \$i -lt 200000 ]; do i=\$((i+1)); done; sleep 30"`
        ])
      )

      yield* Effect.sleep('1500 millis')

      expect(yield* processTreeCpuTime(handle.pid)).toBeGreaterThan(0)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('reads nothing for a process that has gone', () =>
    Effect.gen(function* () {
      expect(yield* processTreeCpuTime(2 ** 30)).toBeUndefined()
    }).pipe(Effect.provide(BunServices.layer))
  )

  it('reads the CPU time of its own cgroup', () => {
    expect(cgroupCpuTime(process.pid)).toBeGreaterThan(0)
    expect(cgroupCpuTime(2 ** 30)).toBeUndefined()
  })
})

describe('psCpuTable', () => {
  it('reads each CPU time ps gives, in seconds', () => {
    expect([
      psCpuSeconds('0:00.50'),
      psCpuSeconds('12:03.25'),
      psCpuSeconds('1:00:00'),
      psCpuSeconds('2-00:00:01')
    ]).toEqual([0.5, 723.25, 3600, 172_801])
  })

  it('reads the parent and CPU time of each process', () => {
    expect([...psCpuTable('    1     0   0:01.00\n   42     1  1:02.50\n\n')]).toEqual([
      [1, { ppid: 0, used: 1 }],
      [42, { ppid: 1, used: 62.5 }]
    ])
  })
})

describe('stallWatch', () => {
  it.effect(
    "adds the CPU time a command's work uses outside its processes, and reads none while either cannot be read",
    () =>
      Effect.gen(function* () {
        const watch = stallWatch({ after: '1 minute', outsideCpuTime: Effect.succeed(5) }, pid => Effect.succeed(pid))
        const unread = stallWatch({ after: '1 minute', outsideCpuTime: Effect.undefined }, pid => Effect.succeed(pid))

        expect(yield* watch.cpuTime(3)).toBe(8)
        expect(yield* unread.cpuTime(3)).toBeUndefined()
      })
  )
})
