import { describe, expect, it } from '@effect/vitest'
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { IntentNotAmendable } from './errors'
import { Intents, IntentsLive } from './intents'
import { IntentStore, RunFacts, StandingConstraintStore, type IntentRecord, type RunFact } from './ports'

const task = {
  title: 'ENG-1 Login',
  description: 'Users cannot log in.',
  promise: 'People log in',
  acceptanceCriteria: ['Login works'],
  outOfScope: ['SSO']
}

const child: RunFact = {
  id: 'child-1',
  workspaceId: 'workspace-1',
  loop: 'review',
  parentRunId: 'parent-1',
  settled: false,
  completed: false,
  closed: false,
  routing: 'background',
  planOutOfScope: [],
  intent: 'task',
  task
}

/** `whileLocking` stands for another writer that held the Run's Intent lock and committed before it was taken. */
const intentsLayer = (
  facts: readonly RunFact[],
  records: IntentRecord[] = [],
  whileLocking: (runId: string) => void = () => undefined
) => {
  const latest = (runId: string) => records.findLast(record => record.runId === runId)

  return IntentsLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(IntentStore)({
          latest: runId => Effect.succeed(latest(runId)),
          history: runId => Effect.succeed(records.filter(record => record.runId === runId)),
          append: record => Effect.sync(() => void records.push(record)),
          lock: () => Effect.void,
          appendNext: (runId, next) =>
            Effect.gen(function* () {
              whileLocking(runId)
              const record = yield* next(latest(runId))

              if (record !== undefined) records.push(record)

              return record
            })
        }),
        Layer.succeed(RunFacts)({
          run: runId => {
            const fact = facts.find(candidate => candidate.id === runId)

            return fact === undefined ? Effect.die(`no Run ${runId}`) : Effect.succeed(fact)
          },
          goingOnTask: taskId =>
            Effect.succeed(
              facts.flatMap(fact =>
                fact.taskId === taskId && fact.parentRunId === undefined && !fact.settled ? [fact.id] : []
              )
            )
        }),
        Layer.succeed(StandingConstraintStore)({
          list: () => Effect.succeed([]),
          add: () => Effect.die('not added'),
          remove: () => Effect.succeed(false)
        })
      )
    )
  )
}

describe('Intents.seed', () => {
  it.effect('seeds a Child Run whose parent has no Intent to its call, with nothing of its Task', () =>
    Effect.gen(function* () {
      const intents = yield* Intents

      const { intent } = yield* intents.seed({
        runId: child.id,
        launchConstraints: [],
        author: { actorType: 'system', actorId: 'kitman' }
      })

      expect(intent.doneWhen).toEqual([])
      expect(intent.goal).toBe(
        "Do the review work its parent Run's call input asks for, and report in its Output the result of that work on what the call input names."
      )
      expect([intent.goal, ...intent.constraints.map(constraint => constraint.text)].join('\n')).not.toMatch(
        /ENG-1|log in|Login works|SSO/
      )
    }).pipe(Effect.provide(intentsLayer([child])))
  )

  const parentRun: RunFact = {
    id: 'parent-1',
    workspaceId: 'workspace-1',
    teamId: 'security',
    privateTeam: true,
    loop: 'build',
    settled: false,
    completed: false,
    closed: false,
    routing: 'background',
    planOutOfScope: [],
    intent: 'task'
  }

  const parentRecord: IntentRecord = {
    runId: 'parent-1',
    intent: {
      version: 1,
      goal: 'Rotate the leaked signing key',
      doneWhen: [],
      constraints: [],
      corrections: true,
      removedConstraintIds: []
    },
    change: 'Seeded',
    author: { actorType: 'system', actorId: 'kitman' },
    at: DateTime.toDateUtc(DateTime.makeUnsafe('2026-12-03T10:00:00.000Z'))
  }

  const seedChild = Effect.flatMap(Intents, intents =>
    intents.seed({ runId: child.id, launchConstraints: [], author: { actorType: 'system', actorId: 'kitman' } })
  )

  it.effect("keeps a private Team parent's goal out of a Child Run in another Team", () =>
    Effect.gen(function* () {
      const { intent } = yield* seedChild

      expect(intent.goal).not.toContain('signing key')
      expect(intent.goal).not.toContain('The parent Run works toward')
    }).pipe(Effect.provide(intentsLayer([{ ...child, teamId: 'platform' }, parentRun], [parentRecord])))
  )

  it.effect("quotes a private Team parent's goal in a Child Run of the same Team", () =>
    Effect.gen(function* () {
      const { intent } = yield* seedChild

      expect(intent.goal).toContain('The parent Run works toward:\n\nRotate the leaked signing key')
    }).pipe(Effect.provide(intentsLayer([{ ...child, teamId: 'security' }, parentRun], [parentRecord])))
  )

  it.effect("seeds a top-level Run from its Loop's declared goal and list", () =>
    Effect.gen(function* () {
      const intents = yield* Intents

      const { intent } = yield* intents.seed({
        runId: 'release-1',
        launchConstraints: [],
        author: { actorType: 'system', actorId: 'kitman' }
      })

      expect(intent).toMatchObject({ goal: 'Ship it', doneWhen: ['Deployed'] })
    }).pipe(
      Effect.provide(
        intentsLayer([
          {
            id: 'release-1',
            workspaceId: 'workspace-1',
            loop: 'release',
            settled: false,
            completed: false,
            closed: false,
            routing: 'background',
            planOutOfScope: [],
            intent: { goal: 'Ship it', doneWhen: ['Deployed'] },
            task
          }
        ])
      )
    )
  )
})

describe('Intents.amend and Intents.followCriteria', () => {
  const author = { actorType: 'human', actorId: 'ada' }
  const at = DateTime.toDateUtc(DateTime.makeUnsafe('2026-12-03T10:00:00.000Z'))

  const build: RunFact = {
    id: 'build-1',
    workspaceId: 'workspace-1',
    loop: 'build',
    taskId: 'task-1',
    deliveryOwnerUserId: 'ada',
    settled: false,
    completed: false,
    closed: false,
    routing: 'background',
    planOutOfScope: [],
    intent: 'task',
    task
  }

  const version = (runId: string, n: number, change: Partial<IntentRecord['intent']>, said: string): IntentRecord => ({
    runId,
    intent: {
      version: n,
      goal: 'ENG-1 Login',
      doneWhen: ['Login works'],
      constraints: [],
      corrections: true,
      removedConstraintIds: [],
      ...change
    },
    change: said,
    author,
    at
  })

  it.effect('amends the version appendNext hands it, not one read before the lock', () => {
    const records = [version('build-1', 1, {}, 'Seeded')]

    return Effect.gen(function* () {
      const intents = yield* Intents
      const before = yield* intents.current('build-1')

      const record = yield* intents.amend({
        runId: 'build-1',
        amendment: { kind: 'set_goal', goal: 'People log in with SSO' },
        author,
        userId: 'ada'
      })

      expect(before?.intent.version).toBe(1)
      expect(record.intent).toMatchObject({ version: 3, goal: 'People log in with SSO', doneWhen: ['SSO works'] })
    }).pipe(
      Effect.provide(
        intentsLayer([build], records, runId => {
          if (records.length === 1)
            records.push(version(runId, 2, { doneWhen: ['SSO works'] }, 'Acceptance criteria changed on the Task'))
        })
      )
    )
  })

  it.effect("follows the Task's criteria on the version appendNext hands it, keeping an amended goal", () => {
    const records = [version('build-1', 1, {}, 'Seeded')]

    return Effect.gen(function* () {
      const intents = yield* Intents

      const appended = yield* intents.followCriteria({
        taskId: 'task-1',
        acceptanceCriteria: [' SSO works ', ''],
        author
      })

      expect(appended).toEqual([
        {
          runId: 'build-1',
          intent: { ...records[1]?.intent, version: 3, doneWhen: ['SSO works'] },
          change: 'Acceptance criteria changed on the Task',
          author,
          at: expect.any(Date)
        }
      ])
    }).pipe(
      Effect.provide(
        intentsLayer([build], records, runId => {
          if (records.length === 1) records.push(version(runId, 2, { goal: 'People log in with SSO' }, 'Set the goal'))
        })
      )
    )
  })

  it.effect('refuses an amendment once the Run settled while it waited for the lock', () => {
    const facts = [build]
    const records = [version('build-1', 1, {}, 'Seeded')]

    return Effect.gen(function* () {
      const intents = yield* Intents

      const refused = yield* Effect.flip(
        intents.amend({ runId: 'build-1', amendment: { kind: 'set_goal', goal: 'Other' }, author, userId: 'ada' })
      )

      expect(refused).toBeInstanceOf(IntentNotAmendable)
      expect(records).toHaveLength(1)
    }).pipe(
      Effect.provide(
        intentsLayer(facts, records, () => {
          facts[0] = { ...build, settled: true }
        })
      )
    )
  })

  it.effect('adds no version to a Run that is settled, closed, a Child Run, or declares its own goal', () => {
    const { intent: _, ...undeclared } = build

    const others: readonly RunFact[] = [
      { ...build, id: 'settled', settled: true },
      { ...build, id: 'closed', closed: true },
      { ...build, id: 'child', parentRunId: 'build-1' },
      { ...build, id: 'declared', intent: { goal: 'Ship it', doneWhen: ['Deployed'] } },
      { ...undeclared, id: 'undeclared' }
    ]

    const records = others.map(fact => version(fact.id, 1, {}, 'Seeded'))

    return Effect.gen(function* () {
      const intents = yield* Intents

      expect(yield* intents.followCriteria({ taskId: 'task-1', acceptanceCriteria: ['SSO works'], author })).toEqual([])
      expect(records).toHaveLength(others.length)
    }).pipe(Effect.provide(intentsLayer(others, records)))
  })

  it.effect('gives each going Run on the Task its own version, and none for a whitespace-only change', () => {
    const records = [version('build-1', 1, {}, 'Seeded'), version('build-2', 1, {}, 'Seeded')]

    return Effect.gen(function* () {
      const intents = yield* Intents

      expect(
        yield* intents.followCriteria({ taskId: 'task-1', acceptanceCriteria: [' Login works', ' '], author })
      ).toEqual([])

      const appended = yield* intents.followCriteria({ taskId: 'task-1', acceptanceCriteria: ['SSO works'], author })

      expect(appended.map(record => [record.runId, record.intent.version, record.intent.doneWhen])).toEqual([
        ['build-1', 2, ['SSO works']],
        ['build-2', 2, ['SSO works']]
      ])
    }).pipe(Effect.provide(intentsLayer([build, { ...build, id: 'build-2' }], records)))
  })
})
