import { describe, expect, test } from 'vitest'
import { agedUrgency, compareClaimOrder, queuePlaces, queueWords, unrunnableWords, type QueuedWork } from './run-queue'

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

  test('serves an old Run with no priority ahead of a newer urgent one once it has waited long enough', () => {
    const queue = [
      work('untracked', { rootRunCreatedAt: hoursAgo(8), createdAt: hoursAgo(8), hoursPerPriorityLevel: 2 }),
      work('urgent', { priority: 1, rootRunCreatedAt: hoursAgo(1), createdAt: hoursAgo(1), hoursPerPriorityLevel: 2 })
    ]

    expect(ordered(queue).map(entry => entry.id)).toEqual(['untracked', 'urgent'])
    expect(queuePlaces(now, queue).get('urgent')).toEqual({ position: 2, reason: 'behind 1 Run queued earlier' })
  })

  test('serves work of Runs in progress, then Runs finishing a ChangeRequest, then new Runs by urgency, then age', () => {
    const queue = [
      work('new-untracked', { rootRunCreatedAt: hoursAgo(9) }),
      work('new-normal-older', { priority: 3, rootRunCreatedAt: hoursAgo(6) }),
      work('new-normal', { priority: 3, rootRunCreatedAt: hoursAgo(4) }),
      work('new-urgent', { priority: 1, rootRunCreatedAt: hoursAgo(1) }),
      work('shepherd', { rank: 'finishing', rootRunCreatedAt: hoursAgo(0.5) }),
      work('review-step', { rank: 'in_progress', priority: 4, rootRunCreatedAt: hoursAgo(0.2) })
    ]

    expect(ordered(queue).map(entry => entry.id)).toEqual([
      'review-step',
      'shepherd',
      'new-urgent',
      'new-normal-older',
      'new-normal',
      'new-untracked'
    ])
  })

  test('serves work of Runs shipping merged work, a Release or a Shepherd holding the merge turn, ahead of every Build', () => {
    const queue = [
      work('build-step', { rank: 'in_progress', priority: 1, rootRunCreatedAt: hoursAgo(9) }),
      work('shepherd-waiting', { rank: 'finishing', priority: 1 }),
      work('new-build', { priority: 1, rootRunCreatedAt: hoursAgo(9) }),
      work('release', { rank: 'shipping', rootRunCreatedAt: hoursAgo(0.5) }),
      work('merging-shepherd', { rank: 'shipping', priority: 4, rootRunCreatedAt: hoursAgo(0.2) })
    ]

    expect(ordered(queue).map(entry => entry.id)).toEqual([
      'merging-shepherd',
      'release',
      'build-step',
      'shepherd-waiting',
      'new-build'
    ])
    expect(queuePlaces(now, queue).get('build-step')).toEqual({
      position: 3,
      reason: 'behind 2 Runs shipping merged work'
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

describe('a place in the queue', () => {
  test('says what is ahead, by why it goes first', () => {
    const places = queuePlaces(now, [
      work('mine', { priority: 3, rootRunCreatedAt: hoursAgo(2) }),
      work('older-same', { priority: 3, rootRunCreatedAt: hoursAgo(5) }),
      work('urgent', { priority: 1 }),
      work('shepherd', { rank: 'finishing' }),
      work('step-1', { rank: 'in_progress' }),
      work('step-2', { rank: 'in_progress', createdAt: hoursAgo(0.5) })
    ])

    expect(places.get('mine')).toEqual({
      position: 6,
      reason:
        'behind 2 Runs already in progress, 1 Run finishing a ChangeRequest, 1 Run of a more urgent Task, 1 Run queued earlier, moving up in 47 h as it waits',
      movesUpAt: hoursAgo(-47)
    })
    expect(places.get('step-1')).toEqual({ position: 1, reason: 'next in line for a free Runner slot' })
    expect(places.get('step-2')).toEqual({ position: 2, reason: 'behind 1 Run queued earlier' })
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
      reason: 'behind 1 Run already in progress, 1 Run of a more urgent Task, moving up in 95 h as it waits',
      movesUpAt: hoursAgo(-95)
    })
    expect(places.get('build-docs')).toEqual({ position: 1, reason: 'next in line for a free Runner slot' })
  })

  test('says when waiting will move it ahead of a Run of a more urgent Task', () => {
    const places = queuePlaces(now, [
      work('mine', { rootRunCreatedAt: hoursAgo(1), createdAt: hoursAgo(1), hoursPerPriorityLevel: 2 }),
      work('normal', { priority: 3, rootRunCreatedAt: now, createdAt: now, hoursPerPriorityLevel: 2 }),
      work('urgent', { priority: 1, rootRunCreatedAt: hoursAgo(0.1), createdAt: now, hoursPerPriorityLevel: 2 })
    ])

    // Both age, so 'mine' catches 'normal' only at the most urgent level, where the older Run goes first.
    expect(places.get('mine')).toEqual({
      position: 3,
      reason: 'behind 2 Runs of more urgent Tasks, moving up in 7 h as it waits',
      movesUpAt: hoursAgo(-7)
    })
    expect(places.get('normal')).toEqual({ position: 2, reason: 'behind 1 Run of a more urgent Task' })
  })

  test('says when to the minute', () => {
    const places = queuePlaces(now, [
      work('mine', { priority: 2, createdAt: hoursAgo(0.3), hoursPerPriorityLevel: 1 }),
      work('urgent', { priority: 1, rootRunCreatedAt: now, createdAt: now })
    ])

    expect(places.get('mine')).toMatchObject({
      reason: 'behind 1 Run of a more urgent Task, moving up in 42 min as it waits'
    })
  })

  test('reads as one line', () => {
    expect(queueWords({ position: 3, reason: 'behind 2 Runs already in progress' })).toBe(
      '#3 in the queue, behind 2 Runs already in progress'
    )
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
        { name: 'box', lack: { kind: 'harness', harnesses: [] } }
      ])
    ).toBe(
      'Runner "shared" takes no agent Steps; Runner "laptop" has none of its Harnesses (codex and claude); Runner "ci" has no docker sandbox; Runner "box" has no default Harness'
    )
  })

  test("says a found deploy script waits for its requester's own Runner, or for a requester the Run lacks", () => {
    expect(unrunnableWords([], 'requester_runner_offline')).toBe(
      "only its requester's personal Runner runs its .kitman/deploy, and none is online"
    )
    expect(unrunnableWords([], 'no_requester')).toBe(
      "only its requester's personal Runner runs its .kitman/deploy, and its Run has no requester"
    )
  })
})
