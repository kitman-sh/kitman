import { describe, expect, it } from 'bun:test'
import {
  actionsOfJournal,
  defineLoop,
  type DecisionWriteBackGrounds,
  scriptedFailure,
  testLoop,
  type RecordedEvent
} from '@kitman-sh/sdk/loop'
import type { RecordedWriteBack } from '@kitman/core/decision'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import { writeBackDecision, writeBackPrompt } from './pm-write-back'
import pmMission, { missionEventTypes } from './pm-mission'
import pm, { pmEventTypes } from './pm'

const baseGrounds: DecisionWriteBackGrounds = {
  decision: {
    id: 'dec-1',
    scopeType: 'mission',
    scopeId: 'mission-1',
    title: 'Use flat borders on cards',
    decision: 'Flat borders',
    rationale: 'Answered by a person.',
    choice: { optionId: 'flat', label: 'Flat borders' },
    kind: 'taste',
    questionId: 'q-1',
    noPm: false
  },
  question: {
    id: 'q-1',
    prompt: 'Should cards use flat borders or shadows?',
    optionDetails: [
      { id: 'flat', label: 'Flat borders', consequence: 'Crisper density on dense tables.' },
      { id: 'shadow', label: 'Drop shadows', consequence: 'Softer elevation.' }
    ]
  },
  conversation: [
    { by: 'person', words: 'Shadows look muddy in dark mode.' },
    { by: 'asker', words: 'Noted — switching recommendation to flat borders.' }
  ],
  mission: {
    id: 'mission-1',
    name: 'Inbox Polish',
    problem: 'Cards feel crowded.',
    promise: 'Every card scans cleanly in dark mode.',
    scope: { in: ['Card styling'], out: ['Navigation rail'] },
    tasks: [
      {
        id: 'task-1',
        key: 'UI-1',
        title: 'Refine card elevation',
        description: 'Update card surfaces.',
        promise: 'Cards match the design guide.',
        acceptanceCriteria: ['No muddy shadows'],
        outOfScope: ['Sidebar'],
        domain: 'frontend',
        stateCategory: 'unstarted',
        stateName: 'Todo'
      }
    ]
  },
  vision: {
    id: 'vision-1',
    name: 'Calm Workspace',
    description: 'Keep the UI quiet and readable.'
  },
  tasteMemories: [
    {
      id: 'mem-1',
      content: 'Prefer 1px hairline borders over drop shadows in dark mode.',
      scopeType: 'workspace',
      scopeId: 'ws-1',
      scopeLabel: 'Workspace'
    }
  ]
}

const writeBackHarness = defineLoop({
  id: 'write-back-test',
  version: '1.0.0',
  title: 'Write-back test harness',
  description: 'Runs writeBackDecision once.',
  input: Schema.Struct({ decisionId: Schema.String, scope: Schema.Literals(['mission', 'vision']) }),
  output: Schema.Struct({ done: Schema.Boolean }),
  agents: { pm: 'pm' },
  checkout: 'none',
  capabilities: ['agent_work'],
  run: ({ decisionId, scope }) =>
    writeBackDecision(decisionId, scope, '2026-12-31T10:00:00.000Z').pipe(Effect.as({ done: true }))
})

const event = (
  sequence: number,
  type: string,
  data: RecordedEvent['data'],
  correlation: RecordedEvent['correlation']
) =>
  ({
    sequence,
    id: `${type}:${sequence}`,
    type,
    occurredAt: '2026-12-31T10:00:00.000Z',
    correlation,
    data
  }) satisfies RecordedEvent

const factsOf = (activities: Parameters<typeof actionsOfJournal>[0]) =>
  actionsOfJournal(activities)
    .map(entry => entry.entry.fact)
    .filter(fact => fact !== undefined)

describe('writeBackPrompt', () => {
  it('renders Decision, Question, conversation, Mission/Tasks, Vision, and accepted Taste Memories with ids', () => {
    const prompt = writeBackPrompt(baseGrounds)

    expect(prompt).toContain('dec-1')
    expect(prompt).toContain('flat — Flat borders')
    expect(prompt).toContain('Should cards use flat borders or shadows?')
    expect(prompt).toContain('Shadows look muddy in dark mode.')
    expect(prompt).toContain('Problem: Cards feel crowded.')
    expect(prompt).toContain('Promise: Every card scans cleanly in dark mode.')
    expect(prompt).toContain('- in: Card styling')
    expect(prompt).toContain('- out: Navigation rail')
    expect(prompt).toContain('UI-1 (task-1)')
    expect(prompt).toContain('Calm Workspace (vision-1)')
    expect(prompt).toContain('mem-1 (Workspace): Prefer 1px hairline borders over drop shadows in dark mode.')
    expect(prompt).toContain('Propose a Taste Memory ONLY for taste no accepted one already holds.')
  })
})

describe('writeBackDecision', () => {
  it('runs write_back:<decisionId>, applies write-backs, and journals typed applied/refused facts', async () => {
    const recorded: RecordedWriteBack[] = [
      {
        kind: 'mission',
        status: 'applied',
        ids: ['mission-1'],
        fields: ['promise', 'scope'],
        at: '2026-12-31T10:00:00.000Z'
      },
      {
        kind: 'vision',
        status: 'refused',
        ids: [],
        code: 'write_back_warrant_required',
        reason: "A Vision's description changes only citing a person's Decision on that Vision",
        at: '2026-12-31T10:00:00.000Z'
      }
    ]

    const ran = await Effect.runPromise(
      testLoop(writeBackHarness, {
        input: { decisionId: 'dec-1', scope: 'mission' },
        hostSteps: {
          'write_back_grounds:dec-1': baseGrounds,
          'apply_write_back:dec-1': recorded
        },
        outputs: {
          'write_back:dec-1': {
            writeBacks: [
              {
                kind: 'mission',
                promise: 'Every card uses flat hairline borders.',
                scope: { in: ['Flat borders'], out: ['Drop shadows'] }
              },
              {
                kind: 'vision',
                description: 'Should be refused on a mission decision.'
              }
            ],
            reason: 'Align mission promise and scope with the choice.'
          }
        }
      })
    )

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(ran.steps.map(step => step.name)).toContain('write_back_grounds:dec-1')
    expect(ran.steps.map(step => step.name)).toContain('apply_write_back:dec-1')
    expect(ran.steps.map(step => step.name)).toContain('write_back:dec-1')

    expect(factsOf(ran.journal.activities)).toEqual([
      {
        kind: 'write_back_applied',
        decisionId: 'dec-1',
        writeBackKind: 'mission',
        missionId: 'mission-1',
        fields: ['promise', 'scope']
      },
      {
        kind: 'write_back_refused',
        decisionId: 'dec-1',
        writeBackKind: 'vision',
        missionId: 'mission-1',
        cause: {
          kind: 'refused',
          detail: "A Vision's description changes only citing a person's Decision on that Vision",
          rule: 'write_back_warrant_required'
        }
      }
    ])
  })

  it('journals write_back_skipped when the PM returns no write-backs with a reason', async () => {
    const ran = await Effect.runPromise(
      testLoop(writeBackHarness, {
        input: { decisionId: 'dec-2', scope: 'mission' },
        hostSteps: {
          'write_back_grounds:dec-2': { ...baseGrounds, decision: { ...baseGrounds.decision, id: 'dec-2' } }
        },
        outputs: {
          'write_back:dec-2': {
            writeBacks: [],
            reason: 'Taste memory mem-1 already covers this preference.'
          }
        }
      })
    )

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(ran.steps.map(step => step.name)).not.toContain('apply_write_back:dec-2')
    expect(factsOf(ran.journal.activities)).toEqual([
      {
        kind: 'write_back_skipped',
        decisionId: 'dec-2',
        missionId: 'mission-1',
        detail: 'Taste memory mem-1 already covers this preference.'
      }
    ])
  })

  it('skips cleanly when Kitman reports not_the_pm', async () => {
    const ran = await Effect.runPromise(
      testLoop(writeBackHarness, {
        input: { decisionId: 'dec-3', scope: 'mission' },
        hostSteps: {
          'write_back_grounds:dec-3': scriptedFailure('Only the Mission PM writes back', 'not_the_pm')
        }
      })
    )

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(ran.steps.map(step => step.name)).not.toContain('write_back:dec-3')
    expect(factsOf(ran.journal.activities)).toEqual([])
  })

  it('wires decision.recorded in both pm-mission and pm event subscriptions', () => {
    expect(missionEventTypes).toContain('decision.recorded')
    expect(pmEventTypes).toContain('decision.recorded')
  })

  it('triggers write_back:<decisionId> from pm-mission on mission-scoped decision.recorded', async () => {
    const ran = await Effect.runPromise(
      testLoop(pmMission, {
        input: { missionId: 'mission-1', after: 0 },
        hostSteps: {
          mission: {
            id: 'mission-1',
            name: 'Inbox Polish',
            status: 'active',
            gateReady: false,
            progress: { completed: 0, total: 1 },
            releaseTrigger: 'merge',
            may: { updateTargetDate: false, moveGateToPickup: false }
          },
          catch_up: { failedRuns: [], openQuestions: [] },
          'write_back_grounds:dec-1': baseGrounds,
          'apply_write_back:dec-1': [
            {
              kind: 'task_filed',
              status: 'applied',
              ids: ['task-new'],
              fields: ['backlog'],
              at: '2026-12-31T10:00:00.000Z'
            }
          ]
        },
        recordedEvents: [
          event(
            1,
            'decision.recorded',
            { decisionId: 'dec-1', scopeType: 'mission', scopeId: 'mission-1', missionId: 'mission-1' },
            { missionId: 'mission-1' }
          ),
          event(
            2,
            'decision.recorded',
            {
              decisionId: 'dec-vision',
              scopeType: 'vision',
              scopeId: 'vision-1',
              missionId: 'mission-1',
              visionId: 'vision-1'
            },
            { missionId: 'mission-1', visionId: 'vision-1' }
          ),
          event(3, 'mission.completed', { missionId: 'mission-1' }, { missionId: 'mission-1' })
        ],
        outputs: {
          'write_back:dec-1': {
            writeBacks: [
              {
                kind: 'task_filed',
                title: 'Update card border guide',
                promise: 'Design guide documents flat hairline borders.',
                outOfScope: ['Runtime changes'],
                acceptanceCriteria: ['Guide updated'],
                domain: 'design'
              }
            ]
          }
        }
      })
    )

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(ran.steps.map(step => step.name)).toContain('write_back_grounds:dec-1')
    expect(ran.steps.map(step => step.name)).toContain('apply_write_back:dec-1')
    expect(ran.steps.map(step => step.name)).not.toContain('write_back_grounds:dec-vision')
    expect(
      factsOf(ran.journal.activities).some(fact => fact.kind === 'write_back_applied' && fact.decisionId === 'dec-1')
    ).toBe(true)
  })

  it('triggers write_back:<decisionId> from pm on vision-scoped decision.recorded', async () => {
    const ran = await Effect.runPromise(
      testLoop(pm, {
        input: { visionId: 'vision-1' },
        hostSteps: {
          missions: { missions: [], cursor: 0 },
          'write_back_grounds:dec-v1': {
            ...baseGrounds,
            decision: {
              ...baseGrounds.decision,
              id: 'dec-v1',
              scopeType: 'vision',
              scopeId: 'vision-1'
            }
          },
          'apply_write_back:dec-v1': [
            {
              kind: 'vision',
              status: 'applied',
              ids: ['vision-1'],
              fields: ['description'],
              at: '2026-12-31T10:00:00.000Z'
            }
          ]
        },
        recordedEvents: [
          event(
            1,
            'decision.recorded',
            {
              decisionId: 'dec-mission',
              scopeType: 'mission',
              scopeId: 'mission-1',
              missionId: 'mission-1',
              visionId: 'vision-1'
            },
            { missionId: 'mission-1', visionId: 'vision-1' }
          ),
          event(
            2,
            'decision.recorded',
            { decisionId: 'dec-v1', scopeType: 'vision', scopeId: 'vision-1', visionId: 'vision-1' },
            { visionId: 'vision-1' }
          ),
          event(
            3,
            'vision.status_changed',
            { visionId: 'vision-1', from: 'active', to: 'completed' },
            { visionId: 'vision-1' }
          )
        ],
        outputs: {
          'write_back:dec-v1': {
            writeBacks: [{ kind: 'vision', description: 'Calm, flat-bordered dark mode workspace.' }]
          }
        }
      })
    )

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(ran.steps.map(step => step.name)).toContain('write_back_grounds:dec-v1')
    expect(ran.steps.map(step => step.name)).toContain('apply_write_back:dec-v1')
    expect(ran.steps.map(step => step.name)).not.toContain('write_back_grounds:dec-mission')
    expect(
      factsOf(ran.journal.activities).some(fact => fact.kind === 'write_back_applied' && fact.decisionId === 'dec-v1')
    ).toBe(true)
  })
})
