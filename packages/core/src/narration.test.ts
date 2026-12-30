import { describe, expect, it } from 'vitest'
import { idsNamedIn, kitmanActorIds, type EntityRef } from './entity-ref'
import { narrateEvents, narratePmFacts, narrateRunEvent, narrateTaskChange, pmFactDetails } from './narration'

const task = (id: string, key: string, name: string): EntityRef => ({ id, kind: 'task', key, name })

const state = (id: string, name: string): EntityRef => ({ id, kind: 'workflow_state', name })

const ada: EntityRef = { id: 'ada', kind: 'person', name: 'Ada' }

const build: EntityRef = { id: 'run-1', kind: 'run', name: 'Build', taskKey: 'KIT-1' }

const fixLogin = task('t1', 'KIT-1', 'Fix login')

const states = [state('backlog', 'Backlog'), state('ready', 'Ready')]

const hidden = (id: string, kind: EntityRef['kind']): EntityRef => ({ id, kind, name: null, hidden: true })

const moved = { taskId: 't1', fromStateId: 'backlog', toStateId: 'ready' }

describe('narrating Events', () => {
  it('says which Task moved between which states', () => {
    expect(narrateEvents([{ type: 'task.state_changed', data: moved, refs: [fixLogin, ...states] }])).toBe(
      'KIT-1 Fix login moved from Backlog to Ready'
    )
  })

  it('says how many Tasks made the same move, and only the number when their moves differ', () => {
    const event = { type: 'task.state_changed', data: moved, refs: [fixLogin, ...states] }
    const back = { ...event, data: { taskId: 't1', fromStateId: 'ready', toStateId: 'backlog' } }

    expect(narrateEvents([event, event, event])).toBe('3 Tasks moved from Backlog to Ready')
    expect(narrateEvents([event, back])).toBe('2 Tasks moved')
  })

  it('says a Run asked a question', () => {
    expect(
      narrateEvents([{ type: 'run.question_asked', data: { runId: 'run-1', questionId: 'q' }, refs: [build] }])
    ).toBe('The Build Run on KIT-1 asked a question')
  })

  it.each([
    ['completed', 'The Build Run on KIT-1 finished'],
    ['failed', 'The Build Run on KIT-1 failed'],
    ['canceled', 'The Build Run on KIT-1 was stopped']
  ])('says how a Run finished: %s', (status, sentence) => {
    expect(narrateEvents([{ type: 'run.settled', data: { runId: 'run-1', status }, refs: [build] }])).toBe(sentence)
  })

  it('names what an unknown Event type is about, and never the type', () => {
    const event = { type: 'gizmo.frobnicated', data: { taskId: 't1' } }

    expect(narrateEvents([{ ...event, refs: [fixLogin, ada] }])).toBe('Something happened to KIT-1 Fix login and Ada')
    expect(narrateEvents([{ ...event, refs: [hidden('t1', 'task')] }])).toBe('Something happened to a Task')
    expect(narrateEvents([{ ...event, refs: [] }])).toBe('Something happened')
    expect(narrateEvents([{ ...event, type: 'constructor', refs: [] }])).toBe('Something happened')
  })

  it('names who completed a Mission, and only the Mission when it completed on its own', () => {
    const launch: EntityRef = { id: 'm1', kind: 'mission', name: 'Launch' }
    const byAda = { missionId: 'm1', by: 'person', personId: 'ada' }

    expect(idsNamedIn(byAda, 'mission.completed')).toEqual([
      { kind: 'mission', id: 'm1' },
      { kind: 'person', id: 'ada' }
    ])
    expect(narrateEvents([{ type: 'mission.completed', data: byAda, refs: [launch, ada] }])).toBe(
      'Ada completed the Mission Launch'
    )
    expect(narrateEvents([{ type: 'mission.completed', data: { missionId: 'm1', by: 'auto' }, refs: [launch] }])).toBe(
      'The Mission Launch completed'
    )
  })

  it('says someone and a Vision where the reader may not see the person and the Vision', () => {
    expect(
      narrateEvents([
        {
          type: 'vision.shape_requested',
          data: { visionId: 'v1', requestedBy: 'ada' },
          refs: [hidden('v1', 'vision'), hidden('ada', 'person')]
        }
      ])
    ).toBe('Someone asked the PM to propose Missions for a Vision')
  })
})

describe('narrating PM facts', () => {
  const release = { kind: 'released', ...moved, cause: { kind: 'nothing-blocks' } } as const

  it('says what the PM released, from where to where and why', () => {
    const item = { fact: release, refs: [fixLogin, ...states] }

    expect(narratePmFacts([item])).toBe('PM released KIT-1 Fix login from Backlog to Ready: nothing blocks it')
    expect(narratePmFacts([item, item, item, item, item, item])).toBe(
      'PM released 6 Tasks from Backlog to Ready: nothing blocks them'
    )
  })

  it('says a question it skipped was no longer its to answer, which holds for one still open', () => {
    const skipped = {
      fact: { kind: 'skipped', questionId: 'q1', cause: { kind: 'refused', detail: "The PM's turn ended" } },
      refs: []
    } as const

    expect(narratePmFacts([skipped])).toBe("PM left a question alone: it was no longer the PM's to answer")
    expect(narratePmFacts([skipped, skipped])).toBe("PM left 2 questions alone: they were no longer the PM's to answer")
  })

  it('gives one cause of several facts in the plural', () => {
    const ended = { kind: 'partial', summary: 'CI is red' } as const

    const retried = {
      fact: { kind: 'retried', runId: 'run-1', ended, cause: { kind: 'failed' } },
      refs: [build]
    } as const

    const paused = {
      fact: { kind: 'child_paused', missionId: 'm1', childRunId: 'c1', cause: { kind: 'mission-paused' } },
      refs: []
    } as const

    expect(narratePmFacts([retried])).toBe('PM retried the Build Run on KIT-1: it failed')
    expect(narratePmFacts([retried, retried])).toBe('PM retried 2 Runs: they failed')
    expect(narratePmFacts([paused, paused])).toBe('PM paused its work on 2 Missions: the Missions were paused')
  })

  it('says a Task was released where the reader may not see it', () => {
    expect(narratePmFacts([{ fact: release, refs: [hidden('t1', 'task'), ...states] }])).toBe(
      'PM released a Task from Backlog to Ready: nothing blocks it'
    )
  })

  it('says a Run started, and on what', () => {
    expect(
      narratePmFacts([
        {
          fact: {
            kind: 'run_started',
            runId: 'run-1',
            taskId: 't1',
            startedRunId: 'run-2',
            loop: 'conductor',
            ended: { kind: 'partial', summary: 'CI is red' },
            cause: { kind: 'event', eventType: 'run.partial' }
          },
          refs: [build, fixLogin, { id: 'run-2', kind: 'run', name: 'Conductor', taskKey: 'KIT-1' }]
        }
      ])
    ).toBe('PM started the Conductor Run on KIT-1: the Build Run on KIT-1 left work unfinished')
  })

  it('says what kind of Event it read, not its type', () => {
    const read = {
      fact: { kind: 'read', cause: { kind: 'event', eventType: 'task.state_changed' }, taskId: 't1' },
      refs: [fixLogin]
    } as const

    expect(narratePmFacts([read])).toBe('PM read a Task change on KIT-1 Fix login')
    expect(narratePmFacts([read, read])).toBe('PM read 2 Task changes')
    expect(
      narratePmFacts([{ ...read, fact: { ...read.fact, cause: { kind: 'event', eventType: 'gizmo.frobnicated' } } }])
    ).toBe('PM read an update on KIT-1 Fix login')
  })

  it('says that work of a Mission landed, one landing or more', () => {
    const cause = { kind: 'event', eventType: 'mission.land_merged' } as const
    const read = { fact: { kind: 'read', cause, taskId: 't1' }, refs: [fixLogin] } as const

    expect(narratePmFacts([read])).toBe('PM read a landing on the default branch on KIT-1 Fix login')
    expect(narratePmFacts([read, read])).toBe('PM read 2 landings on the default branch')
  })

  it('says why it drives a Mission again: its Run failed, or the PM is newer since', () => {
    const launch: EntityRef = { id: 'm1', kind: 'mission', name: 'Launch' }

    const failed = {
      fact: {
        kind: 'child_started',
        missionId: 'm1',
        childRunId: 'run-2',
        cause: { kind: 'child-failed', runId: 'run-1', detail: 'raw words' }
      },
      refs: [launch, build]
    } as const

    const newer = {
      fact: { kind: 'child_started', missionId: 'm1', childRunId: 'run-2', cause: { kind: 'newer-version' } },
      refs: [launch]
    } as const

    expect(narratePmFacts([failed])).toBe(
      'PM started driving the Mission Launch: the Build Run on KIT-1, which drove it, failed'
    )
    expect(narratePmFacts([failed, failed])).toBe('PM started driving 2 Missions: the Runs that drove them failed')
    expect(narratePmFacts([newer])).toBe(
      'PM started driving the Mission Launch: the Run that drove it failed, and the PM has a newer version since'
    )
    expect(narratePmFacts([newer, newer])).toBe(
      'PM started driving 2 Missions: the Runs that drove them failed, and the PM has a newer version since'
    )
  })

  it('keeps the raw words of Kitman, a failure and a legacy action out of the sentence', () => {
    const ended = { kind: 'failed', errorClass: 'StepFailed', step: 'rallied/verify', summary: 'raw words' } as const

    expect(
      narratePmFacts([
        {
          fact: {
            kind: 'asked',
            runId: 'run-1',
            questionId: 'q1',
            ended,
            cause: { kind: 'refused', detail: 'run_not_resumable: raw words' }
          },
          refs: [build]
        }
      ])
    ).toBe('PM asked a person how the Build Run on KIT-1 goes on: Kitman refused its own attempt')
    expect(narratePmFacts([{ fact: { kind: 'legacy', text: 'raw words' }, refs: [fixLogin] }])).toBe(
      'PM acted on KIT-1 Fix login'
    )
  })
})

describe('the raw words behind a PM fact', () => {
  const failed = {
    kind: 'failed',
    errorClass: 'ChildRunFailed',
    step: 'rallied/verify',
    childErrorClass: 'StepFailed',
    summary: 'bun test exited 1'
  } as const

  const partial = { kind: 'partial', summary: 'CI is red' } as const

  it('gives why Kitman refused a release or a gate start', () => {
    const cause = { kind: 'refused', detail: 'The Mission is paused' } as const

    expect(pmFactDetails({ kind: 'not_released', missionId: 'm1', cause })).toEqual(['The Mission is paused'])
    expect(pmFactDetails({ kind: 'gate_not_started', missionId: 'm1', cause })).toEqual(['The Mission is paused'])
  })

  it('gives how the Run ended, and why a person could not be asked', () => {
    expect(
      pmFactDetails({
        kind: 'not_asked',
        runId: 'run-1',
        ended: failed,
        cause: { kind: 'person-only' },
        detail: 'The PM has too many open Questions'
      })
    ).toEqual([
      'The PM has too many open Questions',
      'Failed with ChildRunFailed in rallied/verify (its Child Run failed with StepFailed)',
      'bun test exited 1'
    ])
    expect(pmFactDetails({ kind: 'left_to_parent', runId: 'run-1', ended: partial, parentRunId: 'run-0' })).toEqual([
      'CI is red'
    ])
  })

  it('gives the decision and the recommendation handed on to a person', () => {
    expect(
      pmFactDetails({
        kind: 'handed_on',
        to: 'person',
        questionId: 'q1',
        decision: 'person_approval',
        recommendation: 'Merge it',
        detail: 'A merge is for a person'
      })
    ).toEqual(['A merge is for a person', 'Kind of decision: person approval', 'Recommended: Merge it'])
  })

  it('leaves out what is shown already, and says nothing twice', () => {
    const finding = {
      kind: 'finding',
      runId: 'run-1',
      questionId: 'q1',
      outcome: 'not-carried-out',
      detail: 'No Task to park',
      ended: partial,
      settled: { kind: 'refused', detail: 'CI is red' }
    } as const

    expect(pmFactDetails(finding)).toEqual(['No Task to park', 'CI is red'])
    expect(pmFactDetails(finding, ['No Task to park', undefined])).toEqual(['CI is red'])
  })

  it('gives a legacy action its words, and a fact with none nothing', () => {
    expect(pmFactDetails({ kind: 'legacy', text: 'Released it' })).toEqual(['Released it'])
    expect(pmFactDetails({ kind: 'released', taskId: 't1', cause: { kind: 'nothing-blocks' } })).toEqual([])
  })
})

describe('narrating a Task and a Run', () => {
  const change = { event: 'TaskStateChanged', fromStateId: 'backlog', toStateId: 'ready' }

  it('says who moved the Task, and what caused it', () => {
    expect(
      narrateTaskChange({
        change,
        actor: { type: 'human', id: 'ada' },
        cause: { kind: 'person', userId: 'ada' },
        refs: [ada, ...states]
      })
    ).toBe('Ada moved it from Backlog to Ready')
    expect(
      narrateTaskChange({
        change,
        actor: { type: 'agent', id: 'run:run-1' },
        cause: { kind: 'run', runId: 'run-1', milestone: 'started' },
        refs: [build, ...states]
      })
    ).toBe('The Build Run on KIT-1 moved it from Backlog to Ready as its Run started')
  })

  it('says someone for a person the reader may not see', () => {
    expect(
      narrateTaskChange({
        change: { event: 'TaskAssigned', assigneeId: 'ada' },
        actor: { type: 'human', id: 'ada' },
        cause: { kind: 'person', userId: 'ada' },
        refs: [hidden('ada', 'person')]
      })
    ).toBe('Someone assigned it to someone')
  })

  it('names the Task it relates to, and a Task where the reader may not see it', () => {
    const relating = (event: 'TaskRelated' | 'TaskUnrelated', other: EntityRef) =>
      narrateTaskChange({
        change: { event, kind: 'blocks', inverse: false, otherTask: { id: 't2', key: 'SEC-9' } },
        actor: { type: 'system', id: 'kitman' },
        cause: { kind: 'system' },
        refs: [other]
      })

    expect(relating('TaskRelated', task('t2', 'SEC-9', 'Rotate keys'))).toBe(
      'Kitman marked it as blocking SEC-9 Rotate keys'
    )
    expect(relating('TaskRelated', hidden('t2', 'task'))).toBe('Kitman marked it as blocking a Task')
    expect(relating('TaskUnrelated', hidden('t2', 'task'))).toBe('Kitman removed that it is blocking a Task')
  })

  it.each(Object.values(kitmanActorIds))('says Kitman acted for its own actor %s', actorId => {
    expect(narrateRunEvent({ type: 'run.paused', actor: { actorType: 'agent', actorId }, refs: [] })).toBe(
      'Kitman paused the Run'
    )
  })

  it('says who paused a Run, and that Kitman did when nobody else', () => {
    expect(narrateRunEvent({ type: 'run.paused', actor: { actorType: 'human', actorId: 'ada' }, refs: [ada] })).toBe(
      'Ada paused the Run'
    )
    expect(narrateRunEvent({ type: 'run.recovered', refs: [] })).toBe('Kitman recovered the Run')
    expect(narrateRunEvent({ type: 'unknown', refs: [] })).toBe('Something happened to the Run')
  })
})
