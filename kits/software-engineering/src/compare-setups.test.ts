import { type ScriptedSettlement, testLoop } from '@kitman-sh/sdk/loop'
import { describe, expect, it } from 'bun:test'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import compareSetups, {
  allowedVmGap,
  CompareSetupsRefused,
  type CompareTaskSpec,
  hostFromText,
  selectComparisonTasks,
  taskBuildWords
} from './compare-setups'

const personContext = {
  runId: 'run-cmp-1',
  startedBy: { kind: 'person' as const, userId: 'user-1', attended: true },
  branch: 'run-cmp-1'
}

const makeTask = (index: number, overrides: Partial<CompareTaskSpec> = {}): CompareTaskSpec => ({
  taskId: `task-${index}`,
  taskKey: `KIT-${100 + index}`,
  title: `Task ${index} title`,
  description: `Task ${index} description`,
  acceptanceCriteria: [`Criterion ${index}a`, `Criterion ${index}b`],
  repoBindingId: index % 2 === 0 ? 'repo-a' : 'repo-b',
  baseRevision: `rev-${index}`.padEnd(40, '0'),
  mergedChangeRequestId: `real-cr-${index}`,
  reviewPassed: true,
  completedAt: `2026-12-${String(20 - index).padStart(2, '0')}T10:00:00.000Z`,
  ...overrides
})

const finishedBuild = (number: string, head = 'a'.repeat(40)): ScriptedSettlement => ({
  status: 'completed',
  output: {
    changeRequest: { id: `cr-${number}`, number, url: `https://example.test/pull/${number}` },
    revision: head,
    tree: 't'.repeat(40),
    settled: true,
    unsettled: [],
    rounds: 1,
    stopped: 'settled',
    criteria: [],
    blockingCounts: [0],
    next: { changeRequestId: `cr-${number}` }
  }
})

const blockingBuild = (number: string, reason = 'Blocking security finding'): ScriptedSettlement => ({
  status: 'completed',
  output: {
    changeRequest: { id: `cr-${number}`, number, url: `https://example.test/pull/${number}` },
    revision: 'b'.repeat(40),
    tree: 't'.repeat(40),
    settled: false,
    unsettled: [reason],
    rounds: 3,
    stopped: 'round_cap',
    criteria: [],
    blockingCounts: [2, 1, 1],
    next: { changeRequestId: `cr-${number}` }
  }
})

const settlementsFor = (
  tasks: readonly CompareTaskSpec[],
  override?: (task: CompareTaskSpec, setup: 'current' | 'vm', index: number) => ScriptedSettlement
) => {
  const result: Record<string, ScriptedSettlement> = {}

  tasks.forEach((task, index) => {
    const slug = (task.taskKey ?? task.taskId).toLowerCase()

    for (const setup of ['current', 'vm'] as const) {
      result[`build:${slug}:${setup}`] = override
        ? override(task, setup, index)
        : finishedBuild(`${index + 1}-${setup === 'current' ? 1 : 2}`)
    }
  })

  return result
}

describe('compare-setups', () => {
  it('opens a human-only Question with no default or timeout and starts no Build before a person answers', async () => {
    const tasks = [makeTask(1), makeTask(2), makeTask(3)]

    const ran = await Effect.runPromise(
      testLoop(compareSetups, {
        input: { tasks },
        context: personContext,
        attended: true
      })
    )

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(ran.childRuns).toEqual([])
    expect(ran.openedQuestions).toHaveLength(1)
    expect(ran.openedQuestions[0]?.request).toMatchObject({
      humanOnly: true,
      recommended: '10 Tasks (about 20 Builds)',
      options: [
        '10 Tasks (about 20 Builds)',
        '5 Tasks (about 10 Builds)',
        '15 Tasks (about 30 Builds)',
        'Own number',
        'Not now'
      ]
    })
    expect(ran.openedQuestions[0]?.request.default).toBeUndefined()
    expect(ran.openedQuestions[0]?.request.timeoutMillis).toBeUndefined()

    if (Exit.isSuccess(ran.result)) {
      expect(ran.result.value.status).toBe('waiting')
      expect(ran.result.value.verdict).toBe('pending')
      expect(ran.result.value.pairs).toEqual([])
      expect(ran.result.value.cleanup).toEqual({ branchesCreated: 0, branchesDeleted: 0, changeRequestsClosed: 0 })
    }
  })

  it('starts no Build after a person answers "Not now"', async () => {
    const tasks = [makeTask(1), makeTask(2), makeTask(3)]

    const ran = await Effect.runPromise(
      testLoop(compareSetups, {
        input: { tasks },
        context: personContext,
        attended: true,
        answers: { 'ask-count': 'Not now' }
      })
    )

    expect(ran.childRuns).toEqual([])
    expect(ran.hostRequests.filter(entry => entry.kind === 'branch')).toEqual([])

    if (Exit.isSuccess(ran.result)) {
      expect(ran.result.value.status).toBe('declined')
      expect(ran.result.value.verdict).toBe('pending')
    }
  })

  it('supports choosing "Own number" through a second human-only Question', async () => {
    const tasks = [makeTask(1), makeTask(2)]

    const ran = await Effect.runPromise(
      testLoop(compareSetups, {
        input: { tasks, comparisonId: 'cmp-own' },
        context: personContext,
        attended: true,
        answers: { 'ask-count': 'Own number', 'ask-own-count': '2' },
        childSettlements: settlementsFor(tasks)
      })
    )

    expect(ran.openedQuestions).toHaveLength(2)
    expect(ran.openedQuestions[1]?.request.humanOnly).toBe(true)
    expect(ran.openedQuestions[1]?.request.default).toBeUndefined()
    expect(ran.childRuns).toHaveLength(4)
  })

  it('picks 3 in the Question and starts six Builds, two per Task in alternating order with current and vm', async () => {
    const tasks = [makeTask(1), makeTask(2), makeTask(3), makeTask(4)]
    const chosen = selectComparisonTasks(tasks, 3)

    const ran = await Effect.runPromise(
      testLoop(compareSetups, {
        input: { tasks, comparisonId: 'cmp-3' },
        context: personContext,
        attended: true,
        answers: { 'ask-count': '3' },
        childSettlements: settlementsFor(chosen)
      })
    )

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(ran.childRuns).toHaveLength(6)
    expect(ran.childRuns.map(child => child.sandbox)).toEqual(['current', 'vm', 'vm', 'current', 'current', 'vm'])

    // Verify at most two Builds are started before waiting for the pair to settle.
    const sequence = ran.steps
      .filter(step => step.kind === 'start_child' || step.kind === 'next_events')
      .map(s => s.kind)

    expect(sequence).toEqual([
      'next_events', // question settled
      'start_child',
      'start_child',
      'next_events', // pair 1 settled
      'start_child',
      'start_child',
      'next_events', // pair 2 settled
      'start_child',
      'start_child',
      'next_events' // pair 3 settled
    ])

    if (Exit.isSuccess(ran.result)) {
      expect(ran.result.value.status).toBe('completed')
      expect(ran.result.value.verdict).toBe('pass')
      expect(ran.result.value.pairs.map(pair => pair.order)).toEqual([
        ['current', 'vm'],
        ['vm', 'current'],
        ['current', 'vm']
      ])
    }
  })

  it('gives pass over 10 Tasks with 1 fewer finished in vm and fail with 2 fewer', async () => {
    const tasks = Array.from({ length: 10 }, (_, index) => makeTask(index + 1))

    expect(allowedVmGap(10)).toBe(1)
    expect(allowedVmGap(11)).toBe(2)

    const passRun = await Effect.runPromise(
      testLoop(compareSetups, {
        input: { count: 10, tasks, comparisonId: 'cmp-pass' },
        context: personContext,
        childSettlements: settlementsFor(tasks, (_task, setup, index) =>
          setup === 'vm' && index === 9 ? blockingBuild(`fail-${index}`) : finishedBuild(`ok-${index}-${setup}`)
        )
      })
    )

    expect(Exit.isSuccess(passRun.result)).toBe(true)

    if (Exit.isSuccess(passRun.result)) {
      expect(passRun.result.value.allowedGap).toBe(1)
      expect(passRun.result.value.totals.current.finished).toBe(10)
      expect(passRun.result.value.totals.vm.finished).toBe(9)
      expect(passRun.result.value.verdict).toBe('pass')
    }

    const failRun = await Effect.runPromise(
      testLoop(compareSetups, {
        input: { count: 10, tasks, comparisonId: 'cmp-fail' },
        context: personContext,
        childSettlements: settlementsFor(tasks, (_task, setup, index) =>
          setup === 'vm' && index >= 8 ? blockingBuild(`fail-${index}`) : finishedBuild(`ok-${index}-${setup}`)
        )
      })
    )

    expect(Exit.isSuccess(failRun.result)).toBe(true)

    if (Exit.isSuccess(failRun.result)) {
      expect(failRun.result.value.allowedGap).toBe(1)
      expect(failRun.result.value.totals.current.finished).toBe(10)
      expect(failRun.result.value.totals.vm.finished).toBe(8)
      expect(failRun.result.value.verdict).toBe('fail')
      expect(failRun.result.value.pairs[8]?.vm.whyNot).toBe('Blocking security finding')
    }
  })

  it('never mutates any Task, hides the real change, and closes and deletes every branch it created', async () => {
    const tasks = [makeTask(1), makeTask(2)]

    const ran = await Effect.runPromise(
      testLoop(compareSetups, {
        input: { count: 2, tasks, comparisonId: 'cmp-clean' },
        context: personContext,
        childSettlements: settlementsFor(tasks)
      })
    )

    const taskMutatingKinds = new Set([
      'write_back',
      'create_tasks',
      'follow_up',
      'park_task',
      'merge_change_request',
      'approve_change_request'
    ])

    expect(ran.hostRequests.filter(entry => taskMutatingKinds.has(entry.kind))).toEqual([])

    const startRequests = ran.hostRequests.filter(entry => entry.kind === 'start_child')

    expect(startRequests).toHaveLength(4)

    const StartChildBuildRequest = Schema.Struct({
      input: Schema.Struct({
        taskId: Schema.optionalKey(Schema.String),
        land: Schema.optionalKey(Schema.Boolean),
        words: Schema.optionalKey(Schema.String),
        branch: Schema.optionalKey(Schema.String)
      })
    })

    for (const entry of startRequests) {
      const request = Schema.decodeUnknownSync(StartChildBuildRequest)(entry.request)

      expect(request.input.taskId).toBeUndefined()
      expect(request.input.land).toBe(false)
      expect(String(request.input.words)).not.toContain('real-cr-')
      expect(String(request.input.branch)).toMatch(/^compare\/cmp-clean\/kit-\d+\/(current|vm)$/)
    }

    const branchRequests = ran.hostRequests.filter(entry => entry.kind === 'branch')
    const closeRequests = ran.hostRequests.filter(entry => entry.kind === 'close_change_request')
    const deleteRequests = ran.hostRequests.filter(entry => entry.kind === 'delete_branch')

    expect(branchRequests).toHaveLength(4)
    expect(closeRequests).toHaveLength(4)
    expect(deleteRequests).toHaveLength(8) // 4 compare branches + 4 child kitman/run/* branches

    const CloseRequest = Schema.Struct({ repoBindingId: Schema.optionalKey(Schema.String) })
    const DeleteRequest = Schema.Struct({ branch: Schema.String, repoBindingId: Schema.optionalKey(Schema.String) })

    for (const entry of closeRequests) {
      const request = Schema.decodeUnknownSync(CloseRequest)(entry.request)

      expect(request.repoBindingId).toBeDefined()
    }

    const deletedBranches = deleteRequests.map(entry => Schema.decodeUnknownSync(DeleteRequest)(entry.request).branch)

    expect(deletedBranches.filter(name => /^compare\/cmp-clean\/kit-\d+\/(current|vm)$/u.test(name))).toHaveLength(4)
    expect(deletedBranches.filter(name => name.startsWith('kitman/run/'))).toHaveLength(4)

    if (Exit.isSuccess(ran.result)) {
      expect(ran.result.value.cleanup).toEqual({
        branchesCreated: 4,
        branchesDeleted: 8,
        changeRequestsClosed: 4
      })

      for (const pair of ran.result.value.pairs) {
        expect(pair.current.branchDeleted).toBe(true)
        expect(pair.current.childBranchDeleted).toBe(true)
        expect(pair.vm.branchDeleted).toBe(true)
        expect(pair.vm.childBranchDeleted).toBe(true)
      }
    }
  })

  it('refuses starts by an agent, event or schedule', async () => {
    for (const startedBy of [
      { kind: 'run' as const, runId: 'agent-run-1', attended: false },
      { kind: 'event' as const, eventId: 'evt-1', type: 'task.state_changed', payload: {}, attended: false },
      { kind: 'schedule' as const, scheduleId: 'sched-1', eventId: 'evt-2', attended: false }
    ]) {
      const ran = await Effect.runPromise(
        testLoop(compareSetups, {
          input: { count: 1, tasks: [makeTask(1)] },
          context: { startedBy }
        })
      )

      expect(Exit.isFailure(ran.result)).toBe(true)

      if (Exit.isFailure(ran.result)) {
        const failure = Cause.squash(ran.result.cause)

        expect(failure).toBeInstanceOf(CompareSetupsRefused)
      }

      expect(ran.openedQuestions).toEqual([])
      expect(ran.childRuns).toEqual([])
    }
  })

  it('stops after a pair and resumes without rebuilding completed pairs, preserving alternating order', async () => {
    const tasks = [makeTask(1), makeTask(2), makeTask(3)]
    const chosen = selectComparisonTasks(tasks, 3)

    const first = await Effect.runPromise(
      testLoop(compareSetups, {
        input: { count: 3, tasks, stopAfterPair: 1, comparisonId: 'cmp-resume' },
        context: personContext,
        childSettlements: settlementsFor(chosen)
      })
    )

    expect(Exit.isSuccess(first.result)).toBe(true)

    if (!Exit.isSuccess(first.result)) return

    expect(first.result.value.status).toBe('paused')
    expect(first.result.value.verdict).toBe('pending')
    expect(first.result.value.pairs).toHaveLength(1)
    expect(first.result.value.remainingTasks).toHaveLength(2)
    expect(first.childRuns).toHaveLength(2)

    const resumed = await Effect.runPromise(
      testLoop(compareSetups, {
        input: {
          count: 3,
          tasks,
          priorResults: first.result.value.pairs,
          comparisonId: 'cmp-resume'
        },
        context: personContext,
        childSettlements: settlementsFor(chosen)
      })
    )

    expect(Exit.isSuccess(resumed.result)).toBe(true)

    if (!Exit.isSuccess(resumed.result)) return

    expect(resumed.result.value.status).toBe('completed')
    expect(resumed.result.value.pairs).toHaveLength(3)
    expect(resumed.result.value.remainingTasks).toEqual([])
    expect(resumed.childRuns).toHaveLength(4)
    expect(resumed.result.value.pairs.map(pair => pair.order)).toEqual([
      ['current', 'vm'],
      ['vm', 'current'],
      ['current', 'vm']
    ])
  })

  it('reports real durationMs, tokens, refused/requested hosts and environmentsLost from runTelemetry', async () => {
    const task = makeTask(1)
    const slug = (task.taskKey ?? task.taskId).toLowerCase()

    expect(hostFromText('refused registry.example.com: not_allowed')).toBe('registry.example.com')
    expect(hostFromText('request_network_host {"host":"api.example.com","reason":"tests"}')).toBe('api.example.com')
    expect(hostFromText('host: blocked.example.com')).toBe('blocked.example.com')

    const ran = await Effect.runPromise(
      testLoop(compareSetups, {
        input: { count: 1, tasks: [task], comparisonId: 'cmp-tel' },
        context: personContext,
        childSettlements: settlementsFor([task]),
        activities: {
          runTelemetry: {
            run: request => {
              expect(request.runIds).toEqual([
                `test-child/build/build:${slug}:current`,
                `test-child/build/build:${slug}:vm`
              ])

              return Effect.succeed({
                runs: [
                  {
                    runId: `test-child/build/build:${slug}:current`,
                    status: 'completed' as const,
                    durationMs: 12_500,
                    tokens: 4_200,
                    tokensReported: true,
                    networkHostRefused: ['refused blocked.example.com: not_allowed'],
                    networkHostsRequested: ['should-not-count.example.com'],
                    environmentsLost: 2
                  },
                  {
                    runId: `test-child/build/build:${slug}:vm`,
                    status: 'completed' as const,
                    durationMs: 18_750,
                    tokens: 5_100,
                    tokensReported: true,
                    networkHostRefused: ['refused registry.example.com: not_allowed'],
                    networkHostsRequested: ['registry.example.com'],
                    environmentsLost: 1
                  }
                ]
              })
            }
          }
        }
      })
    )

    expect(Exit.isSuccess(ran.result)).toBe(true)

    if (!Exit.isSuccess(ran.result)) return

    expect(ran.result.value.totals.current.durationMs).toBe(12_500)
    expect(ran.result.value.totals.current.tokens).toBe(4_200)
    expect(ran.result.value.totals.current.networkHostRefused).toEqual(['blocked.example.com'])
    expect(ran.result.value.totals.current.networkHostsRequested).toEqual([])
    expect(ran.result.value.totals.current.environmentsLost).toBe(0)
    expect(ran.result.value.totals.vm.durationMs).toBe(18_750)
    expect(ran.result.value.totals.vm.tokens).toBe(5_100)
    expect(ran.result.value.totals.vm.networkHostRefused).toEqual(['registry.example.com'])
    expect(ran.result.value.totals.vm.networkHostsRequested).toEqual(['registry.example.com'])
    expect(ran.result.value.totals.vm.environmentsLost).toBe(1)
  })

  it('auto-selects finished Tasks via comparisonTasks, forwards harness/model, and uses context.runId for comparisonId', async () => {
    const autoTasks = [makeTask(1), makeTask(2)]

    const ran = await Effect.runPromise(
      testLoop(compareSetups, {
        input: { count: 2, harness: 'claude', model: 'claude-sonnet-4' },
        context: { startedBy: { kind: 'person' as const, userId: 'user-1', attended: true }, runId: 'run-unique-42' },
        childSettlements: settlementsFor(autoTasks),
        activities: {
          comparisonTasks: {
            run: request => {
              expect(request.count).toBe(2)

              return Effect.succeed({
                tasks: autoTasks.map(task => ({
                  ...task,
                  mergedChangeRequestId: task.mergedChangeRequestId ?? 'real-cr-auto',
                  reviewPassed: true
                }))
              })
            }
          }
        }
      })
    )

    expect(Exit.isSuccess(ran.result)).toBe(true)

    if (!Exit.isSuccess(ran.result)) return

    expect(ran.result.value.comparisonId).toBe('run-unique-42')
    expect(ran.result.value.selectedTasks).toHaveLength(2)

    const StartRequest = Schema.Struct({
      harness: Schema.optionalKey(Schema.String),
      model: Schema.optionalKey(Schema.String)
    })

    for (const entry of ran.hostRequests.filter(item => item.kind === 'start_child')) {
      const request = Schema.decodeUnknownSync(StartRequest)(entry.request)

      expect(request.harness).toBe('claude')
      expect(request.model).toBe('claude-sonnet-4')
    }
  })

  it('selects newest passing Tasks spread across repositories, requires reviewPassed === true, and hides real change hints', () => {
    const withoutReviewFlag: CompareTaskSpec = {
      taskId: 'task-6',
      taskKey: 'KIT-106',
      title: 'Task 6 title',
      repoBindingId: 'repo-c',
      baseRevision: 'rev-6'.padEnd(40, '0'),
      completedAt: '2026-12-22T00:00:00Z'
    }

    const tasks: CompareTaskSpec[] = [
      makeTask(1, { repoBindingId: 'repo-a', completedAt: '2026-12-20T00:00:00Z' }),
      makeTask(2, { repoBindingId: 'repo-a', completedAt: '2026-12-19T00:00:00Z' }),
      makeTask(3, { repoBindingId: 'repo-b', completedAt: '2026-12-18T00:00:00Z' }),
      makeTask(4, { repoBindingId: 'repo-b', reviewPassed: false, completedAt: '2026-12-21T00:00:00Z' }),
      makeTask(5, { repoBindingId: 'repo-c', completedAt: '2026-12-17T00:00:00Z' }),
      withoutReviewFlag
    ]

    const selected = selectComparisonTasks(tasks, 3)

    expect(selected.map(task => task.taskId)).toEqual(['task-1', 'task-3', 'task-5'])

    const firstTask = tasks[0]

    expect(firstTask).toBeDefined()

    if (firstTask === undefined) return
    const words = taskBuildWords(firstTask)

    expect(words).toContain('Task 1 title')
    expect(words).toContain('Criterion 1a')
    expect(words).not.toContain('real-cr-1')
  })
})
