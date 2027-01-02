import { describe, expect, test } from 'vitest'
import {
  agedUrgency,
  claimSequence,
  compareClaimOrder,
  DefaultHoursPerPriorityLevel,
  overdueAfterMillis,
  nextClaimTurn,
  passedBoundAt,
  queuePlaces,
  queueWords,
  reasonWithSlotsHeld,
  slotsHeld,
  unrunnableWords,
  diskLowWords,
  givenBackWords,
  keepsBeingGivenBack,
  hostPressureWords,
  updateDrainWords,
  type ClaimTurn,
  type QueuedWork
} from './run-queue'

const hoursAgo = (hours: number) => new Date(Date.UTC(2026, 10, 8, 12) - hours * 3_600_000)

const now = hoursAgo(0)

/** Queued work that ages a priority level a day, so it keeps its Task's priority within a test's hours. */
const work = (id: string, fields: Partial<QueuedWork> = {}): QueuedWork => ({
  id,
  runId: id,
  rank: 'new',
  priority: 5,
  hoursPerPriorityLevel: 24,
  rootRunCreatedAt: hoursAgo(1),
  createdAt: hoursAgo(1),
  ...fields
})

const ordered = (queue: readonly QueuedWork[]) =>
  queue.map(entry => ({ ...entry, urgency: agedUrgency(entry, now) })).toSorted(compareClaimOrder)

describe('the claim order', () => {
  test("orders one kind's shipping work by its stored rank, and the heads of each kind as the claim order does", () => {
    const firstTurn = work('first-turn', {
      kind: 'orchestration',
      rank: 'shipping',
      claimRank: 2,
      rootRunCreatedAt: hoursAgo(5),
      createdAt: hoursAgo(5)
    })

    const resumed = { ...firstTurn, id: 'resumed', runId: 'resumed', claimRank: 0, rootRunCreatedAt: hoursAgo(1) }

    expect(queuePlaces(now, [firstTurn, resumed]).get('first-turn')).toEqual({
      position: 2,
      reason: 'behind 1 Run already in progress'
    })
    expect(queuePlaces(now, [firstTurn, { ...resumed, kind: 'agent_step' }]).get('first-turn')).toMatchObject({
      position: 1
    })
  })

  test('names what is ahead by Loop, counting each other Run once however much of its work waits', () => {
    const build = { id: 'build', title: 'Build' }
    const review = { id: 'review', title: 'Review' }
    const at = (hours: number) => ({ rootRunCreatedAt: hoursAgo(hours), createdAt: hoursAgo(hours) })

    const queue = [
      work('first', { ...at(5), runId: 'build-1', loop: build }),
      work('first-step', { ...at(4.9), runId: 'build-1', loop: build }),
      work('second', { ...at(4), runId: 'review-1', loop: review }),
      work('third', { ...at(3), runId: 'build-2', loop: build }),
      work('own', { ...at(2), runId: 'waiting', loop: build }),
      work('waiting', { ...at(1), runId: 'waiting', loop: build })
    ]

    const places = queuePlaces(now, queue)

    expect(places.get('waiting')).toMatchObject({
      position: 4,
      ahead: [
        { loop: build, runs: 2 },
        { loop: review, runs: 1 }
      ]
    })
    expect(places.get('first')?.ahead).toBeUndefined()
  })

  test('raises a queued Run a priority level for each period its Team sets that it has waited, up to urgent', () => {
    const queued = { priority: 5, hoursPerPriorityLevel: 2, createdAt: hoursAgo(5) }

    expect(agedUrgency(queued, hoursAgo(5))).toBe(5)
    expect(agedUrgency(queued, hoursAgo(3.1))).toBe(5)
    expect(agedUrgency(queued, hoursAgo(3))).toBe(4)
    expect(agedUrgency(queued, now)).toBe(3)
    expect(agedUrgency(queued, hoursAgo(-10))).toBe(1)
    // A Work Unit stamped after `now`, by clock skew, keeps its Task's priority.
    expect(agedUrgency(queued, hoursAgo(6))).toBe(5)
  })

  test('serves more urgent Tasks first until a Run with no priority has waited past its bound, and says when that is', () => {
    const queue = [
      work('untracked', { rootRunCreatedAt: hoursAgo(8), createdAt: hoursAgo(8), hoursPerPriorityLevel: 2 }),
      work('high', { priority: 2, rootRunCreatedAt: hoursAgo(1), createdAt: hoursAgo(1), hoursPerPriorityLevel: 2 }),
      work('urgent', { priority: 1, rootRunCreatedAt: hoursAgo(1), createdAt: hoursAgo(1), hoursPerPriorityLevel: 2 })
    ]

    expect(ordered(queue).map(entry => entry.id)).toEqual(['urgent', 'high', 'untracked'])
    expect(queuePlaces(now, queue).get('high')).toEqual({
      position: 2,
      reason: 'behind 1 Run of a more urgent Task; aging gives it a slot in 9 h, after the 2 Runs overdue before it',
      slotByAgingAt: hoursAgo(-9)
    })
    expect(queuePlaces(now, queue).get('untracked')).toEqual({
      position: 3,
      reason: 'behind 2 Runs of more urgent Tasks; aging gives it the next free slot in 2 h',
      movesUpAt: hoursAgo(-2),
      slotByAgingAt: hoursAgo(-2)
    })
    expect([...queuePlaces(hoursAgo(-2), queue)].find(([, place]) => place.position === 1)?.[0]).toBe('untracked')
  })

  test('among Runs of one priority, serves work queued earlier first until an older Run has aged to its level', () => {
    const queue = [
      work('older-run', { rootRunCreatedAt: hoursAgo(6), createdAt: now, hoursPerPriorityLevel: 2 }),
      work('queued-earlier', { rootRunCreatedAt: hoursAgo(3), createdAt: hoursAgo(3), hoursPerPriorityLevel: 2 })
    ]

    expect(ordered(queue).map(entry => entry.id)).toEqual(['queued-earlier', 'older-run'])
  })

  test('serves work of Runs in progress, then Runs finishing a ChangeRequest, then new Runs by urgency, then age', () => {
    const queue = [
      work('new-untracked', { rootRunCreatedAt: hoursAgo(9) }),
      work('new-normal-older', { priority: 3, rootRunCreatedAt: hoursAgo(6) }),
      work('new-normal', { priority: 3, rootRunCreatedAt: hoursAgo(4) }),
      work('new-urgent', { priority: 1, rootRunCreatedAt: hoursAgo(1) }),
      work('conductor', { rank: 'finishing', rootRunCreatedAt: hoursAgo(0.5) }),
      work('review-step', { rank: 'in_progress', priority: 4, rootRunCreatedAt: hoursAgo(0.2) })
    ]

    expect(ordered(queue).map(entry => entry.id)).toEqual([
      'review-step',
      'conductor',
      'new-urgent',
      'new-normal-older',
      'new-normal',
      'new-untracked'
    ])
  })

  test('serves work of Runs shipping merged work, a Release or a Conductor holding the merge turn, ahead of every Build', () => {
    const queue = [
      work('build-step', { rank: 'in_progress', priority: 1, rootRunCreatedAt: hoursAgo(9) }),
      work('conductor-waiting', { rank: 'finishing', priority: 1 }),
      work('new-build', { priority: 1, rootRunCreatedAt: hoursAgo(9) }),
      work('release', { rank: 'shipping', rootRunCreatedAt: hoursAgo(0.5) }),
      work('merging-conductor', { rank: 'shipping', priority: 4, rootRunCreatedAt: hoursAgo(0.2) })
    ]

    expect(ordered(queue).map(entry => entry.id)).toEqual([
      'merging-conductor',
      'release',
      'build-step',
      'conductor-waiting',
      'new-build'
    ])
    expect(queuePlaces(now, queue).get('build-step')).toEqual({
      position: 3,
      reason: 'behind 2 Runs shipping merged work'
    })
  })

  test("offers an urgent Task's rejoining Step a slot ahead of no-priority and low-priority Runs queued earlier", () => {
    // KIT-901, at 22:10: KIT-899 (urgent) queued its verify Step at 22:05, behind Steps that waited hours.
    const step = (id: string, fields: Partial<QueuedWork>) =>
      work(id, { rank: 'in_progress', hoursPerPriorityLevel: 1, ...fields })

    const queue = [
      step('kit-725-conductor', { priority: 5, rootRunCreatedAt: hoursAgo(6), createdAt: hoursAgo(4.5) }),
      step('kit-702-conductor', { priority: 5, rootRunCreatedAt: hoursAgo(7), createdAt: hoursAgo(4.2) }),
      step('kit-795-build', { priority: 4, rootRunCreatedAt: hoursAgo(5), createdAt: hoursAgo(3.2) }),
      step('kit-899-verify', { priority: 1, rootRunCreatedAt: hoursAgo(3.4), createdAt: hoursAgo(0.1) })
    ]

    expect(ordered(queue)[0]?.id).toBe('kit-899-verify')
    expect(queuePlaces(now, queue).get('kit-899-verify')).toEqual({
      position: 1,
      reason: 'next in line for a free Runner slot'
    })
  })

  test("offers a more urgent Task's Run a slot ahead of a less urgent Run that aged to its level or past it", () => {
    // KIT-901: a no-priority Run aged to urgent must not take the slot ahead of a fresh high-priority Task's Run.
    const queue = [
      work('untracked', { rootRunCreatedAt: hoursAgo(8), createdAt: hoursAgo(8), hoursPerPriorityLevel: 2 }),
      work('low', { priority: 4, rootRunCreatedAt: hoursAgo(6), createdAt: hoursAgo(6), hoursPerPriorityLevel: 2 }),
      work('high', { priority: 2, rootRunCreatedAt: hoursAgo(1), createdAt: hoursAgo(1), hoursPerPriorityLevel: 2 })
    ]

    expect(ordered(queue).map(entry => entry.id)).toEqual(['high', 'low', 'untracked'])
    expect(queuePlaces(now, queue).get('high')).toEqual({
      position: 1,
      reason: 'next in line for a free Runner slot'
    })
  })

  test('admits a no-priority Conductor verify Step within 7 h while high-priority Runs keep arriving as slots free', () => {
    // KIT-1015: KIT-937's Conductor waited over 7 h at verify while new high-priority Bugs kept going ahead of it.
    const tickMinutes = 10
    const at = (minutes: number) => new Date(now.getTime() + minutes * 60_000)

    const step = (id: string, priority: number, queuedAt: Date, rootRunCreatedAt = queuedAt): QueuedWork =>
      work(id, {
        rank: 'in_progress',
        priority,
        hoursPerPriorityLevel: DefaultHoursPerPriorityLevel,
        rootRunCreatedAt,
        createdAt: queuedAt
      })

    const conductorVerify = step('kit-937-conductor-verify', 5, now, hoursAgo(3))

    const queue = [
      conductorVerify,
      ...Array.from({ length: 7 }, (_, index) => step(`bug-backlog-${index}`, 2, at(-index)))
    ]

    let admittedAt: Date | undefined

    // One slot frees and one more urgent Run's Step arrives every tick, so the queue never shortens.
    for (let minutes = 0; minutes <= 12 * 60 && admittedAt === undefined; minutes += tickMinutes) {
      const time = at(minutes)

      queue.push(step(`bug-${minutes}`, 2, time))
      const admitted = [...queuePlaces(time, queue)].find(([, place]) => place.position === 1)?.[0]

      queue.splice(
        queue.findIndex(entry => entry.id === admitted),
        1
      )

      if (admitted === conductorVerify.id) admittedAt = time
    }

    expect(admittedAt).toBeDefined()
    expect((admittedAt ?? at(Infinity)).getTime() - now.getTime()).toBeLessThanOrEqual(7 * 3_600_000)
  })

  test('bounds the wait at twice the time the observed throughput takes to serve the queue, at most until work with no priority has aged past urgent', () => {
    const aging = { priority: 5, hoursPerPriorityLevel: 1, createdAt: now }

    // 8 waiting, 36 served in the last 6 h: the queue drains in 8 / 6 h, so work is overdue after 16 / 6 h.
    expect(overdueAfterMillis({ ...aging, throughput: { queued: 8, served: 36 } })).toBe((16 / 6) * 3_600_000)
    expect(overdueAfterMillis({ ...aging, priority: 2, throughput: { queued: 8, served: 36 } })).toBe(
      (16 / 6) * 3_600_000
    )
    expect(overdueAfterMillis({ ...aging, throughput: { queued: 40, served: 6 } })).toBe(5 * 3_600_000)
    expect(overdueAfterMillis({ ...aging, throughput: { queued: 3, served: 0 } })).toBe(5 * 3_600_000)
    expect(overdueAfterMillis(aging)).toBe(5 * 3_600_000)
  })

  test('admits a no-priority Run once it has waited twice its queue drain time while urgent Runs keep arriving', () => {
    const tickMinutes = 10
    const at = (minutes: number) => new Date(now.getTime() + minutes * 60_000)
    // A slot frees every 10 min, 36 in the 6 h window, and 8 Work Units wait: overdue after 160 min.
    const throughput = { queued: 8, served: 36 }

    const step = (id: string, priority: number, queuedAt: Date): QueuedWork =>
      work(id, {
        rank: 'in_progress',
        priority,
        hoursPerPriorityLevel: DefaultHoursPerPriorityLevel,
        rootRunCreatedAt: queuedAt,
        createdAt: queuedAt,
        throughput
      })

    const untracked = step('untracked', 5, now)

    const queue = [
      untracked,
      ...Array.from({ length: 7 }, (_, index) => step(`urgent-backlog-${index}`, 1, at(-index)))
    ]

    expect(queuePlaces(now, queue).get('untracked')).toMatchObject({
      position: 8,
      reason:
        'behind 7 Runs of more urgent Tasks; aging gives it a slot in 2 h 40 min, after the 7 Runs overdue before it',
      slotByAgingAt: at(160)
    })

    let admittedAt: number | undefined

    for (let minutes = 0; minutes <= 6 * 60 && admittedAt === undefined; minutes += tickMinutes) {
      queue.push(step(`urgent-${minutes}`, 1, at(minutes)))
      const admitted = [...queuePlaces(at(minutes), queue)].find(([, place]) => place.position === 1)?.[0]

      queue.splice(
        queue.findIndex(entry => entry.id === admitted),
        1
      )

      if (admitted === untracked.id) admittedAt = minutes
    }

    expect(admittedAt).toBe(160)
  })

  test('names overdue work that goes ahead of a more urgent Task, and serves overdue work in the order it was queued', () => {
    const throughput = { queued: 3, served: 18 }

    const queue = [
      work('urgent', { priority: 1, createdAt: now, throughput }),
      work('overdue-low', { priority: 4, createdAt: hoursAgo(2.5), throughput }),
      work('overdue-untracked', { priority: 5, createdAt: hoursAgo(3), throughput })
    ]

    expect(ordered(queue).map(entry => entry.id)).toEqual(['urgent', 'overdue-low', 'overdue-untracked'])
    expect([...queuePlaces(now, queue)].map(([id]) => id)).toEqual(['overdue-untracked', 'overdue-low', 'urgent'])
    expect(queuePlaces(now, queue).get('urgent')).toEqual({
      position: 3,
      reason:
        'behind 2 Runs that waited past their bound; aging gives it a slot in 2 h, after the 2 Runs overdue before it',
      slotByAgingAt: hoursAgo(-2)
    })
  })

  test('keeps stating when aging gives a waiting Run a slot after urgent Runs ahead of it become overdue', () => {
    const throughput = { queued: 3, served: 18 }
    const at = (minutes: number) => new Date(now.getTime() + minutes * 60_000)

    const queue = [
      work('untracked', { rank: 'in_progress', priority: 5, createdAt: now, throughput }),
      work('urgent-1', { rank: 'in_progress', priority: 1, createdAt: at(-30), throughput }),
      work('urgent-2', { rank: 'in_progress', priority: 1, createdAt: at(-30), throughput })
    ]

    // At +60 min, the urgent Runs are still un-overdue (their bound is 2 h -> +90 min).
    expect(queuePlaces(at(60), queue).get('untracked')).toEqual({
      position: 3,
      reason: 'behind 2 Runs of more urgent Tasks; aging gives it a slot in 1 h, after the 2 Runs overdue before it',
      slotByAgingAt: at(120)
    })

    // At +105 min, the urgent Runs crossed their bound and are now 'overdue': untracked goes past its own at +120 min,
    // and a slot is released every 20 min, so both have had one by +145 min.
    expect(queuePlaces(at(105), queue).get('untracked')).toEqual({
      position: 3,
      reason:
        'behind 2 Runs that waited past their bound; aging gives it a slot in 40 min, after the 2 Runs overdue before it',
      slotByAgingAt: at(145)
    })

    // At +120 min, untracked is itself overdue.
    expect(queuePlaces(at(120), queue).get('untracked')).toEqual({
      position: 3,
      reason: 'behind 2 Runs that waited past their bound'
    })
  })

  test('omits aging-slot timing while higher stored claimRank work of the same shipping kind stays ahead', () => {
    const throughput = { queued: 2, served: 12 }

    const firstTurn = work('first-turn', {
      kind: 'orchestration',
      rank: 'shipping',
      claimRank: 2,
      priority: 5,
      createdAt: hoursAgo(1),
      throughput
    })

    const resumed = work('resumed', {
      kind: 'orchestration',
      rank: 'shipping',
      claimRank: 0,
      priority: 1,
      createdAt: now,
      throughput
    })

    // firstTurn becomes overdue in 1 h, before resumed (2 h), yet resumed still precedes it by stored claimRank.
    expect(queuePlaces(now, [firstTurn, resumed]).get('first-turn')).toEqual({
      position: 2,
      reason: 'behind 1 Run already in progress'
    })
  })

  test('claims overdue Runs in the order they went past their bound, and a Run passing its bound later behind them', () => {
    // The queue grew since 'first' and 'second' went past their bound, so recomputed now neither would be overdue.
    const grown = { queued: 30, served: 18 }
    const steady = { queued: 3, served: 18, latestOverdue: hoursAgo(0.5) }

    const queue = [
      work('urgent', { priority: 1, createdAt: now, throughput: steady }),
      work('later', { priority: 3, createdAt: hoursAgo(4), throughput: steady }),
      work('second', { priority: 4, createdAt: hoursAgo(3), overdueSince: hoursAgo(0.5), throughput: grown }),
      work('first', { priority: 5, createdAt: hoursAgo(3), overdueSince: hoursAgo(1), throughput: grown })
    ]

    expect([...queuePlaces(now, queue)].map(([id]) => id)).toEqual(['first', 'second', 'later', 'urgent'])
    expect(queuePlaces(now, queue).get('later')).toEqual({
      position: 3,
      reason: 'behind 2 Runs that waited past their bound'
    })
  })

  test('orders work of one Run by the order it was queued, then by id', () => {
    const queue = [
      work('b', { createdAt: hoursAgo(1) }),
      work('a', { createdAt: hoursAgo(1) }),
      work('first', { createdAt: hoursAgo(2) })
    ]

    expect(ordered(queue).map(entry => entry.id)).toEqual(['first', 'a', 'b'])
  })
})

describe('overdue work and Runs in progress', () => {
  const at = (minutes: number) => new Date(now.getTime() + minutes * 60_000)
  // A slot frees every 10 min, 36 in the 6 h window, and 8 Work Units wait: overdue after 160 min.
  const throughput = { queued: 8, served: 36 }
  const recorded = (hours: number) => ({ overdueSince: hoursAgo(hours), throughput })

  const inProgress = (id: string, fields: Partial<QueuedWork> = {}) =>
    work(id, { rank: 'in_progress', throughput, ...fields })

  const order = (queue: readonly QueuedWork[], turn?: ClaimTurn) => [...queuePlaces(now, queue, turn).keys()]

  test('claims an overdue new or finishing Run ahead of work in progress that is not overdue, at every other claim', () => {
    const queue = [
      inProgress('step-1', { priority: 1 }),
      inProgress('step-2', { priority: 2 }),
      inProgress('step-3', { priority: 3 }),
      work('new', recorded(2)),
      work('conductor', { rank: 'finishing', ...recorded(1) }),
      work('fresh-conductor', { rank: 'finishing', priority: 1, throughput }),
      work('fresh-new', { priority: 1, throughput })
    ]

    expect(order(queue)).toEqual(['new', 'step-1', 'conductor', 'step-2', 'step-3', 'fresh-conductor', 'fresh-new'])
    expect(order(queue, 'in_progress')).toEqual([
      'step-1',
      'new',
      'step-2',
      'conductor',
      'step-3',
      'fresh-conductor',
      'fresh-new'
    ])
  })

  test('claims overdue work in the order it went past its bound whatever its rank, and shipping work before it', () => {
    const queue = [
      work('new', recorded(1)),
      inProgress('overdue-step', recorded(2)),
      inProgress('step', { priority: 1 }),
      work('release', { rank: 'shipping', throughput })
    ]

    expect(order(queue)).toEqual(['release', 'overdue-step', 'new', 'step'])
  })

  test('claims overdue Runs one after another while nothing in progress waits', () => {
    const queue = [work('second', recorded(1)), work('first', recorded(2)), work('fresh', { priority: 1, throughput })]

    expect(order(queue)).toEqual(['first', 'second', 'fresh'])
    expect(order(queue, 'in_progress')).toEqual(['first', 'second', 'fresh'])
  })

  test('finds the first work in progress of any kind once overdue work went ahead', () => {
    const queue = [
      { ...work('new', recorded(2)), kind: 'orchestration' },
      { ...work('newer', recorded(1)), kind: 'orchestration' },
      { ...inProgress('program', { priority: 3 }), kind: 'orchestration' },
      { ...inProgress('check', { priority: 1 }), kind: 'verification' }
    ].map(entry => ({ ...entry, urgency: entry.priority }))

    expect(claimSequence(queue).map(entry => entry.id)).toEqual(['new', 'check', 'newer', 'program'])
  })

  test('passes the turn on only when overdue work crosses, and back only when work in progress is claimed', () => {
    expect(nextClaimTurn('overdue', work('new', recorded(1)))).toBe('in_progress')
    expect(nextClaimTurn('overdue', work('conductor', { rank: 'finishing', ...recorded(1) }))).toBe('in_progress')
    expect(nextClaimTurn('overdue', inProgress('step', recorded(1)))).toBe('overdue')
    expect(nextClaimTurn('in_progress', inProgress('step'))).toBe('overdue')
    expect(nextClaimTurn('in_progress', work('fresh'))).toBe('in_progress')
    expect(nextClaimTurn('in_progress', work('release', { rank: 'shipping', ...recorded(1) }))).toBe('in_progress')
    expect(nextClaimTurn('overdue', work('release', { rank: 'shipping', ...recorded(1) }))).toBe('overdue')
  })

  /** Claims one Work Unit every 10 min while `arriving` keeps the queue full, and says when each was claimed. */
  const serve = (
    waiting: readonly QueuedWork[],
    arriving: (minutes: number) => readonly QueuedWork[],
    hours: number
  ) => {
    const queue = [...waiting]
    const claimed: { readonly id: string; readonly minutes: number }[] = []
    let turn: ClaimTurn = 'overdue'

    for (let minutes = 0; minutes <= hours * 60; minutes += 10) {
      queue.push(...arriving(minutes))
      const time = at(minutes)
      const first = [...queuePlaces(time, queue, turn).keys()][0]

      const [entry] = queue.splice(
        queue.findIndex(each => each.id === first),
        1
      )

      if (entry === undefined) break
      claimed.push({ id: entry.id, minutes })
      turn = nextClaimTurn(turn, { ...entry, overdueSince: passedBoundAt(entry, time) })
    }

    return claimed
  }

  test('starts a new Run and a Conductor within their bound while two Plans keep starting Builds', () => {
    // KIT-1261: a new Plan and a Conductor waited nine and six hours behind two Plans' waves of urgent Builds.
    const build = (plan: string, minutes: number) =>
      inProgress(`${plan}-build-${minutes}`, {
        priority: 1,
        rootRunCreatedAt: hoursAgo(12),
        createdAt: at(minutes),
        hoursPerPriorityLevel: DefaultHoursPerPriorityLevel
      })

    const queued = { hoursPerPriorityLevel: DefaultHoursPerPriorityLevel, throughput }

    const waiting = [
      work('new-plan', { createdAt: at(-30), ...queued }),
      work('conductor', { rank: 'finishing', createdAt: at(-60), ...queued }),
      ...['plan-a', 'plan-b'].flatMap(plan => [-3, -2, -1].map(minutes => build(plan, minutes)))
    ]

    const places = queuePlaces(now, waiting)
    // One Build arrives for each slot that frees, from each Plan in turn, so Builds always wait.
    const claimed = serve(waiting, minutes => [build(minutes % 20 === 0 ? 'plan-a' : 'plan-b', minutes)], 6)
    const startOf = (id: string) => claimed.find(entry => entry.id === id)?.minutes

    // Each starts at its own bound, 160 min after it was queued, as its place said.
    expect(startOf('conductor')).toBe(100)
    expect(startOf('new-plan')).toBe(130)
    expect(places.get('conductor')?.slotByAgingAt).toEqual(at(100))
    expect(places.get('new-plan')?.slotByAgingAt).toEqual(at(130))
  })

  test('starts the second of two Runs overdue at once two claims after the first, as its place says', () => {
    const waiting = [
      work('new', { createdAt: now, throughput }),
      work('conductor', { rank: 'finishing', createdAt: now, throughput }),
      inProgress('step')
    ]

    const places = queuePlaces(now, waiting)
    const claimed = serve(waiting, minutes => [inProgress(`step-${minutes}`, { createdAt: at(minutes) })], 4)

    expect(claimed.filter(entry => !entry.id.startsWith('step'))).toEqual([
      { id: 'conductor', minutes: 160 },
      { id: 'new', minutes: 180 }
    ])
    expect(places.get('conductor')?.slotByAgingAt).toEqual(at(160))
    expect(places.get('new')?.slotByAgingAt).toEqual(at(180))
  })

  test('counts the claim a Run in progress has first on its turn before the slot aging gives', () => {
    const queueWithBoundIn = (minutes: number) => [
      inProgress('step-1', { createdAt: now }),
      inProgress('step-2', { createdAt: now }),
      work('new', { createdAt: at(minutes - 160), throughput })
    ]

    const slotOn = (turn: ClaimTurn, minutes: number) => queuePlaces(now, queueWithBoundIn(minutes), turn).get('new')

    expect(slotOn('overdue', 5)).toMatchObject({
      reason: expect.stringMatching(/aging gives it the next free slot in 5 min$/),
      slotByAgingAt: at(5)
    })
    expect(slotOn('in_progress', 5)).toMatchObject({
      reason: expect.stringMatching(/aging gives it a slot in 10 min$/),
      slotByAgingAt: at(10)
    })
    // The Run in progress has had its claim before the bound.
    expect(slotOn('in_progress', 60)).toMatchObject({
      reason: expect.stringMatching(/aging gives it the next free slot in 1 h$/),
      slotByAgingAt: at(60)
    })
  })

  test('keeps giving Runs in progress every other claim, however many new Runs are overdue', () => {
    const overdue = Array.from({ length: 30 }, (_, index) => work(`new-${index}`, recorded(1)))
    const claimed = serve(overdue, minutes => [inProgress(`step-${minutes}`, { createdAt: at(minutes) })], 2)

    expect(claimed.map(entry => entry.id.split('-')[0])).toEqual(
      Array.from({ length: 13 }, (_, index) => (index % 2 === 0 ? 'new' : 'step'))
    )
  })

  test('says when its bound takes a waiting Run ahead of Runs in progress', () => {
    const queue = [
      inProgress('step-1', { createdAt: now }),
      inProgress('step-2', { createdAt: now }),
      work('new', { createdAt: at(-60), throughput }),
      work('conductor', { rank: 'finishing', createdAt: at(-30), throughput })
    ]

    expect(queuePlaces(now, queue).get('new')).toEqual({
      position: 4,
      reason:
        'behind 2 Runs already in progress, 1 Run finishing a ChangeRequest; in 1 h 40 min its bound takes it ahead of Runs in progress not past theirs; aging gives it the next free slot in 1 h 40 min',
      movesUpAt: at(100),
      slotByAgingAt: at(100)
    })
    // The new Run is overdue first, and a Run in progress is claimed between the two.
    expect(queuePlaces(now, queue).get('conductor')).toMatchObject({
      reason:
        'behind 2 Runs already in progress; in 2 h 10 min its bound takes it ahead of Runs in progress not past theirs; aging gives it a slot in 2 h 10 min, after the Run overdue before it',
      slotByAgingAt: at(130)
    })
    expect(queuePlaces(now, queue).get('step-1')?.reason).not.toContain('its bound')
  })

  test('says its bound takes it ahead of Runs in progress while merged work ships first', () => {
    const queue = [
      work('release', { rank: 'shipping', throughput }),
      inProgress('step', { createdAt: now }),
      work('new', { createdAt: now, throughput })
    ]

    expect(queuePlaces(now, queue).get('new')).toMatchObject({
      reason:
        'behind 1 Run shipping merged work, 1 Run already in progress; in 2 h 40 min its bound takes it ahead of Runs in progress not past theirs'
    })
  })

  test('says that overdue work waits its turn, and names overdue work ahead of a Run in progress', () => {
    const queue = [
      inProgress('step', { createdAt: now }),
      work('first', { rank: 'finishing', ...recorded(2) }),
      work('second', recorded(1))
    ]

    expect(queuePlaces(now, queue).get('second')).toEqual({
      position: 3,
      reason:
        'behind 1 Run already in progress, 1 Run that waited past its bound; past its bound, it goes ahead of Runs in progress not past theirs at every other claim'
    })
    expect(queuePlaces(now, queue).get('step')).toMatchObject({
      position: 2,
      reason: expect.stringMatching(/^behind 1 Run that waited past its bound/)
    })
    expect(queuePlaces(now, queue, 'in_progress').get('first')).toMatchObject({
      position: 2,
      reason:
        'behind 1 Run already in progress; past its bound, it goes ahead of Runs in progress not past theirs at every other claim'
    })
  })
})

describe('the slot aging gives a waiting Run', () => {
  // A slot is released every 10 min: 36 in the 6 h window. 8 wait, so a Run is overdue 160 min after it is queued.
  const throughput = { queued: 8, served: 36 }
  const at = (minutes: number) => new Date(now.getTime() + minutes * 60_000)

  const overdueAhead = (count: number) =>
    Array.from({ length: count }, (_, index) =>
      work(`overdue-${index}`, { createdAt: hoursAgo(5), overdueSince: hoursAgo(1), throughput })
    )

  const waiting = work('high', { priority: 2, createdAt: now, throughput })

  test('comes once every Run overdue before it has had a slot at the release rate', () => {
    expect(queuePlaces(now, [waiting, ...overdueAhead(20)]).get('high')).toEqual({
      position: 21,
      reason:
        'behind 20 Runs that waited past their bound; aging gives it a slot in 3 h 20 min, after the 20 Runs overdue before it',
      slotByAgingAt: at(200)
    })
  })

  test('is never sooner than the Run goes past its bound', () => {
    expect(queuePlaces(now, [waiting, ...overdueAhead(6)]).get('high')).toMatchObject({ slotByAgingAt: at(160) })
  })

  test('does not come sooner while more Runs go ahead of it', () => {
    const before = queuePlaces(now, [waiting, ...overdueAhead(20)]).get('high')
    const after = queuePlaces(at(30), [waiting, ...overdueAhead(25)]).get('high')

    expect(after?.position).toBe(26)
    expect(after?.slotByAgingAt?.getTime()).toBeGreaterThanOrEqual(before?.slotByAgingAt?.getTime() ?? Infinity)
    expect(after?.slotByAgingAt).toEqual(at(280))
  })
})

describe('a place in the queue', () => {
  test('says what is ahead, by why it goes first', () => {
    const places = queuePlaces(now, [
      work('mine', { priority: 3, rootRunCreatedAt: hoursAgo(2) }),
      work('older-same', { priority: 3, rootRunCreatedAt: hoursAgo(5) }),
      work('urgent', { priority: 1 }),
      work('conductor', { rank: 'finishing' }),
      work('step-1', { rank: 'in_progress' }),
      work('step-2', { rank: 'in_progress', createdAt: hoursAgo(0.5) })
    ])

    expect(places.get('mine')).toEqual({
      position: 6,
      reason:
        'behind 2 Runs already in progress, 1 Run finishing a ChangeRequest, 1 Run of a more urgent Task, 1 Run queued earlier; in 119 h its bound takes it ahead of Runs in progress not past theirs; aging gives it a slot in 119 h, after the 4 Runs overdue before it',
      slotByAgingAt: hoursAgo(-119)
    })
    expect(places.get('step-1')).toEqual({ position: 1, reason: 'next in line for a free Runner slot' })
    expect(places.get('step-2')).toEqual({
      position: 2,
      reason: 'behind 1 Run queued earlier; aging gives it a slot in 119 h 30 min, after the 2 Runs overdue before it',
      slotByAgingAt: hoursAgo(-119.5)
    })
  })

  test("counts a Run once, however many of its Work Units are ahead, and never counts the Run's own", () => {
    const places = queuePlaces(now, [
      work('mine', { rootRunCreatedAt: hoursAgo(1) }),
      work('build-review', { runId: 'build', rank: 'in_progress' }),
      work('build-tests', { runId: 'build', rank: 'in_progress' }),
      work('build-docs', { runId: 'build', rank: 'in_progress' }),
      work('urgent-1', { runId: 'urgent', priority: 1 }),
      work('urgent-2', { runId: 'urgent', priority: 1, createdAt: hoursAgo(0.5) })
    ])

    expect(places.get('mine')).toEqual({
      position: 3,
      reason:
        'behind 1 Run already in progress, 1 Run of a more urgent Task; in 119 h its bound takes it ahead of Runs in progress not past theirs; aging gives it a slot in 119 h, after the 2 Runs overdue before it',
      slotByAgingAt: hoursAgo(-119)
    })
    expect(places.get('build-docs')).toEqual({ position: 1, reason: 'next in line for a free Runner slot' })
  })

  test('says when waiting will move it ahead of a Run of its priority queued earlier', () => {
    const places = queuePlaces(now, [
      work('mine', { priority: 3, rootRunCreatedAt: hoursAgo(6.5), createdAt: now, hoursPerPriorityLevel: 2 }),
      work('earlier', { priority: 3, rootRunCreatedAt: hoursAgo(2), createdAt: hoursAgo(2), hoursPerPriorityLevel: 2 }),
      work('urgent', { priority: 1, rootRunCreatedAt: now, createdAt: now, hoursPerPriorityLevel: 2 })
    ])

    // Both age, so 'mine' catches 'earlier' only at the most urgent level, where the older Run goes first.
    expect(places.get('mine')).toEqual({
      position: 3,
      reason:
        'behind 1 Run of a more urgent Task, 1 Run queued earlier, moving up in 4 h as it waits; aging gives it a slot in 10 h, after the 2 Runs overdue before it',
      movesUpAt: hoursAgo(-4),
      slotByAgingAt: hoursAgo(-10)
    })
  })

  test('names a Run whose Team ages queued work faster, not as one that has waited longer or was queued earlier', () => {
    const places = queuePlaces(now, [
      work('mine', { priority: 3, rootRunCreatedAt: hoursAgo(4), createdAt: hoursAgo(4) }),
      work('fast-a', { priority: 3, createdAt: hoursAgo(3), hoursPerPriorityLevel: 1 }),
      work('fast-b', { priority: 3, createdAt: hoursAgo(2), hoursPerPriorityLevel: 1 })
    ])

    expect(places.get('mine')).toMatchObject({
      position: 3,
      reason: expect.stringMatching(/^behind 2 Runs whose Teams age queued work faster/)
    })
  })

  test('says when to the minute', () => {
    const places = queuePlaces(now, [
      work('mine', { priority: 2, rootRunCreatedAt: hoursAgo(2), createdAt: hoursAgo(0.3), hoursPerPriorityLevel: 1 }),
      work('old', { priority: 2, createdAt: hoursAgo(4.2), hoursPerPriorityLevel: 1 })
    ])

    expect(places.get('mine')).toMatchObject({
      reason:
        'behind 1 Run queued earlier, moving up in 42 min as it waits; aging gives it a slot in 4 h 42 min, after the Run overdue before it',
      slotByAgingAt: hoursAgo(-4.7)
    })
  })

  test('reads as one line', () => {
    expect(queueWords({ position: 3, reason: 'behind 2 Runs already in progress' })).toBe(
      '#3 in the queue, behind 2 Runs already in progress'
    )
  })

  test('says that Runners keep giving a check back instead of its place, beside what else holds it', () => {
    const place = { position: 1, reason: 'next in line for a free Runner slot', givenBack: givenBackWords(4) }

    expect(queueWords(place)).toBe('Runners claimed it 4 times in a row and gave it back unfinished each time')
    expect(queueWords({ ...place, diskLow: 'Runner "ci" paused' })).toBe(
      'Runner "ci" paused; Runners claimed it 4 times in a row and gave it back unfinished each time'
    )
  })

  test('counts a check as kept being given back from its third time in a row', () => {
    expect([0, 1, 2, 3, 9].map(keepsBeingGivenBack)).toEqual([false, false, false, true, true])
  })

  test('says a Step waits on quota, and until when, instead of its place', () => {
    expect(
      queueWords({
        position: 1,
        reason: 'next in line for a free Runner slot',
        quotaUntil: '2026-11-23T12:00:00.000Z'
      })
    ).toBe('waiting on quota until 2026-11-23 12:00 UTC')
  })

  test('says a quota wait to the second, rounded up, unless it ends on a minute', () => {
    const until = (quotaUntil: string) => queueWords({ position: 1, reason: '', quotaUntil })

    expect(until('2026-11-23T12:00:59.000Z')).toBe('waiting on quota until 2026-11-23 12:00:59 UTC')
    expect(until('2026-11-23T12:00:58.200Z')).toBe('waiting on quota until 2026-11-23 12:00:59 UTC')
    expect(until('2026-11-23T12:00:59.200Z')).toBe('waiting on quota until 2026-11-23 12:01 UTC')
  })

  test('says both that a Step waits on quota and that no online Runner can run it', () => {
    expect(
      queueWords({
        position: 1,
        reason: '',
        unrunnable: 'Runner "laptop" has none of its Harnesses (claude)',
        quotaUntil: '2026-11-23T12:00:00.000Z'
      })
    ).toBe(
      'waiting on quota until 2026-11-23 12:00 UTC; no online Runner can run it: Runner "laptop" has none of its Harnesses (claude)'
    )
  })
})

describe('work no online Runner can run', () => {
  const outdated = { kind: 'capability', capability: 'deploy' } as const

  test('says so instead of its place, naming the Runners that reach it and the kitman each runs', () => {
    expect(
      queueWords({
        position: 1,
        reason: 'next in line for a free Runner slot',
        unrunnable: unrunnableWords([{ name: 'laptop', version: '0.10.93', lack: outdated }])
      })
    ).toBe('no online Runner can run it: Runner "laptop" runs kitman 0.10.93, which does not run deploys')
  })

  test('names every Runner that reaches it, and one whose version Kitman does not know', () => {
    const lack = { kind: 'capability', capability: 'measure' } as const

    expect(
      unrunnableWords([
        { name: 'laptop', version: '0.10.93', lack },
        { name: 'ci', lack }
      ])
    ).toBe('Runners "laptop" (kitman 0.10.93) and "ci" (kitman of unknown version) do not run measures')
  })

  test('says why each Runner cannot take an agent Step', () => {
    expect(
      unrunnableWords([
        { name: 'shared', lack: { kind: 'agent_steps' } },
        { name: 'laptop', lack: { kind: 'harness', harnesses: ['codex', 'claude'] } },
        { name: 'ci', lack: { kind: 'sandbox', sandbox: 'docker' } },
        { name: 'box', lack: { kind: 'harness', harnesses: [] } },
        { name: 'fenced', lack: { kind: 'sandbox', sandbox: 'host' } }
      ])
    ).toBe(
      'Runner "shared" takes no agent Steps; Runner "laptop" has none of its Harnesses (codex and claude); Runner "ci" has no docker sandbox; Runner "box" has no default Harness; Runner "fenced" does not run Steps on its host'
    )
  })

  test('names the provider sign-in a Runner lacks, beside any missing Harness, and a model that names no provider', () => {
    const signIns = [{ harness: 'opencode', provider: 'google-ai-plan' }]

    expect(
      unrunnableWords([
        { name: 'laptop', lack: { kind: 'harness', harnesses: [], signIns } },
        { name: 'ci', lack: { kind: 'harness', harnesses: ['codex', 'opencode'], signIns } },
        { name: 'box', lack: { kind: 'harness', harnesses: [], models: ['deepseek-v4.1-flash'] } }
      ])
    ).toBe(
      'Runner "laptop" is not signed in to google-ai-plan on opencode; Runner "ci" has none of its Harnesses (codex and opencode) and is not signed in to google-ai-plan on opencode; Runner "box" cannot launch deepseek-v4.1-flash, which names no provider'
    )
  })

  test("says a found deploy script waits for its requester's own Runner, or for a requester the Run lacks", () => {
    expect(unrunnableWords([], 'requester_runner_offline')).toBe(
      "only its requester's personal Runner runs its repository's deploy command, and none is online"
    )
    expect(unrunnableWords([], 'no_requester')).toBe(
      "only its requester's personal Runner runs its repository's deploy command, and its Run has no requester"
    )
  })
})

describe('work waiting while its Runners drain for an update', () => {
  test('says the Runner drains for an update instead of its place, with the Runs it waits for and when it switches', () => {
    expect(
      queueWords({
        position: 5,
        reason: 'behind 4 Runs already in progress',
        updating: updateDrainWords([
          {
            name: 'build-box',
            version: '0.14.2',
            until: '2026-11-28T15:43:00.000Z',
            waitingFor: [{ runId: 'run-1', loopId: 'build', taskKey: 'KIT-541' }]
          }
        ])
      })
    ).toBe(
      'Runner "build-box" is draining to update to kitman 0.14.2: it takes no work until KIT-541 build finishes, or, for agent Steps, until 2026-11-28 15:43 UTC'
    )
  })

  test('names each Run a Runner waits for, and every draining Runner', () => {
    expect(
      updateDrainWords([
        {
          name: 'laptop',
          version: '0.14.2',
          until: '2026-11-28T15:43:00.000Z',
          waitingFor: [
            { runId: 'run-1', loopId: 'build', taskKey: 'KIT-541' },
            { runId: 'run-2', loopId: 'release' }
          ]
        },
        { name: 'ci', version: '0.14.2', until: '2026-11-28T15:50:00.000Z', waitingFor: [] }
      ])
    ).toBe(
      'Runner "laptop" is draining to update to kitman 0.14.2: it takes no work until KIT-541 build and release finish, or, for agent Steps, until 2026-11-28 15:43 UTC; Runner "ci" is draining to update to kitman 0.14.2: it takes no work until it switches, by 2026-11-28 15:50 UTC'
    )
  })

  test('counts the Runs it waits for that the reader may not see, without naming them', () => {
    const until = '2026-11-28T15:43:00.000Z'

    expect(
      updateDrainWords([
        {
          name: 'laptop',
          version: '0.14.2',
          until,
          waitingFor: [{ runId: 'run-1', loopId: 'build', taskKey: 'KIT-541' }],
          othersWaitingFor: 2
        },
        { name: 'ci', version: '0.14.2', until, waitingFor: [], othersWaitingFor: 1 }
      ])
    ).toBe(
      'Runner "laptop" is draining to update to kitman 0.14.2: it takes no work until KIT-541 build and 2 other Runs finish, or, for agent Steps, until 2026-11-28 15:43 UTC; Runner "ci" is draining to update to kitman 0.14.2: it takes no work until 1 other Run finishes, or, for agent Steps, until 2026-11-28 15:43 UTC'
    )
  })
})

describe('work waiting while its Runners hold it back under host pressure', () => {
  test('names the Runner, its pressure and what it measured instead of its queue position', () => {
    expect(
      queueWords({
        position: 1,
        reason: 'next to claim',
        hostPressure: hostPressureWords([
          { name: 'build-box', holds: 'new work', pressure: [{ code: 'memory_pressure', reading: '7% RAM free' }] }
        ])
      })
    ).toBe(
      'Runner "build-box" is online but holds back new work because its host is under memory pressure (7% RAM free)'
    )
  })

  test('says only compute work is held back when the Runner still takes other work', () => {
    expect(
      hostPressureWords([
        {
          name: 'build-box',
          holds: 'compute work',
          pressure: [
            { code: 'host_overloaded', reading: 'other processes use 62% of the host CPU, CPU PSI some=31.0%' }
          ]
        }
      ])
    ).toBe(
      'Runner "build-box" is online but holds back compute work because other processes contend for its host CPU (other processes use 62% of the host CPU, CPU PSI some=31.0%)'
    )
  })

  test('says what each Runner holds back, and names a pressure reported without a reading', () => {
    expect(
      hostPressureWords([
        { name: 'build-box', holds: 'compute work', pressure: [{ code: 'host_overloaded' }] },
        { name: 'mk-laptop', holds: 'new work', pressure: [{ code: 'memory_pressure', reading: '4% RAM free' }] }
      ])
    ).toBe(
      'Runner "build-box" is online but holds back compute work because other processes contend for its host CPU; Runner "mk-laptop" is online but holds back new work because its host is under memory pressure (4% RAM free)'
    )
  })
})

describe('work waiting while its Runners paused claiming because disk is low', () => {
  test('says the Runner paused claiming because its disk is low instead of its queue position', () => {
    expect(
      queueWords({
        position: 2,
        reason: 'behind 1 Run queued earlier',
        diskLow: diskLowWords([{ name: 'build-box' }])
      })
    ).toBe('Runner "build-box" paused claiming work because its disk is low')
  })

  test('names multiple Runners paused because their disks are low', () => {
    expect(diskLowWords([{ name: 'laptop' }, { name: 'ci' }])).toBe(
      'Runners "laptop" and "ci" paused claiming work because their disks are low'
    )
  })
})

describe('work waiting for a slot every Runner able to run it holds', () => {
  test('counts the Runs that hold the slots, not the work queued ahead', () => {
    expect(
      queueWords({
        position: 2,
        reason: reasonWithSlotsHeld('behind 1 Run already in progress', [
          { name: 'build-box', slots: 8, runs: 5, pool: 'io' }
        ])
      })
    ).toBe('#2 in the queue, behind 1 Run already in progress; the 8 io slots of Runner "build-box" are held by 5 Runs')
  })

  test('names each full Runner, and leaves the reason alone when none is full', () => {
    expect(
      reasonWithSlotsHeld('next in line for a free Runner slot', [
        { name: 'laptop', slots: 1, runs: 1, pool: 'io' },
        { name: 'ci', slots: 2, runs: 2, pool: 'io' }
      ])
    ).toBe(
      'next in line for a free Runner slot; the 1 io slot of Runner "laptop" is held by 1 Run and the 2 io slots of Runner "ci" are held by 2 Runs'
    )
    expect(reasonWithSlotsHeld('behind 1 Run queued earlier', [])).toBe('behind 1 Run queued earlier')
  })

  test('says compute slots when compute work waits for them', () => {
    expect(
      reasonWithSlotsHeld('next in line for a free Runner slot', [
        { name: 'build-box', slots: 2, runs: 2, pool: 'compute' }
      ])
    ).toBe('next in line for a free Runner slot; the 2 compute slots of Runner "build-box" are held by 2 Runs')
  })

  test('names the Runs holding the slots that the reader may see, and counts the rest', () => {
    expect(
      reasonWithSlotsHeld('next in line for a free Runner slot', [
        {
          name: 'build-box',
          slots: 3,
          runs: 3,
          heldBy: [
            { runId: 'run-1', loopId: 'build', taskKey: 'KIT-974' },
            { runId: 'run-2', loopId: 'land' }
          ],
          pool: 'compute'
        }
      ])
    ).toBe(
      'next in line for a free Runner slot; the 3 compute slots of Runner "build-box" are held by 3 Runs: KIT-974 build, land and 1 other Run'
    )
    expect(
      reasonWithSlotsHeld('next in line for a free Runner slot', [
        {
          name: 'laptop',
          slots: 1,
          runs: 1,
          pool: 'io',
          heldBy: [{ runId: 'run-1', loopId: 'build', taskKey: 'KIT-981' }]
        }
      ])
    ).toBe('next in line for a free Runner slot; the 1 io slot of Runner "laptop" is held by 1 Run: KIT-981 build')
  })
})

describe('the slots of a pool that work could take, while its Runner’s accepting replicas have none free', () => {
  const replica = (pools: {
    readonly io?: readonly [slots: number | undefined, runs: readonly string[]]
    readonly compute?: readonly [slots: number | undefined, runs: readonly string[]]
  }) => {
    const [ioSlots, ioRuns] = pools.io ?? [8, []]
    const [computeSlots, computeRuns] = pools.compute ?? [2, []]

    return { pools: { io: { slots: ioSlots, runs: ioRuns }, compute: { slots: computeSlots, runs: computeRuns } } }
  }

  test('counts each replica as full on its own, and the distinct Runs across them', () => {
    expect(slotsHeld([replica({ io: [2, ['a', 'b']] }), replica({ io: [1, ['a']] })], 'io')).toEqual({
      pool: 'io',
      slots: 3,
      runs: 2,
      runIds: ['a', 'b']
    })
  })

  test('is undefined while one replica has room, though another holds more than a lowered limit', () => {
    expect(slotsHeld([replica({ io: [1, ['a', 'b', 'c']] }), replica({ io: [2, ['d']] })], 'io')).toBeUndefined()
  })

  test('is undefined for a replica with no limit, and for a Runner with no accepting replica', () => {
    expect(slotsHeld([replica({ io: [undefined, ['a', 'b']] })], 'io')).toBeUndefined()
    expect(slotsHeld([], 'io')).toBeUndefined()
  })

  test('counts each pool apart: full compute slots leave room for io work, and the other way round', () => {
    const verifying = replica({ compute: [2, ['a', 'b']] })
    const thinking = replica({ io: [2, ['a', 'b']] })

    expect(slotsHeld([verifying], 'compute')).toEqual({ pool: 'compute', slots: 2, runs: 2, runIds: ['a', 'b'] })
    expect(slotsHeld([verifying], 'io')).toBeUndefined()
    expect(slotsHeld([thinking], 'io')).toMatchObject({ slots: 2 })
    expect(slotsHeld([thinking], 'compute')).toBeUndefined()
  })

  test('counts exclusive work as holding every compute slot, and no io slot', () => {
    const measuring = { ...replica({ compute: [4, ['a']] }), exclusive: true as const }

    expect(slotsHeld([measuring], 'compute')).toEqual({ pool: 'compute', slots: 4, runs: 1, runIds: ['a'] })
    expect(slotsHeld([measuring], 'io')).toBeUndefined()
  })

  test('marks compute slots lowered by CPU contention, and never io slots', () => {
    const throttled = { ...replica({ io: [1, ['b']], compute: [1, ['a']] }), cpuThrottled: true as const }

    expect(slotsHeld([throttled], 'compute')).toMatchObject({ slots: 1, cpuThrottled: true })
    expect(slotsHeld([throttled], 'io')).not.toHaveProperty('cpuThrottled')
  })
})
