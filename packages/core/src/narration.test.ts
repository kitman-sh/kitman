import { describe, expect, it } from 'vitest'
import { idsNamedIn, kitmanActorIds, type EntityRef } from './entity-ref'
import { narrateEvents, narratePmFacts, narrateRunEvent, narrateTaskChange, pmFactDetails } from './narration'
import type { PmFact } from './pm-fact'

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

  const checkout = task('t2', 'KIT-9', 'Kitman bug')
  const launch: EntityRef = { id: 'm1', kind: 'mission', name: 'Launch' }
  const release1: EntityRef = { id: 'r1', kind: 'run', name: 'Release' }
  const atlas: EntityRef = { id: 'runner-1', kind: 'runner', name: 'atlas' }
  const started: EntityRef = { id: 'run-2', kind: 'run', name: 'Conductor', taskKey: 'KIT-1' }
  const refs = [fixLogin, checkout, launch, release1, atlas, started, build, ...states]
  const refused = { kind: 'refused', detail: 'raw words' } as const
  const stopped = { kind: 'host', hostCause: 'disk_full', runnerId: 'runner-1' } as const
  const onDate = { missionId: 'm1', targetDate: '2026-12-20' } as const
  const health = { missionId: 'm1', health: 'at_risk', lastHealth: 'on_track', detail: 'raw words' } as const
  const lesson = { missionId: 'm1', about: 'vision' } as const
  const toFix = { runs: 2, runIds: ['run-1'] } as const

  const told: readonly (readonly [PmFact, string])[] = [
    [
      { kind: 'deadline_asked', ...onDate, questionId: 'q', recommendation: 'Cut scope', detail: 'raw words' },
      'PM asked a person about the target date 2026-12-20 of the Mission Launch: it is at risk'
    ],
    [
      { kind: 'deadline_not_asked', ...onDate, cause: refused },
      'PM could not ask a person about the target date 2026-12-20 of the Mission Launch'
    ],
    [
      { kind: 'deadline_answered', ...onDate, questionId: 'q', answer: 'cut-scope' },
      'PM left it to a person to cut scope from the Mission Launch to keep its target date 2026-12-20'
    ],
    [
      { kind: 'deadline_answered', ...onDate, questionId: 'q', answer: 'keep-going' },
      'PM went on with the Mission Launch past its target date 2026-12-20, as a person chose'
    ],
    [
      { kind: 'target_date_moved', ...onDate, questionId: 'q' },
      'PM moved the target date of the Mission Launch to 2026-12-20, as a person chose'
    ],
    [
      {
        kind: 'target_date_not_moved',
        missionId: 'm1',
        questionId: 'q',
        cause: { kind: 'not-carried-out', detail: 'raw words' }
      },
      'PM did not move the target date of the Mission Launch: the PM could not carry out the answer'
    ],
    [
      { kind: 'update_drafted', ...health, updateId: 'u' },
      'PM drafted an Update on the Mission Launch: it went from on track to at risk'
    ],
    [
      {
        kind: 'update_drafted',
        ...health,
        occasion: { kind: 'milestone-closed', milestone: 'Beta' },
        updateId: 'u'
      },
      'PM drafted an Update on the Mission Launch: its Milestone Beta closed and it went from on track to at risk'
    ],
    [
      {
        kind: 'update_drafted',
        missionId: 'm1',
        health: 'on_track',
        lastHealth: 'on_track',
        occasion: { kind: 'mission-completed' },
        detail: 'raw words',
        updateId: 'u'
      },
      'PM drafted an Update on the Mission Launch: it completed'
    ],
    [{ kind: 'update_not_drafted', ...health, cause: refused }, 'PM could not draft an Update on the Mission Launch'],
    [
      {
        kind: 'release_awaited',
        runId: 'r1',
        ended: { kind: 'failed', errorClass: 'StepFailed', summary: 'raw words' }
      },
      'PM waits for the result of the Release Run before it asks a person about it'
    ],
    [
      { kind: 'release_not_needed', runId: 'r1', cause: { kind: 'superseded', byRunId: 'run-2' } },
      'PM had nothing to do about the Release Run: the Conductor Run on KIT-1 took its work on'
    ],
    [
      {
        kind: 'release_asked',
        runId: 'r1',
        questionId: 'q',
        recommendation: 'Retry the Release',
        cause: { kind: 'deploy-failed', deployIds: ['d'] }
      },
      'PM asked a person how the Release Run goes on: its deploy failed'
    ],
    [{ kind: 'release_not_asked', runId: 'r1', cause: refused }, 'PM could not ask a person about the Release Run'],
    [
      { kind: 'release_left', runId: 'r1', questionId: 'q', cause: { kind: 'unanswered' } },
      'PM left the Release Run to a person: nobody answered the question about it'
    ],
    [
      { kind: 'release_retried', runId: 'r1', startedRunId: 'r2', questionId: 'q' },
      'PM started the Release Run again, as a person chose'
    ],
    [
      { kind: 'release_retried', runId: 'r1', startedRunId: 'r2', questionId: 'q', tag: '1.2.3' },
      'PM started to deploy Release 1.2.3 again, as a person chose'
    ],
    [
      {
        kind: 'release_not_retried',
        runId: 'r1',
        questionId: 'q',
        cause: { kind: 'not-retriable', detail: 'raw words' }
      },
      'PM did not retry the Release Run: there is no safe way to retry it'
    ],
    [
      { kind: 'host_not_needed', runId: 'run-1', cause: { kind: 'task-done' } },
      'PM had nothing to do about the Build Run on KIT-1: its Task is done'
    ],
    [
      { kind: 'host_not_retried', runId: 'run-1', cause: stopped },
      "PM did not retry the Build Run on KIT-1: atlas's disk is full"
    ],
    [
      { kind: 'host_not_retried', missionId: 'm1', cause: { kind: 'host', hostCause: 'docker' } },
      "PM did not retry a Run of the Mission Launch: its Runner's Docker daemon is unavailable"
    ],
    [
      { kind: 'host_retried', runId: 'run-1', cause: { kind: 'host-fixed' } },
      "PM retried the Build Run on KIT-1: a person fixed its Runner's host"
    ],
    [
      { kind: 'host_conductor_started', runId: 'run-1', startedRunId: 'run-2', cause: { kind: 'host-fixed' } },
      "PM started the Conductor Run on KIT-1 on what the Build Run on KIT-1 left: a person fixed its Runner's host"
    ],
    [
      { kind: 'host_asked', questionId: 'q', ...toFix, cause: stopped },
      "PM asked a person about 2 Runs their Runner's host stopped: atlas's disk is full"
    ],
    [
      { kind: 'host_not_asked', ...toFix, cause: refused },
      "PM could not ask a person about 2 Runs their Runner's host stopped"
    ],
    [
      { kind: 'host_joined', runId: 'run-1', questionId: 'q', cause: stopped },
      "PM added the Build Run on KIT-1 to its question about a Runner's host: atlas's disk is full"
    ],
    [
      { kind: 'task_not_needed', taskId: 't1', cause: { kind: 'run-moving' } },
      'PM had nothing to do about KIT-1 Fix login: its Run moves again'
    ],
    [
      { kind: 'task_parked', ...moved, cause: { kind: 'not-converged' }, detail: 'raw words' },
      'PM parked KIT-1 Fix login from Backlog to Ready: its work failed again after the PM acted on it'
    ],
    [
      { kind: 'task_not_parked', taskId: 't1', cause: refused, detail: 'raw words' },
      'PM could not park KIT-1 Fix login: Kitman refused its own attempt'
    ],
    [
      { kind: 'task_narrowed', taskId: 't1', startedRunId: 'run-2', detail: 'raw words' },
      'PM started a new Build of KIT-1 Fix login'
    ],
    [
      {
        kind: 'task_narrowed',
        taskId: 't1',
        startedRunId: 'run-2',
        splitOffTaskId: 't2',
        dropped: ['raw words']
      },
      'PM started a new Build of KIT-1 Fix login, moved the rest to KIT-9 Kitman bug and dropped 1 criterion'
    ],
    [
      {
        kind: 'task_taken_over',
        taskId: 't1',
        startedRunId: 'run-2',
        cause: { kind: 'answer', questionId: 'q' },
        detail: 'raw words'
      },
      'PM took over KIT-1 Fix login: a person asked for it'
    ],
    [
      {
        kind: 'task_asked',
        taskId: 't1',
        questionId: 'q',
        decision: 'mission_scope',
        recommendation: 'Park',
        cause: { kind: 'not-converged' },
        detail: 'raw words'
      },
      'PM asked a person how KIT-1 Fix login goes on: its work failed again after the PM acted on it'
    ],
    [{ kind: 'task_not_asked', taskId: 't1', cause: refused }, 'PM could not ask a person about KIT-1 Fix login'],
    [
      { kind: 'task_unparked', taskId: 't1', toStateId: 'ready', blockerTaskId: 't2', tag: '1.2.3' },
      'PM unparked KIT-1 Fix login to Ready: Release 1.2.3 fixes KIT-9 Kitman bug'
    ],
    [
      {
        kind: 'task_not_unparked',
        taskId: 't1',
        blockerTaskId: 't2',
        tag: '1.2.3',
        cause: { kind: 'no-pickup-state' }
      },
      'PM left KIT-1 Fix login parked, though KIT-9 Kitman bug is fixed: its Team has no pickup state'
    ],
    [
      { kind: 'task_not_unparked', blockerTaskId: 't2', tag: '1.2.3', cause: refused },
      'PM could not unpark the Tasks KIT-9 Kitman bug blocks: Kitman refused its own attempt'
    ],
    [
      { kind: 'lesson_proposed', ...lesson, memoryId: 'memory' },
      'PM proposed a lesson about the Vision of the Mission Launch'
    ],
    [
      { kind: 'lesson_already_proposed', ...lesson, about: 'mission' },
      'PM proposed no lesson about the Mission Launch: the same one already waits for review'
    ],
    [
      { kind: 'lesson_not_proposed', ...lesson, cause: refused },
      'PM could not propose a lesson about the Vision of the Mission Launch'
    ],
    [
      { kind: 'blocker_filed', taskId: 't1', blockerTaskId: 't2', created: true, errorClass: 'StepFailed' },
      'PM filed KIT-9 Kitman bug, a bug in Kitman, as what blocks KIT-1 Fix login'
    ],
    [
      { kind: 'blocker_filed', taskId: 't1', blockerTaskId: 't2', created: false, errorClass: 'StepFailed' },
      'PM found KIT-9 Kitman bug, a bug in Kitman, as what blocks KIT-1 Fix login'
    ],
    [
      { kind: 'blocker_not_filed', taskId: 't1', cause: refused },
      'PM could not file the Kitman bug that blocks KIT-1 Fix login'
    ],
    [
      {
        kind: 'bug_asked',
        blockerTaskId: 't2',
        questionId: 'q',
        runIds: ['run-1'],
        errorClass: 'StepFailed',
        recommendation: 'Send'
      },
      'PM asked a person to report KIT-9 Kitman bug to Kitman'
    ],
    [
      { kind: 'bug_not_asked', blockerTaskId: 't2', cause: refused },
      'PM could not ask a person to report KIT-9 Kitman bug to Kitman'
    ],
    [{ kind: 'bug_sent', blockerTaskId: 't2', feedbackId: 'f' }, 'PM reported KIT-9 Kitman bug to Kitman'],
    [
      { kind: 'bug_sent', blockerTaskId: 't2', feedbackId: 'f', questionId: 'q' },
      'PM reported KIT-9 Kitman bug to Kitman, as a person chose'
    ],
    [
      { kind: 'bug_not_sent', blockerTaskId: 't2', cause: { kind: 'declined' } },
      'PM did not report KIT-9 Kitman bug to Kitman: a person chose not to'
    ],
    [
      { kind: 'bug_not_linked', blockerTaskId: 't2', feedbackId: 'f', cause: refused },
      'PM could not have KIT-9 Kitman bug wait on the fix of its report'
    ],
    [{ kind: 'run_recovered', runId: 'run-1' }, 'PM recovered the Build Run on KIT-1: nothing was moving it'],
    [{ kind: 'run_not_recovered', runId: 'run-1', cause: refused }, 'PM could not recover the Build Run on KIT-1'],
    [
      { kind: 'land_started', missionId: 'm1', startedRunId: 'run-2', branch: 'launch', releases: true },
      'PM started to land launch of the Mission Launch: every Task of the Mission is done'
    ],
    [
      { kind: 'land_started', missionId: 'm1', startedRunId: 'run-2', branch: 'launch', releases: false },
      'PM started to land launch of the Mission Launch: every Task of the Mission is done, and no Release follows, as its release trigger is manual'
    ],
    [
      {
        kind: 'land_not_started',
        missionId: 'm1',
        branch: 'launch',
        cause: { kind: 'already-delivering', detail: 'raw words' }
      },
      'PM did not start to land launch of the Mission Launch: another Run already delivers it'
    ],
    [
      { kind: 'plan_failed', missionId: 'm1', runId: 'run-2', detail: 'raw words' },
      'PM could not have the Mission Launch planned'
    ],
    [
      { kind: 'plan_not_asked', missionId: 'm1', cause: refused, detail: 'raw words' },
      'PM could not ask a person how to plan the Mission Launch'
    ],
    [
      { kind: 'mission_activated', missionId: 'm1', runId: 'run-2' },
      'PM set the Mission Launch active: its Tasks are filed'
    ]
  ]

  it.each(told)('tells %j, with its raw words left to the Details', (fact, line) => {
    expect(narratePmFacts([{ fact, refs }])).toBe(line)
    expect(pmFactDetails(fact).includes('raw words') || pmFactDetails(fact).includes('Dropped: raw words')).toBe(
      JSON.stringify(fact).includes('raw words')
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
