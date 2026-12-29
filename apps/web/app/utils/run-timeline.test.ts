import type { ReadQuestion, Run, RunShow } from '@kitman/core'
import { shownRunStatus } from '@kitman/core/run-status.test-support'
import { describe, expect, test } from 'vitest'
import {
  actorWords,
  evidenceByStep,
  isRunLiveChange,
  runsAndAbove,
  runsChangedBelow,
  neverRanLabel,
  outputClaims,
  runLiveScope,
  runTimeline,
  runWaitingLine,
  runWaitingReasons,
  steerDeliveryWords,
  testsNeverRan
} from './run-timeline'

const at = (second: number) => `2026-10-09T10:00:${String(second).padStart(2, '0')}.000Z`

const run: Run = {
  id: 'run-1',
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  loopId: 'loop-1',
  resourceVersion: 1,
  status: 'running',
  trigger: { event: 'manual.requested', eventId: 'event-1', occurredAt: at(0), metadata: {} },
  state: { stepStates: [], resultMetadata: {} },
  createdAt: at(0),
  updatedAt: at(0)
}

const question: ReadQuestion = {
  id: 'question-1',
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  runId: 'run-1',
  stepKey: 'mood',
  waitId: 'question-1',
  prompt: 'How are you?',
  options: ['good', 'tired'],
  acceptsDrafts: false,
  askerWriting: false,
  responderPolicy: { eligibleMemberIds: ['user-1'], allowWorkspaceAdmins: true },
  status: 'answered',
  answer: { value: 'good', answeredByUserId: 'user-1', answeredAt: at(9), idempotencyKey: 'key' },
  heldTasks: [],
  heldCount: 0,
  createdAt: at(8),
  updatedAt: at(9)
}

const shown: RunShow = {
  run,
  display: { state: 'running', retried: false },
  projectedStatus: shownRunStatus(),
  header: { loopTitle: 'Build' },
  graph: { columns: [], needs: [] },
  steps: [
    {
      name: 'draft',
      status: 'completed',
      startedAt: at(2),
      completedAt: at(7),
      output: { summary: 'Drafted the plan', testsPass: true },
      attempts: [{ id: 'attempt-1', attempt: 1, status: 'completed' }]
    }
  ],
  questions: [question],
  children: [{ runId: 'run-2', name: 'review', status: 'running', createdAt: at(10) }],
  activities: [{ name: 'greet', attempt: 1, status: 'succeeded', recordedAt: at(1) }],
  artifacts: [
    {
      id: 'artifact-1',
      runId: 'run-1',
      teamId: 'team-1',
      step: 'notes',
      kind: 'notes',
      title: 'Notes',
      text: 'What we found',
      createdAt: at(8)
    }
  ],
  findings: [],
  events: [{ id: 'event-1', type: 'run.recovered', occurredAt: at(0), refs: [] }],
  evidence: [],
  steers: [
    {
      id: 'steer-1',
      text: 'Keep the public API unchanged',
      delivery: 'delivered',
      step: 'draft',
      sender: { actorType: 'human', actorId: 'user-1' },
      createdAt: at(4)
    }
  ],
  waiting: [
    { kind: 'child', name: 'review', runId: 'run-2' },
    { kind: 'clock', name: 'nap', firesAt: at(30) }
  ],
  closures: []
}

describe('runTimeline', () => {
  test('orders the journal’s Steps, Activities, Questions, Child Runs, artifacts and RunEvents by time', () => {
    expect(runTimeline(shown).map(entry => `${entry.kind}:${entry.key}`)).toEqual([
      'event:event-1',
      'activity:greet/1',
      'step:draft',
      'steer:steer-1',
      'question:question-1',
      'artifact:artifact-1',
      'child:run-2'
    ])
  })

  test('says why Kitman could not carry an answer out, and nothing of any other outcome', () => {
    const outcome = (resolutionOutcome: string) =>
      runTimeline({ ...shown, questions: [{ ...question, resolutionOutcome }] }).find(
        entry => entry.kind === 'question'
      )

    expect(outcome('Not applied: Bob leads the Mission now')).toMatchObject({ notApplied: 'Bob leads the Mission now' })
    expect(outcome('answered_elsewhere')).not.toHaveProperty('notApplied')
  })

  test('says the PM answered a Question with its reason, or handed it on with its recommendation and reason', () => {
    const answered = {
      ...question,
      pmAnswer: { answeredByRunId: 'pm-child-1', reason: 'Saved carts add two weeks.' }
    }

    const handedOn = {
      ...question,
      id: 'question-2',
      status: 'open' as const,
      answer: undefined,
      pm: {
        kind: 'irreversible' as const,
        recommendation: 'Keep',
        reason: 'It deletes data.',
        handedOnByRunId: 'pm-child-1'
      }
    }

    const entries = runTimeline({ ...shown, questions: [answered, handedOn] })

    expect(entries.find(entry => entry.key === 'question-1')).toMatchObject({
      pm: 'Answered by the PM: Saved carts add two weeks.'
    })
    expect(entries.find(entry => entry.key === 'question-2')).toMatchObject({
      pm: 'Handed on by the PM, recommending Keep: It deletes data.'
    })
    expect(runTimeline(shown).find(entry => entry.key === 'question-1')).not.toHaveProperty('pm')
  })

  test('says a Question was handed to a person with why when the PM passed, lapsed or stopped', () => {
    const passed = {
      ...question,
      id: 'question-passed',
      status: 'open' as const,
      answer: undefined,
      pmTurn: 'ended' as const,
      pmPassed: { reason: 'Passed: its answer Step failed: timeout' }
    }

    const lapsed = {
      ...question,
      id: 'question-lapsed',
      status: 'open' as const,
      answer: undefined,
      pmTurn: 'ended' as const,
      pmPassed: {
        reason: 'The PM did not decide it within 15 minutes of reading it',
        lapsedAt: at(15)
      }
    }

    const entries = runTimeline({ ...shown, questions: [passed, lapsed] })

    expect(entries.find(entry => entry.key === 'question-passed')).toMatchObject({
      pm: 'Handed to a person: Passed: its answer Step failed: timeout'
    })
    expect(entries.find(entry => entry.key === 'question-lapsed')).toMatchObject({
      pm: 'Handed to a person: The PM did not decide it within 15 minutes of reading it'
    })
  })

  test('shows a Child Run’s open Question under the Child Run’s name', () => {
    const below = { ...question, id: 'question-2', runId: 'run-2', status: 'open' as const, answer: undefined }
    const asking = { ...shown, questionsBelow: [{ name: 'review', question: below }] }

    expect(runTimeline(asking).find(entry => entry.key === 'question-2')).toMatchObject({
      kind: 'question',
      questionId: 'question-2',
      name: 'review › mood',
      open: true
    })
  })

  test('gives a Step its duration and its Output as claims', () => {
    expect(runTimeline(shown).find(entry => entry.kind === 'step')).toMatchObject({
      name: 'draft',
      status: 'completed',
      durationMs: 5_000,
      attempts: 1,
      claims: [
        { field: 'summary', value: 'Drafted the plan' },
        { field: 'testsPass', value: 'true' }
      ]
    })
  })

  test('a running Step has no duration yet', () => {
    const running = { ...shown, steps: [{ name: 'build', status: 'waiting' as const, startedAt: at(2), attempts: [] }] }

    expect(runTimeline(running).find(entry => entry.kind === 'step')).toMatchObject({
      durationMs: undefined,
      claims: []
    })
  })

  test('a steer shows its note, its delivery, the agent Step it reached and who sent it', () => {
    expect(runTimeline(shown).find(entry => entry.kind === 'steer')).toMatchObject({
      text: 'Keep the public API unchanged',
      status: 'delivered',
      step: 'draft',
      sender: { actorType: 'human', actorId: 'user-1' }
    })
  })

  test('a RunEvent carries who caused it', () => {
    const paused = {
      ...shown,
      events: [
        {
          id: 'event-2',
          type: 'run.paused' as const,
          actor: { actorType: 'human' as const, actorId: 'user-1' },
          occurredAt: at(5),
          refs: []
        }
      ]
    }

    expect(runTimeline(paused).find(entry => entry.kind === 'event')).toMatchObject({
      type: 'run.paused',
      actor: { actorType: 'human', actorId: 'user-1' }
    })
  })

  test('a Question carries its answer once given', () => {
    expect(runTimeline(shown).find(entry => entry.kind === 'question')).toMatchObject({
      name: 'mood',
      open: false,
      answer: 'good',
      options: ['good', 'tired']
    })
  })
})

describe('outputClaims', () => {
  test('lists an Output object’s fields and wraps anything else as one claim', () => {
    expect(outputClaims({ findings: ['a', 'b'] })).toEqual([{ field: 'findings', value: '["a","b"]' }])
    expect(outputClaims('done')).toEqual([{ field: 'output', value: 'done' }])
    expect(outputClaims(undefined)).toEqual([])
  })
})

describe('runWaitingReasons', () => {
  test('says what the Run waits on', () => {
    expect(runWaitingReasons(shown)).toEqual(['Child Run review', `Clock nap until ${at(30)}`])
    expect(
      runWaitingReasons({ ...shown, waiting: [{ kind: 'verification', name: 'verify-head', verificationId: 'v-1' }] })
    ).toEqual(['Verification verify-head on a Runner'])
    expect(
      runWaitingReasons({
        ...shown,
        waiting: [{ kind: 'event', name: 'deployed', event: 'deploy.finished', timesOutAt: at(60) }]
      })
    ).toEqual([`Event deploy.finished for deployed until ${at(60)}`])
    expect(
      runWaitingReasons({
        ...shown,
        waiting: [
          {
            kind: 'queue',
            name: 'implement',
            workUnitId: 'unit-1',
            rank: 'in_progress',
            position: 1,
            reason: 'next in line for a free Runner slot',
            quotaUntil: '2026-11-23T12:00:00.000Z'
          }
        ]
      })
    ).toEqual(['Quota for implement: waiting on quota until 2026-11-23 12:00 UTC'])
  })

  test('says queued work waits for its Runner to update, not for a slot', () => {
    const waiting = {
      kind: 'queue',
      name: 'program',
      workUnitId: 'unit-1',
      rank: 'in_progress',
      position: 5,
      reason: 'behind 4 Runs already in progress',
      updating:
        'Runner "build-box" is draining to update to kitman 0.14.2: it takes no work until KIT-541 build finishes, or, for agent Steps, until 2026-11-28 15:43 UTC'
    } as const

    expect(runWaitingReasons({ ...shown, waiting: [waiting] })).toEqual([
      'A Runner to update for program: Runner "build-box" is draining to update to kitman 0.14.2: it takes no work until KIT-541 build finishes, or, for agent Steps, until 2026-11-28 15:43 UTC'
    ])
    expect(runWaitingLine(waiting)).toBe(
      'waiting: Runner "build-box" is draining to update to kitman 0.14.2: it takes no work until KIT-541 build finishes, or, for agent Steps, until 2026-11-28 15:43 UTC'
    )
  })

  test('says a Step waits for a forge that did not answer, and when it asks again', () => {
    const waiting = { kind: 'clock', name: 'looked#7/unconfirmed/1', firesAt: at(30) } as const
    const words = `The forge did not answer looked#7, asking again at ${at(30)}`

    expect(runWaitingReasons({ ...shown, waiting: [waiting] })).toEqual([words])
    expect(runWaitingLine(waiting)).toBe(words)
  })

  test('says queued work waits for disk space on its Runner when paused on disk_low', () => {
    const waiting = {
      kind: 'queue',
      name: 'program',
      workUnitId: 'unit-1',
      rank: 'in_progress',
      position: 2,
      reason: 'behind 1 Run queued earlier',
      diskLow: 'Runner "build-box" paused claiming work because its disk is low'
    } as const

    expect(runWaitingReasons({ ...shown, waiting: [waiting] })).toEqual([
      'Free disk space on a Runner for program: Runner "build-box" paused claiming work because its disk is low'
    ])
    expect(runWaitingLine(waiting)).toBe('waiting: Runner "build-box" paused claiming work because its disk is low')
  })

  test('says that Runners keep giving a check back instead of its place in the queue', () => {
    const waiting = {
      kind: 'queue',
      name: 'verify',
      workUnitId: 'unit-1',
      rank: 'in_progress',
      position: 1,
      reason: 'next in line for a free Runner slot',
      givenBack: 'Runners claimed it 9 times in a row and gave it back unfinished each time'
    } as const

    expect(runWaitingReasons({ ...shown, waiting: [waiting] })).toEqual([
      'A Runner that finishes verify: Runners claimed it 9 times in a row and gave it back unfinished each time'
    ])
    expect(runWaitingLine(waiting)).toBe(
      'waiting: Runners claimed it 9 times in a row and gave it back unfinished each time'
    )
  })
})

describe('evidenceByStep', () => {
  const evidence = (id: string, step: string, name: string, status: 'passed' | 'failed', preExisting = false) => ({
    id,
    step,
    name,
    command: `bun run ${name}`,
    status,
    preExisting,
    revision: `${step}-revision`,
    tree: `${step}-tree`,
    durationMs: 10,
    outputTail: '',
    recordedAt: at(20)
  })

  test('groups evidence by verify Step and says whether the tree passed', () => {
    const grouped = evidenceByStep([
      evidence('e1', 'verify-base', 'repro', 'failed'),
      evidence('e2', 'verify-head', 'repro', 'passed'),
      evidence('e3', 'verify-head', 'lint', 'failed', true)
    ])

    expect(grouped.map(group => [group.step, group.tree, group.revision, group.passed, group.checks.length])).toEqual([
      ['verify-base', 'verify-base-tree', 'verify-base-revision', false, 1],
      ['verify-head', 'verify-head-tree', 'verify-head-revision', true, 2]
    ])
  })

  test('counts and names the tests a passing check never ran', () => {
    const skipping = {
      ...evidence('e1', 'verify-head', 'test', 'passed'),
      newNotRun: ['docker.test.ts > waits'],
      skippedSinceBaseline: ['socket.test.ts > decodes']
    }

    const [group] = evidenceByStep([skipping, evidence('e2', 'verify-head', 'lint', 'passed')])

    expect([group?.passed, group?.neverRan]).toEqual([true, 2])
    expect(testsNeverRan(skipping)).toEqual([
      'docker.test.ts > waits (new)',
      'socket.test.ts > decodes (ran on the base branch)'
    ])
    expect(neverRanLabel(1)).toBe('1 test never ran')
  })
})

describe('isRunLiveChange', () => {
  const event = (type: string, runId: string, taskid?: string) => ({
    type,
    data: { kind: 'run', runId },
    ...(taskid === undefined ? undefined : { taskid })
  })

  test('matches Run changes for the Runs on the page only', () => {
    expect(isRunLiveChange(event('dev.kitman.run.step.changed.v1', 'run-2'), ['run-1', 'run-2'])).toBe(true)
    expect(isRunLiveChange(event('dev.kitman.run.status.changed.v1', 'run-1'), ['run-1'])).toBe(true)
    expect(isRunLiveChange(event('dev.kitman.run.status.changed.v1', 'run-9'), ['run-1'])).toBe(false)
    expect(isRunLiveChange(event('dev.kitman.task.updated.v1', 'run-1'), ['run-1'])).toBe(false)
  })

  test('matches a Runner coming or going, which can block or unblock any Run', () => {
    const runner = (type: string) => ({ type, data: { kind: 'runner', runnerId: 'runner-1' } })

    expect(isRunLiveChange(runner('dev.kitman.runner.status.changed.v1'), ['run-1'])).toBe(true)
    expect(isRunLiveChange(runner('dev.kitman.runner_replica.status.changed.v1'), ['run-1'])).toBe(true)
    expect(isRunLiveChange(runner('dev.kitman.runner.replica.heartbeat.recorded.v1'), ['run-1'])).toBe(true)
    expect(isRunLiveChange(runner('dev.kitman.runner.updated.v1'), ['run-1'])).toBe(true)
    expect(isRunLiveChange(runner('dev.kitman.runner.work_unit.lease.changed.v1'), ['run-1'])).toBe(false)
  })

  test('also matches the status change a new Run of one of the given Tasks starts with, and no other Task’s', () => {
    const newRunsOf = ['task-1']

    expect(
      isRunLiveChange(event('dev.kitman.run.status.changed.v1', 'run-9', 'task-1'), ['run-1'], { newRunsOf })
    ).toBe(true)
    expect(
      isRunLiveChange(event('dev.kitman.run.status.changed.v1', 'run-9', 'task-2'), ['run-1'], { newRunsOf })
    ).toBe(false)
    expect(isRunLiveChange(event('dev.kitman.run.status.changed.v1', 'run-9'), ['run-1'], { newRunsOf })).toBe(false)
    expect(isRunLiveChange(event('dev.kitman.run.step.changed.v1', 'run-9', 'task-1'), ['run-1'], { newRunsOf })).toBe(
      false
    )
  })
})

describe('runLiveScope', () => {
  test('follows a Run in no Team on the Workspace scope', () => {
    expect(runLiveScope('workspace-1', undefined)).toEqual({ kind: 'workspace', workspaceId: 'workspace-1' })
    expect(runLiveScope('workspace-1', 'team-1')).toEqual({
      kind: 'team',
      workspaceId: 'workspace-1',
      teamId: 'team-1'
    })
  })
})

describe('actorWords', () => {
  const named = (id: string) => (id === 'user-1' ? 'Ada' : undefined)

  test('names a person, or a delegated agent by its person, and says what anyone else is', () => {
    expect(actorWords({ actorType: 'human', actorId: 'user-1' }, named)).toBe('Ada')
    expect(actorWords({ actorType: 'human', actorId: 'user-9' }, named)).toBe('user-9')
    expect(actorWords({ actorType: 'delegated_agent', actorId: 'agent-1', delegatedByUserId: 'user-1' }, named)).toBe(
      'an agent for Ada'
    )
    expect(actorWords({ actorType: 'agent', actorId: 'agent-1' }, named)).toBe('an agent')
    expect(actorWords({ actorType: 'runner', actorId: 'runner-1' }, named)).toBe('a Runner')
  })
})

describe('steerDeliveryWords', () => {
  test('says where a steer is: queued for the next agent Step or a live Session, delivered, or failed', () => {
    expect(steerDeliveryWords({ delivery: 'queued' })).toBe('Queued: the next agent Step gets it when it starts.')
    expect(steerDeliveryWords({ delivery: 'queued', step: 'build' })).toBe('Queued for the live agent in build.')
    expect(steerDeliveryWords({ delivery: 'delivered', step: 'build' })).toBe('Delivered to the agent in build.')
    expect(steerDeliveryWords({ delivery: 'failed', step: 'build' })).toBe(
      'Failed: the agent in build did not get the note.'
    )
  })
})

describe('runsAndAbove', () => {
  test('names each Run once with those above it', () => {
    const parents = new Map([
      ['child', 'top'],
      ['grandchild', 'child']
    ])

    expect(runsAndAbove(parents, ['grandchild', 'child', 'top'])).toEqual(['grandchild', 'child'])
  })
})

describe('runsChangedBelow', () => {
  const parents = new Map([
    ['child', 'top'],
    ['sibling', 'top'],
    ['grandchild', 'child']
  ])

  const changed = (runId: string) => ({ type: 'dev.kitman.run.step.changed.v1', data: { kind: 'run', runId } })

  test('names the changed Runs and those above them, below the Run itself', () => {
    expect(runsChangedBelow(parents, [changed('grandchild')])).toEqual(['grandchild', 'child'])
    expect(runsChangedBelow(parents, [changed('child'), changed('sibling')])).toEqual(['child', 'sibling'])
    expect(runsChangedBelow(parents, [changed('top'), changed('elsewhere')])).toEqual([])
  })

  test('names every Run when a Runner comes or goes', () => {
    const runner = { type: 'dev.kitman.runner.status.changed.v1', data: { kind: 'runner', runnerId: 'runner-1' } }

    expect(runsChangedBelow(parents, [runner])).toEqual(['child', 'sibling', 'grandchild'])
  })
})
