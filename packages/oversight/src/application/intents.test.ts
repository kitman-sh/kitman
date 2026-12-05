import { describe, expect, it } from '@effect/vitest'
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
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

const intentsLayer = (facts: readonly RunFact[], records: IntentRecord[] = []) => {
  return IntentsLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(IntentStore)({
          latest: runId => Effect.succeed(records.findLast(record => record.runId === runId)),
          history: runId => Effect.succeed(records.filter(record => record.runId === runId)),
          append: record => Effect.sync(() => void records.push(record))
        }),
        Layer.succeed(RunFacts)({
          run: runId => {
            const fact = facts.find(candidate => candidate.id === runId)

            return fact === undefined ? Effect.die(`no Run ${runId}`) : Effect.succeed(fact)
          }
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
