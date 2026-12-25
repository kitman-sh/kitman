import { describe, expect, test } from 'vitest'
import { roomPlan, type RoomBackend, type RoomOccupant, type RoomPlanInput, type RoomQueued } from './room-plan'
import { sizeInTurn } from './runner-size'

const now = Date.UTC(2026, 11, 25, 12)

const minute = 60_000

const minutesAgo = (minutes: number) => new Date(now - minutes * minute)

const size = (gib: number, cores: number, minutes: number) => ({
  memoryMib: gib * 1024,
  cores,
  durationMillis: minutes * minute
})

type Claimed = Extract<RoomQueued, { readonly rank: unknown }>

type Fields = Partial<Omit<Claimed, 'id' | 'work' | 'expected'>>

/** Places in the queue follow the order the work was queued in, given here in minutes ago. */
const claimed = (
  id: string,
  queuedMinutesAgo: number,
  work: Claimed['work'],
  expected: Claimed['expected'],
  fields: Fields = {}
): Claimed => ({
  id,
  rank: 'new',
  priority: 3,
  urgency: 3,
  rootRunCreatedAt: minutesAgo(queuedMinutesAgo),
  createdAt: minutesAgo(queuedMinutesAgo),
  backend: 'vm',
  work,
  expected,
  ...fields
})

const command = (id: string, queuedMinutesAgo: number, expected: Claimed['expected'], fields?: Fields) =>
  claimed(id, queuedMinutesAgo, { kind: 'command' }, expected, fields)

const verification = (
  id: string,
  queuedMinutesAgo: number,
  expected: Claimed['expected'],
  { runId = `run-of-${id}`, ...fields }: Fields & { runId?: string } = {}
) => claimed(id, queuedMinutesAgo, { kind: 'verification', runId }, expected, fields)

const checkOf = (gib: number, cores: number, backend: RoomBackend = 'vm') => ({
  backend,
  expected: { memoryMib: gib * 1024, cores }
})

const agent = (
  id: string,
  queuedMinutesAgo: number,
  expected: Claimed['expected'],
  {
    largestVerification,
    usageLeft = [true],
    ...fields
  }: Fields & { largestVerification?: ReturnType<typeof checkOf>; usageLeft?: readonly boolean[] } = {}
) =>
  claimed(
    id,
    queuedMinutesAgo,
    {
      kind: 'agent',
      choices: usageLeft.map(left => ({ harness: 'claude', usageLeft: left })),
      ...(largestVerification === undefined ? undefined : { largestVerification })
    },
    expected,
    fields
  )

type Running = Extract<RoomOccupant, { readonly state: 'running' }>

const running = (
  id: string,
  expected: Running['expected'],
  minutes = 0,
  fields: Partial<Omit<Running, 'id' | 'expected' | 'runningForMillis'>> = {}
): Running => ({
  id,
  state: 'running',
  backend: 'vm',
  work: { kind: 'command' },
  expected,
  runningForMillis: minutes * minute,
  ...fields
})

/** Its Run is the one of a `verification` with the id `check`, unless it is given another. */
const runningAgent = (
  id: string,
  expected: Running['expected'],
  largestVerification: ReturnType<typeof checkOf>,
  { minutes = 0, runId = 'run-of-check' }: { minutes?: number; runId?: string } = {}
) => running(id, expected, minutes, { work: { kind: 'agent', runId, largestVerification } })

const plan = (
  queue: readonly RoomQueued[],
  occupants: readonly RoomOccupant[] = [],
  {
    gib = 16,
    cores = 8,
    processorFactor = 1,
    turn
  }: Partial<RoomPlanInput['mayUse']> & {
    readonly gib?: number
    readonly turn?: RoomPlanInput['turn']
  } = {}
) =>
  roomPlan({
    queue,
    occupants,
    mayUse: { memoryMib: gib * 1024, cores, processorFactor },
    ...(turn === undefined ? undefined : { turn })
  })

const started = (...args: Parameters<typeof plan>) => plan(...args).starts.map(({ id }) => id)

const waiting = (...args: Parameters<typeof plan>) =>
  Object.fromEntries(plan(...args).waits.map(({ id, reason }) => [id, reason]))

describe('the room plan', () => {
  describe('lets small work pass a big job only when the big job starts no later', () => {
    // 10 of 16 GiB run for 30 more minutes, so the big job's 12 GiB fit then, with 4 GiB beside them.
    const occupied = [running('now', size(10, 1, 40), 10)]
    const big = command('big', 9, size(12, 1, 60))

    test('starts what is expected to end in time', () => {
      const queue = [big, command('in-time', 8, size(6, 1, 30)), command('too-long', 7, size(6, 1, 31))]

      expect(started(queue, occupied)).toEqual(['in-time'])
      expect(waiting(queue, occupied)).toEqual({ big: 'memory', 'too-long': 'memory' })
    })

    test('starts long work that still fits beside the big job then', () => {
      expect(started([big, command('beside', 8, size(4, 1, 600))], occupied)).toEqual(['beside'])
      expect(started([big, command('beside', 8, size(4.1, 1, 600))], occupied)).toEqual([])
    })

    test('counts all it let pass before against the room beside the big job', () => {
      const queue = [big, command('first', 8, size(3, 1, 600)), command('second', 7, size(3, 1, 600))]

      expect(started(queue, occupied)).toEqual(['first'])
      expect(waiting(queue, occupied)).toEqual({ big: 'memory', second: 'memory' })
    })

    test('says processor when that is what the big job would lack', () => {
      const queue = [command('big', 9, size(1, 6, 60)), command('small', 8, size(1, 3, 60))]

      expect(waiting(queue, [running('now', size(1, 4, 30))])).toEqual({ big: 'processor', small: 'processor' })
    })

    test('takes work that ran longer than expected to need as long again', () => {
      const late = [running('late', size(10, 1, 40), 50)]

      expect(started([big, command('small', 8, size(6, 1, 50))], late)).toEqual(['small'])
      expect(started([big, command('small', 8, size(6, 1, 51))], late)).toEqual([])
    })

    test('waits for as many to end as the big job needs', () => {
      const two = [running('short', size(4, 1, 10)), running('long', size(8, 1, 60))]

      expect(started([big, command('small', 8, size(4, 1, 60))], two)).toEqual(['small'])
      expect(started([big, command('small', 8, size(4, 1, 61))], two)).toEqual(['small'])
      expect(started([command('all', 9, size(16, 1, 60)), command('small', 8, size(4, 1, 61))], two)).toEqual([])
    })
  })

  describe('orders one queue', () => {
    test('starts work in the claim order, on the turn it is given', () => {
      const queue = [
        command('in-progress', 5, size(1, 1, 10), { rank: 'in_progress' }),
        command('overdue', 9, size(1, 1, 10), { overdueSince: minutesAgo(1) }),
        command('shipping', 1, size(1, 1, 10), { rank: 'shipping' })
      ]

      expect(started(queue)).toEqual(['shipping', 'overdue', 'in-progress'])
      expect(started(queue, [], { turn: 'in_progress' })).toEqual(['shipping', 'in-progress', 'overdue'])
    })

    test('starts a check before an agent Step ahead of it when both could start', () => {
      const queue = [agent('agent', 9, size(8, 1, 60)), verification('check', 8, size(10, 1, 30))]

      expect(started(queue)).toEqual(['check'])
      expect(waiting(queue)).toEqual({ agent: 'memory' })
      expect(started(queue, [], { gib: 18 })).toEqual(['check', 'agent'])
    })

    test('keeps the place of an agent Step that could not start from a check behind it', () => {
      const queue = [agent('agent', 9, size(11, 1, 60)), verification('check', 8, size(6, 1, 31))]

      expect(started(queue, [running('now', size(10, 1, 30))])).toEqual([])
    })

    test('keeps the place of a big job between an agent Step and a check', () => {
      const queue = [
        agent('agent', 9, size(2, 1, 20)),
        command('big', 8, size(12, 1, 60)),
        verification('check', 7, size(6, 1, 31))
      ]

      expect(started(queue, [running('now', size(10, 1, 30))])).toEqual(['agent'])
    })

    test('keeps the place of work between an agent Step and a check', () => {
      const queue = [
        agent('agent', 9, size(2, 1, 60)),
        command('command', 8, size(10, 1, 60)),
        verification('check', 7, size(8, 1, 600))
      ]

      for (const occupied of [[], [running('now', size(4, 1, 60))]]) {
        expect(started(queue, occupied)).toEqual(['agent', 'command'])
        expect(waiting(queue, occupied)).toEqual({ check: 'memory' })
      }
    })

    test('starts a check before an agent Step only when the work between them still starts', () => {
      const behindAgent = (minutes: number) => [
        agent('agent', 9, size(9, 1, 60)),
        command('command', 8, size(2, 1, minutes)),
        verification('check', 7, size(5, 1, 600))
      ]

      const occupied = [running('now', size(4, 1, 60))]

      // Past the check, the agent Step has room after 60 minutes, and a command that runs longer would delay it.
      expect(started(behindAgent(60), occupied, { gib: 15 })).toEqual(['check', 'command'])
      expect(started(behindAgent(61), occupied, { gib: 15 })).toEqual(['agent', 'command'])
    })

    test('takes no check past a check that keeps its place', () => {
      const queue = [
        agent('agent', 9, size(2, 1, 60)),
        command('command', 8, size(10, 1, 60)),
        verification('large', 7, size(8, 1, 60)),
        verification('small', 6, size(4, 1, 60))
      ]

      expect(started(queue)).toEqual(['agent', 'command', 'small'])
    })

    test('takes only a Verification ahead of an agent Step', () => {
      expect(started([agent('agent', 9, size(8, 1, 60)), command('command', 8, size(10, 1, 30))])).toEqual(['agent'])
    })

    test('takes after-merge as work in progress and a preparation behind all else', () => {
      const unclaimed = { backend: 'vm', expected: size(1, 1, 10) } as const

      const queue: readonly RoomQueued[] = [
        { ...unclaimed, id: 'second-preparation', createdAt: minutesAgo(98), work: { kind: 'preparation' } },
        { ...unclaimed, id: 'preparation', createdAt: minutesAgo(99), work: { kind: 'preparation' } },
        command('new', 9, size(1, 1, 10)),
        {
          ...unclaimed,
          id: 'after-merge',
          priority: 3,
          urgency: 3,
          rootRunCreatedAt: minutesAgo(1),
          createdAt: minutesAgo(1),
          work: { kind: 'after_merge' }
        }
      ]

      expect(started(queue)).toEqual(['after-merge', 'new', 'preparation', 'second-preparation'])
    })
  })

  describe('keeps room for checks', () => {
    const first = runningAgent('first', size(2, 1, 60), checkOf(10, 4))

    const second = agent('second', 9, size(5, 1, 60), { largestVerification: checkOf(1, 1) })

    test("holds a second agent Step while the largest check of a running agent's repository would not fit", () => {
      expect(waiting([second], [first])).toEqual({ second: 'memory' })
      expect(started([second], [first], { gib: 17 })).toEqual(['second'])
      expect(waiting([second], [first], { gib: 17, cores: 5 })).toEqual({ second: 'processor' })
      expect(started([second], [first], { gib: 17, cores: 6 })).toEqual(['second'])
    })

    test('keeps it for the check of the agent Step itself, and of one it starts beside it', () => {
      const small = running('small', size(2, 1, 60))
      const checked = agent('checked', 9, size(4, 1, 60), { largestVerification: checkOf(10, 1) })
      const unchecked = agent('unchecked', 8, size(1, 1, 60))

      expect(waiting([checked], [running('now', size(3, 1, 60))])).toEqual({ checked: 'memory' })
      expect(started([checked, unchecked], [small])).toEqual(['checked'])
      expect(started([checked, unchecked], [small], { gib: 17 })).toEqual(['checked', 'unchecked'])
    })

    test('gives that room to the check itself', () => {
      expect(started([verification('check', 9, size(14, 4, 30))], [first])).toEqual(['check'])
    })

    test('gives it to the check however near its agent is to its end, past an agent Step that waits for that room', () => {
      const memoryCheck = size(10, 1, 30)
      const coresCheck = size(1, 4, 30)

      const after = (minutes: number, check: Claimed['expected'], behind: typeof verification | typeof command) => {
        const largestVerification = { backend: 'vm' as const, expected: check }

        return waiting(
          [agent('second', 9, size(5, 4, 60), { largestVerification }), behind('check', 8, check)],
          [runningAgent('first', size(2, 1, 60), largestVerification, { minutes })]
        )
      }

      for (const minutes of [10, 31, 55, 61]) {
        expect(after(minutes, memoryCheck, verification)).toEqual({ second: 'memory' })
        expect(after(minutes, coresCheck, verification)).toEqual({ second: 'processor' })
      }

      expect(after(31, memoryCheck, command)).toEqual({ second: 'memory', check: 'memory' })
      expect(after(31, coresCheck, command)).toEqual({ second: 'processor', check: 'processor' })
    })

    test('gives that room to a check whose setup needs more than any check does', () => {
      const setup = size(8, 3, 60)
      const largestCheck = size(4, 1, 30)
      const whole = sizeInTurn([setup, largestCheck])
      const largestVerification = { backend: 'vm' as const, expected: whole }

      const queue = [agent('step', 9, size(11, 1, 60), { largestVerification }), verification('check', 8, whole)]

      const occupied = [runningAgent('first', size(2, 1, 60), largestVerification)]

      expect(started(queue, occupied)).toEqual(['check'])
      expect(waiting(queue, occupied)).toEqual({ step: 'memory' })
    })

    test('holds a check back from that room when no agent runs that may wait for it', () => {
      const after = (check: Claimed['expected'], occupied: Claimed['expected']) => {
        const step = agent('step', 9, size(4, 2, 60), { largestVerification: { backend: 'vm', expected: check } })

        return waiting([step, verification('check', 8, check)], [running('now', occupied)])
      }

      expect(after(size(8, 1, 600), size(8, 1, 10))).toEqual({ step: 'memory', check: 'memory' })
      expect(after(size(8, 1, 10), size(8, 1, 10))).toEqual({ step: 'memory' })
      expect(after(size(1, 4, 600), size(1, 4, 10))).toEqual({ step: 'processor', check: 'processor' })
      expect(after(size(1, 4, 10), size(1, 4, 10))).toEqual({ step: 'processor' })
    })

    test('holds a check back from that room when each running agent is of another Run', () => {
      const step = agent('step', 9, size(11, 1, 60), { largestVerification: checkOf(4, 1) })
      const queue = [step, verification('check', 8, size(4, 1, 600))]
      const occupied = (runId: string) => [runningAgent('first', size(2, 1, 60), checkOf(4, 1), { runId })]

      expect(started(queue, occupied('run-of-check'))).toEqual(['check'])
      expect(waiting(queue, occupied('another-run'))).toEqual({ step: 'memory', check: 'memory' })
    })

    test('gives a running agent its check though it needs more than the largest that was expected', () => {
      const step = agent('step', 9, size(11, 1, 60), { largestVerification: checkOf(4, 1) })
      const occupied = [runningAgent('first', size(2, 1, 60), checkOf(4, 1), { minutes: 55 })]

      expect(started([step, verification('check', 8, size(6, 3, 30))], occupied)).toEqual(['check'])
    })

    test('does not take an agent Step it starts now to wait for a check that is already queued', () => {
      const queue = [
        agent('big', 9, size(9, 1, 60), { largestVerification: checkOf(8, 1) }),
        agent('small', 8, size(1, 1, 5), { largestVerification: checkOf(2, 1) }),
        verification('check', 7, size(2, 1, 600))
      ]

      expect(waiting(queue, [running('now', size(4, 1, 10))])).toEqual({ big: 'memory', check: 'memory' })
    })

    test('starts the check of a running agent past a big job that has no room until that agent ends', () => {
      const occupied = (runId: string) => [runningAgent('first', size(2, 1, 60), checkOf(6, 1), { runId })]
      const check = verification('check', 8, size(6, 1, 90))

      for (const big of [agent('big', 9, size(15, 1, 60)), command('big', 9, size(15, 1, 60))]) {
        expect(started([big, check], occupied('run-of-check'))).toEqual(['check'])
        expect(started([big, check], occupied('another-run'))).toEqual([])
      }
    })

    test('holds the check of a running agent behind a big job that has room before that agent ends', () => {
      const occupied = [runningAgent('first', size(2, 1, 60), checkOf(4, 1)), running('now', size(10, 1, 30))]

      const big = command('big', 9, size(12, 1, 60))

      expect(started([big, verification('check', 8, size(4, 1, 30))], occupied)).toEqual(['check'])
      expect(started([big, verification('check', 8, size(4, 1, 31))], occupied)).toEqual([])
    })

    test('holds a check back for an agent Step that lacks room of its own', () => {
      const big = agent('big', 9, size(12, 1, 60))
      const occupied = [running('now', size(10, 1, 30))]

      expect(started([big, verification('check', 8, size(6, 1, 30))], occupied)).toEqual(['check'])
      expect(waiting([big, verification('check', 8, size(6, 1, 31))], occupied)).toEqual({
        big: 'memory',
        check: 'memory'
      })
    })
  })

  describe('never promises more than the Runner may use', () => {
    test('reserves memory up to it', () => {
      const queue = [9, 8, 7].map(minutes => command(`${minutes}`, minutes, size(5, 1, 60)))

      expect(started(queue, [], { gib: 15 })).toEqual(['9', '8', '7'])
      expect(started(queue, [], { gib: 14.9 })).toEqual(['9', '8'])
      expect(started(queue, [running('now', size(5, 1, 60))], { gib: 15 })).toEqual(['9', '8'])
    })

    test('promises cores up to the factor times it', () => {
      const queue = [9, 8, 7, 6, 5].map(minutes => command(`${minutes}`, minutes, size(1, 4, 60)))

      expect(started(queue, [], { processorFactor: 1 })).toEqual(['9', '8'])
      expect(started(queue, [], { processorFactor: 2 })).toEqual(['9', '8', '7', '6'])
      expect(waiting(queue, [], { processorFactor: 2 })).toEqual({ '5': 'processor' })
    })
  })

  test('leaves an agent Step without usage left waiting for it, and holds nothing back behind it', () => {
    const queue = [
      agent('spent', 9, size(16, 1, 60), { usageLeft: [false, false], largestVerification: checkOf(16, 8) }),
      agent('fallback', 8, size(4, 1, 60), { usageLeft: [false, true] }),
      command('command', 7, size(12, 1, 60))
    ]

    expect(started(queue)).toEqual(['fallback', 'command'])
    expect(waiting(queue)).toEqual({ spent: 'model_usage' })
  })

  describe('on an empty Runner', () => {
    const queue = [
      agent('spent', 10, size(1, 1, 60), { usageLeft: [false] }),
      command('huge', 9, size(40, 1, 60)),
      command('next', 8, size(1, 1, 1))
    ]

    test('starts the first work that may start, whatever its size', () => {
      expect(plan(queue)).toEqual({
        starts: [{ id: 'huge', memoryLimitMib: 16 * 1024 }],
        waits: [
          { id: 'spent', reason: 'model_usage' },
          { id: 'next', reason: 'memory' }
        ]
      })
      expect(waiting([command('wide', 9, size(1, 20, 60)), command('next', 8, size(1, 1, 1))])).toEqual({
        next: 'processor'
      })
    })

    test('starts an agent Step before a check behind it that is too big to run beside any other', () => {
      const step = agent('step', 9, size(2, 1, 60))

      expect(started([step, verification('check', 8, size(16, 1, 60))])).toEqual(['check'])
      expect(plan([step, verification('check', 8, size(40, 1, 60))])).toEqual({
        starts: [{ id: 'step', memoryLimitMib: 4 * 1024 }],
        waits: [{ id: 'check', reason: 'memory' }]
      })
      expect(waiting([step, verification('check', 8, size(1, 20, 60))])).toEqual({ check: 'processor' })
    })

    test('starts an agent Step too big to run beside any other before a check behind it', () => {
      const queue = [agent('huge', 9, size(20, 1, 60)), verification('check', 8, size(1, 1, 60))]

      expect(started(queue)).toEqual(['huge'])
      expect(waiting(queue)).toEqual({ check: 'memory' })
    })

    test('counts neither an unused spare nor a paused Environment as running', () => {
      expect(
        started(queue, [
          { id: 'spare', state: 'spare' },
          { id: 'paused', state: 'paused' }
        ])
      ).toEqual(['huge'])
    })

    test('keeps the place of work too big to run beside any other until nothing runs', () => {
      const small = (minutes: number) => [command('huge', 9, size(40, 1, 60)), command('small', 8, size(1, 1, minutes))]
      const occupied = [running('now', size(1, 1, 30))]

      expect(started(small(30), occupied)).toEqual(['small'])
      expect(waiting(small(31), occupied)).toEqual({ huge: 'memory', small: 'memory' })
    })
  })

  test('limits memory at twice the expected, in whole GiB, from 4 GiB to what the Runner may use', () => {
    const limitGib = (gib: number, mayUse = 16) => {
      const [start] = plan([command('one', 1, size(gib, 1, 10))], [], { gib: mayUse }).starts

      return (start?.memoryLimitMib ?? 0) / 1024
    }

    expect(limitGib(1)).toBe(4)
    expect(limitGib(3)).toBe(6)
    expect(limitGib(3.1)).toBe(7)
    expect(limitGib(9)).toBe(16)
    // Not rounded down, which would put the limit under what is reserved.
    expect(limitGib(3.4, 3.5)).toBe(3.5)
    expect(plan([claimed('loop', 1, { kind: 'program' }, size(1, 0.25, 60))]).starts).toEqual([
      { id: 'loop', memoryLimitMib: 1024 }
    ])
  })

  describe('for work in another backend', () => {
    test('reserves agent Steps in srt at the default of their kind, and holds the next once they fill the Runner', () => {
      const learned = size(1, 0.1, 5)

      const queue = [
        agent('srt-1', 9, learned, { backend: 'srt' }),
        agent('srt-2', 8, learned, { backend: 'srt' }),
        agent('srt-3', 7, learned, { backend: 'srt' }),
        command('vm', 6, size(1, 1, 5))
      ]

      expect(plan(queue)).toEqual({
        starts: [{ id: 'srt-1' }, { id: 'srt-2' }],
        waits: [
          { id: 'srt-3', reason: 'memory' },
          { id: 'vm', reason: 'memory' }
        ]
      })
    })

    test('reserves what runs there at the default too, for the default time', () => {
      const occupied = [running('srt', size(1, 0.1, 5), 10, { backend: 'srt', work: { kind: 'agent', runId: 'run' } })]
      const queue = [command('big', 9, size(9, 1, 60)), command('small', 8, size(8, 1, 50))]

      expect(started(queue, occupied)).toEqual(['small'])
    })

    test('keeps room for a check there at the default of a check', () => {
      const inDocker = agent('agent', 9, size(1, 1, 60), {
        backend: 'docker',
        largestVerification: checkOf(1, 1, 'docker')
      })

      const occupied = [running('now', size(1, 1, 60))]

      // 1 GiB runs, 8 are the Step's and 6 its check's.
      expect(waiting([inDocker], occupied, { gib: 14.9 })).toEqual({ agent: 'memory' })
      expect(started([inDocker], occupied, { gib: 15 })).toEqual(['agent'])
    })

    test('expects a Verification there to take the default time for its setup and each check', () => {
      const occupied = [running('now', size(10, 1, 60))]
      const big = command('big', 9, size(12, 1, 60))

      const inSrt = (checks: readonly string[]) =>
        claimed('check', 8, { kind: 'verification', runId: 'run', checks }, size(1, 1, 1), { backend: 'srt' })

      expect(started([big, inSrt(['test'])], occupied)).toEqual(['check'])
      expect(started([big, inSrt(['test', 'lint'])], occupied)).toEqual([])
    })
  })
})
