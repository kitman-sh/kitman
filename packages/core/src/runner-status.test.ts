import * as Schema from 'effect/Schema'
import { describe, expect, test } from 'vitest'
import { RunnerProjectedStatus } from './projected-status'
import { RunnerProblemCodes, type RunnerProblem } from './runner'
import {
  projectRunnerStatus,
  resolvedRunnerProblems,
  RunnerSummary,
  summarizeRunners,
  type RunnerStatusInput
} from './runner-status'

const now = new Date('2026-12-23T12:00:00.000Z')

const secondsAgo = (seconds: number) => new Date(now.getTime() - seconds * 1000).toISOString()

const minutesAgo = (minutes: number) => secondsAgo(minutes * 60)

const sandboxMissing: RunnerProblem = {
  code: 'sandbox_missing',
  message: 'Docker is not running on this machine.',
  fix: 'Start Docker, then run `kitman runner restart`.',
  startedAt: minutesAgo(10)
}

const overloaded: RunnerProblem = {
  code: 'host_overloaded',
  message: 'Processes outside the Runner contend for the host CPU.',
  fix: 'Stop or lower the competing workloads on the host.',
  reading: 'other processes use 91% of the host CPU, CPU PSI some=31.0%',
  startedAt: minutesAgo(20)
}

const measuredOverload: RunnerProblem = {
  ...overloaded,
  measurement: { cpu: { otherProcessesPercent: 88.6 }, memory: { availablePercent: 41 } }
}

const memoryPressure: RunnerProblem = {
  ...overloaded,
  code: 'memory_pressure',
  measurement: { cpu: { otherProcessesPercent: 12 }, memory: { availablePercent: 4.2 } }
}

const online: RunnerStatusInput = { lastHeartbeatAt: secondsAgo(5), onlineSince: minutesAgo(60), problems: [] }

const project = (runner: Partial<RunnerStatusInput>) => projectRunnerStatus({ ...online, ...runner }, now)

describe("A Runner's projected status", () => {
  test('is online while it heartbeats with no Problem', () => {
    expect(project({})).toEqual({
      entity: 'runner',
      kind: 'online',
      role: 'success',
      word: 'Online',
      since: minutesAgo(60),
      facts: { openProblems: 0 }
    })
  })

  test('is slowed under host pressure alone, with its load from the measurement', () => {
    expect(project({ problems: [measuredOverload] })).toEqual({
      entity: 'runner',
      kind: 'slowed',
      role: 'warning',
      word: 'Slowed',
      reason: 'Other processes use 89% of the CPU',
      since: minutesAgo(20),
      action: { kind: 'see-load' },
      facts: { openProblems: 1, otherProcessesCpuPercent: 89 }
    })
    expect(project({ problems: [memoryPressure] })).toMatchObject({
      kind: 'slowed',
      reason: '4% of the memory is free',
      facts: { openProblems: 1, availableMemoryPercent: 4 }
    })
    expect(project({ problems: [memoryPressure, measuredOverload] }).reason).toBe(
      'Other processes use 89% of the CPU, and 4% of the memory is free'
    )
  })

  test('does not explain memory pressure with a free share that is not low', () => {
    const stalled = { ...memoryPressure, measurement: { memory: { availablePercent: 45 } } }
    const status = project({ problems: [stalled] })

    expect(status).toMatchObject({ kind: 'slowed', reason: 'The host is short of memory' })
    expect(status.facts).toEqual({ openProblems: 1 })
    expect(project({ problems: [stalled, measuredOverload] }).reason).toBe(
      'Other processes use 89% of the CPU, and the host is short of memory'
    )
  })

  test('is slowed because the host is busy when nothing was measured', () => {
    expect(project({ problems: [overloaded] })).toEqual({
      entity: 'runner',
      kind: 'slowed',
      role: 'warning',
      word: 'Slowed',
      reason: 'The host is busy',
      since: minutesAgo(20),
      action: { kind: 'see-load' },
      facts: { openProblems: 1 }
    })
  })

  test('needs attention for a Problem only a person can fix, with or without pressure', () => {
    const attention = {
      entity: 'runner',
      kind: 'needs-attention',
      role: 'attention',
      word: 'Needs attention',
      reason: 'Start Docker, then run `kitman runner restart`.',
      since: minutesAgo(10),
      action: { kind: 'open-runner' }
    }

    expect(project({ problems: [sandboxMissing] })).toEqual({ ...attention, facts: { openProblems: 1 } })
    expect(project({ problems: [measuredOverload, sandboxMissing] })).toEqual({
      ...attention,
      facts: { openProblems: 2 }
    })
  })

  test('gives the fix of the Problem open longest', () => {
    const later: RunnerProblem = {
      ...sandboxMissing,
      code: 'disk_low',
      fix: 'Free some disk.',
      startedAt: minutesAgo(3)
    }

    expect(project({ problems: [later, sandboxMissing] })).toMatchObject({
      reason: sandboxMissing.fix,
      since: minutesAgo(10)
    })
  })

  test('is offline over any open Problem, which its facts count', () => {
    expect(project({ lastHeartbeatAt: minutesAgo(5), problems: [measuredOverload, sandboxMissing] })).toEqual({
      entity: 'runner',
      kind: 'offline',
      role: 'stopped',
      word: 'Offline',
      reason: 'Last seen 5m ago',
      since: minutesAgo(3),
      action: { kind: 'open-runner' },
      facts: { openProblems: 2 }
    })
  })

  test('says how long ago it was last seen in minutes, hours and days', () => {
    const seen = (minutes: number) => project({ lastHeartbeatAt: minutesAgo(minutes) }).reason

    expect([seen(59), seen(60), seen(23 * 60 + 59), seen(24 * 60)]).toEqual([
      'Last seen 59m ago',
      'Last seen 1h ago',
      'Last seen 23h ago',
      'Last seen 1d ago'
    ])
  })

  test('is measured by the staleness setting it is given', () => {
    const quiet = { ...online, lastHeartbeatAt: secondsAgo(200) }

    expect(projectRunnerStatus(quiet, now, 300).kind).toBe('online')
    expect(projectRunnerStatus(quiet, now, 60)).toMatchObject({ kind: 'offline', since: secondsAgo(140) })
  })

  test("drops the Runner's id from the command that fixes it", () => {
    const fix = 'Then run `kitman runner restart 01a183cb-ec44-7117-9e0b-f66bd1116062` here to try again.'

    expect(project({ problems: [{ ...sandboxMissing, fix }] }).reason).toBe(
      'Then run `kitman runner restart` here to try again.'
    )
  })

  test("drops the flag that takes the Runner's id with it, and gives no command that would lack another flag's value", () => {
    const reasonFor = (command: string) =>
      project({ problems: [{ ...sandboxMissing, fix: `Run \`${command}\` here.` }] }).reason

    const id = '01a183cb-ec44-7117-9e0b-f66bd1116062'

    expect(reasonFor(`kitman runner install --runner ${id}`)).toBe('Run `kitman runner install` here.')
    expect(reasonFor(`kitman runner install --runner=${id}`)).toBe('Run `kitman runner install` here.')
    expect(reasonFor(`kitman runner install --workspace ${id}`)).toBe('Open the Runner to see how to fix it.')
  })
})

describe('When a Runner entered its projected kind', () => {
  test('offline: at the last heartbeat plus the staleness setting, or unknown when it never sent one', () => {
    expect(project({ lastHeartbeatAt: '2026-12-23T11:00:00.000Z' }).since).toBe('2026-12-23T11:02:00.000Z')
    expect(projectRunnerStatus({ problems: [] }, now)).toEqual({
      entity: 'runner',
      kind: 'offline',
      role: 'stopped',
      word: 'Offline',
      reason: 'Never seen online',
      since: null,
      action: { kind: 'open-runner' },
      facts: { openProblems: 0 }
    })
  })

  test('back online: at the returning heartbeat, whatever was resolved before', () => {
    expect(project({ onlineSince: minutesAgo(2), problemResolvedAt: minutesAgo(90) })).toMatchObject({
      kind: 'online',
      since: minutesAgo(2)
    })
  })

  test('online: when the last Problem resolves', () => {
    expect(project({ problemResolvedAt: minutesAgo(7) })).toMatchObject({ kind: 'online', since: minutesAgo(7) })
  })

  test('slowed: when pressure opens, or on return when it opened before', () => {
    expect(project({ problems: [overloaded] }).since).toBe(minutesAgo(20))
    expect(project({ problems: [overloaded], onlineSince: minutesAgo(4) }).since).toBe(minutesAgo(4))
  })

  test('slowed: when the person-fixable Problem that masked open pressure resolves', () => {
    expect(
      project({
        problems: [overloaded],
        problemResolvedAt: minutesAgo(6),
        personFixableProblemResolvedAt: minutesAgo(6)
      })
    ).toMatchObject({ kind: 'slowed', since: minutesAgo(6) })
  })

  test('slowed: not when other pressure resolves', () => {
    expect(project({ problems: [overloaded], problemResolvedAt: minutesAgo(6) }).since).toBe(minutesAgo(20))
  })

  test('needs attention: at the return, for a Problem opened while offline', () => {
    expect(project({ problems: [sandboxMissing], onlineSince: minutesAgo(1) })).toMatchObject({
      kind: 'needs-attention',
      since: minutesAgo(1)
    })
  })

  test('unknown for every kind but offline while Kitman recorded no return', () => {
    const unknown = {
      onlineSince: undefined,
      problemResolvedAt: minutesAgo(5),
      personFixableProblemResolvedAt: minutesAgo(5)
    }

    for (const problems of [[], [overloaded], [sandboxMissing]])
      expect(project({ ...unknown, problems }).since).toBeNull()

    expect(project({ ...unknown, lastHeartbeatAt: minutesAgo(5) }).since).toBe(minutesAgo(3))
  })
})

/** Repeatable random numbers from 0 up to 1 (mulberry32). */
const randomFrom = (seed: number) => {
  let state = seed

  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed

    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32
  }
}

describe('The reason of a Runner status', () => {
  test('never holds a UUID, a Runner Problem code or a raw PSI line, whatever the Problems say', () => {
    const random = randomFrom(1101)
    const upTo = (most: number) => Math.floor(random() * (most + 1))

    const pick = <Value>(values: readonly [Value, ...Value[]]) => values[upTo(values.length - 1)] ?? values[0]

    const uuid = () => {
      const id = 'xxxxxxxx-xxxx-7xxx-xxxx-xxxxxxxxxxxx'.replace(/x/gu, () => upTo(15).toString(16))

      return pick([id, id.toUpperCase()])
    }

    const fragment = () =>
      pick<() => string>([
        () => uuid(),
        () => `run \`kitman runner restart ${uuid()}\` here`,
        () => `run \`kitman runner install --runner ${uuid()}\` here`,
        () => pick(RunnerProblemCodes),
        () => `CPU PSI some=${upTo(100)}.0%`,
        () => `PSI some=${upTo(100)}.0% full=${upTo(100)}.0%`,
        () => `some avg10=${upTo(100)}.00 avg60=1.10 avg300=0.02 total=123`,
        () => 'full avg10=0.00',
        () => 'Start Docker',
        () => 'then restart the Runner.'
      ])()

    const text = () => Array.from({ length: 1 + upTo(3) }, fragment).join(pick([' ', '', ': ']))

    const problem = (): RunnerProblem => ({
      code: pick(RunnerProblemCodes),
      message: text(),
      fix: text(),
      reading: text(),
      ...(random() < 0.3
        ? undefined
        : {
            measurement: {
              ...(random() < 0.3 ? undefined : { cpu: { otherProcessesPercent: random() * 100 } }),
              ...(random() < 0.3 ? undefined : { memory: { availablePercent: random() * 100 } })
            }
          }),
      startedAt: minutesAgo(upTo(90))
    })

    const forbidden = [
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/iu,
      new RegExp(RunnerProblemCodes.join('|'), 'iu'),
      /\bPSI\b|(some|full|avg\d+)=\d/iu,
      /--runner\b/u
    ]

    const seen = new Set<string>()

    for (let run = 0; run < 3000; run += 1) {
      const status = project({
        problems: Array.from({ length: upTo(3) }, problem),
        lastHeartbeatAt: secondsAgo(pick([5, 5, 5, upTo(500_000)]))
      })

      seen.add(status.kind)
      expect(Schema.is(RunnerProjectedStatus)(status)).toBe(true)
      expect(status.reason === undefined).toBe(status.kind === 'online')

      for (const pattern of forbidden) expect(status.reason ?? '').not.toMatch(pattern)
    }

    expect(seen.size).toBe(4)
  })
})

describe('Which Runner Problems a report resolves', () => {
  test('tells a Problem a person fixed from host pressure that passed', () => {
    expect(resolvedRunnerProblems([sandboxMissing, overloaded], [overloaded])).toEqual({
      any: true,
      personFixable: true
    })
    expect(resolvedRunnerProblems([sandboxMissing, overloaded], [sandboxMissing])).toEqual({
      any: true,
      personFixable: false
    })
    expect(resolvedRunnerProblems([sandboxMissing], [sandboxMissing, overloaded])).toEqual({
      any: false,
      personFixable: false
    })
  })
})

describe('The summary of the Runners', () => {
  const kinds = (...names: readonly RunnerProjectedStatus['kind'][]) => summarizeRunners(names.map(kind => ({ kind })))

  test('counts each kind and names the slowed Runner', () => {
    const summary = kinds('slowed', 'online')

    expect(summary).toEqual({
      total: 2,
      counts: { online: 1, slowed: 1, needsAttention: 0, offline: 0 },
      word: '1 Runner slowed'
    })
    expect(Schema.is(RunnerSummary)(summary)).toBe(true)
  })

  test('names what most needs a person', () => {
    expect(kinds('online', 'online').word).toBe('All Runners online')
    expect(kinds('slowed', 'slowed', 'online').word).toBe('2 Runners slowed')
    expect(kinds('slowed', 'offline').word).toBe('1 Runner offline')
    expect(kinds('slowed', 'offline', 'needs-attention').word).toBe('1 Runner needs attention')
    expect(kinds('needs-attention', 'needs-attention').word).toBe('2 Runners need attention')
    expect(kinds().word).toBe('No Runners')
  })
})
