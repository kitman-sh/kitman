import type {
  ReadQuestion,
  Run,
  RunArtifact,
  RunDisplayState,
  RunGraph,
  RunGraphNode,
  RunQueuePlace,
  RunShow
} from '@kitman/core'
import { RunDisplayStates } from '@kitman/core'
import { shownRunStatus } from '@kitman/core/run-status.test-support'
import { describe, expect, test } from 'vitest'
import {
  graphOffers,
  graphNodesById,
  hostRequestBanner,
  runOutlineNodeView,
  runBanner,
  runFindings,
  runGraphEnd,
  runHeaderFacts,
  runOverflowActions,
  runPipeline,
  runTicketView,
  runPauseAction,
  runPrimaryAction,
  releaseScopeWords,
  readableLoopTitle,
  stepLabel
} from './run-page'

const at = (minute: number, second = 0) => new Date(Date.UTC(2026, 9, 9, 14, minute, second)).toISOString()

const now = new Date(at(25))

const run: Run = {
  id: 'run-1',
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  taskId: 'task-1',
  loopId: 'build',
  resourceVersion: 1,
  status: 'running',
  trigger: { event: 'manual.requested', eventId: 'event-1', occurredAt: at(2), metadata: {} },
  state: { stepStates: [], resultMetadata: {} },
  startedAt: at(2),
  createdAt: at(2),
  updatedAt: at(2)
}

const node = (name: string, extra: Partial<RunGraphNode> = {}): RunGraphNode => ({
  id: `agent_work/${name}`,
  name,
  kind: 'agent',
  status: 'succeeded',
  startedAt: at(2),
  endedAt: at(11, 12),
  attempts: [],
  ...extra
})

const question = (extra: Partial<ReadQuestion> = {}): ReadQuestion => ({
  id: 'question-1',
  workspaceId: 'workspace-1',
  runId: 'run-1',
  stepKey: 'fix:1',
  waitId: 'wait-1',
  prompt: 'Count retries per delivery or per endpoint?',
  options: ['Per delivery', 'Per endpoint'],
  acceptsDrafts: false,
  askerWriting: false,
  responderPolicy: { eligibleMemberIds: ['user-1'], allowWorkspaceAdmins: true },
  status: 'open',
  heldTasks: [],
  heldCount: 0,
  createdAt: at(19),
  updatedAt: at(19),
  ...extra
})

const shownAs = (state: RunDisplayState, extra: Partial<RunShow> = {}): RunShow => ({
  run,
  header: {
    loopTitle: 'Build',
    branch: 'kitman/KIT-142/run-1',
    changeRequest: {
      id: 'cr-1',
      title: 'Retry webhook deliveries',
      url: 'https://gitlab.com/acme/platform/-/merge_requests/482'
    },
    startedBy: { kind: 'person', name: 'Mads' }
  },
  display: { state, retried: false },
  projectedStatus: shownRunStatus(state),
  graph: { columns: [], needs: [] },
  steps: [],
  questions: [],
  children: [],
  activities: [],
  artifacts: [],
  findings: [],
  events: [],
  evidence: [],
  steers: [],
  waiting: [],
  closures: [],
  ...extra
})

describe('runHeaderFacts', () => {
  test('leads with the Task key and title, then the duration, Loop, who started it, branch and ChangeRequest', () => {
    expect(
      runHeaderFacts(shownAs('running'), { taskKey: 'KIT-142', title: 'Retry webhook deliveries with backoff' }, now)
    ).toEqual({
      key: 'KIT-142',
      title: 'Retry webhook deliveries with backoff',
      duration: 'Running for 23m',
      loop: 'Build',
      startedBy: 'Started by Mads',
      branch: { label: 'kitman/KIT-142/run-1', name: 'kitman/KIT-142/run-1' },
      changeRequest: {
        title: 'Retry webhook deliveries',
        url: 'https://gitlab.com/acme/platform/-/merge_requests/482'
      },
      tokens: ['Tokens with Child Runs: none reported', 'Tokens, the Run’s own: none reported']
    })
  })

  test('carries what to know of how the work is isolated', () => {
    const shown = shownAs('running', { header: { loopTitle: 'Build', isolationNotice: 'Weaker than a VM.' } })

    expect(runHeaderFacts(shown, undefined, now)).toMatchObject({ isolationNotice: 'Weaker than a VM.' })
  })

  test('says which sandbox a person started the Run in', () => {
    const shown = shownAs('running', { run: { ...run, sandbox: 'vm' } })

    expect(runHeaderFacts(shown, undefined, now)).toMatchObject({ startedIn: 'Started in: vm' })
  })

  test('falls back to the Loop title for a Run with no Task, and names the event that started it', () => {
    const shown = shownAs('succeeded', {
      run: { ...run, taskId: undefined, status: 'completed', completedAt: at(36) },
      header: { loopTitle: 'Code quality', startedBy: { kind: 'event', event: 'change_request.merged' } }
    })

    expect(runHeaderFacts(shown, undefined, now)).toEqual({
      title: 'Code quality',
      duration: 'Took 34m',
      loop: 'Code quality',
      startedBy: 'Started by change_request.merged',
      tokens: ['Tokens with Child Runs: none reported', 'Tokens, the Run’s own: none reported']
    })
  })

  test('puts the Loop id in words for a Run with no Task whose Kit version gave its Loop no title', () => {
    const shown = shownAs('succeeded', {
      run: { ...run, loopId: 'mission-update', taskId: undefined, status: 'completed', completedAt: at(36) },
      header: { loopTitle: 'mission-update', startedBy: { kind: 'event', event: 'manual.requested' } }
    })

    expect(runHeaderFacts(shown, undefined, now)).toMatchObject({ title: 'Mission update', loop: 'Mission update' })
  })

  test('says when Release runs and which layer said so, and what a Release Run ships', () => {
    const shown = shownAs('succeeded', {
      run: { ...run, taskId: undefined, status: 'completed', completedAt: at(36) },
      header: {
        loopTitle: 'Release',
        startedBy: { kind: 'event', event: 'release.due' },
        releaseWhen: { trigger: 'milestone', layer: 'mission' },
        releaseScope: {
          kind: 'milestone',
          missionId: 'project-1',
          missionName: '0.11.0',
          milestoneId: 'milestone-1',
          milestoneName: 'First',
          tasks: [
            { id: 'task-1', key: 'KIT-1', title: 'One' },
            { id: 'task-2', key: 'KIT-2', title: 'Two' }
          ]
        }
      }
    })

    expect(runHeaderFacts(shown, undefined, now)).toMatchObject({
      releaseWhen: 'Release: When a Milestone is done, from its Mission',
      releaseScope: 'Ships Milestone First of 0.11.0: KIT-1, KIT-2'
    })
  })

  test("names the person's own agent a PM was turned on through", () => {
    const shown = shownAs('running', {
      header: { loopTitle: 'PM', startedBy: { kind: 'person', name: 'Ada', through: 'Claude Code' } }
    })

    expect(runHeaderFacts(shown, undefined, now)).toMatchObject({ startedBy: 'Started by Ada, through Claude Code' })
  })

  test('says a Release a person started runs under its Team’s manual trigger', () => {
    const shown = shownAs('succeeded', {
      run: { ...run, taskId: undefined, status: 'completed', completedAt: at(36) },
      header: {
        loopTitle: 'Release',
        startedBy: { kind: 'person', name: 'Ada' },
        releaseWhen: { trigger: 'manual', layer: 'team' }
      }
    })

    expect(runHeaderFacts(shown, undefined, now)).toMatchObject({
      releaseWhen: 'Release: When a person, a Schedule or a Loop starts it, from its Team'
    })
  })

  test('says a Task in no Mission released on merge under the milestone trigger that was set', () => {
    const shown = shownAs('succeeded', {
      run: { ...run, status: 'completed', completedAt: at(36) },
      header: {
        loopTitle: 'Release',
        startedBy: { kind: 'person', name: 'Ada' },
        releaseWhen: { trigger: 'milestone', layer: 'workspace', fallback: { trigger: 'merge', reason: 'no_mission' } }
      }
    })

    expect(runHeaderFacts(shown, undefined, now)).toMatchObject({
      releaseWhen:
        'Release: When a Milestone is done, from the Workspace; on each merge instead, as its Task is in no Mission'
    })
  })

  test('says where a Run delivers and which layer said so, with its epic under epic delivery', () => {
    const shown = shownAs('succeeded', {
      run: { ...run, status: 'completed', completedAt: at(36) },
      header: {
        loopTitle: 'Build',
        startedBy: { kind: 'person', name: 'Ada' },
        deliversTo: { target: 'epic_branch', layer: 'mission' },
        epic: {
          taskId: 'task-1',
          key: 'KIT-1',
          branch: 'feature/KIT-1',
          defaultBranch: 'master',
          subTasksDone: false,
          done: false
        }
      }
    })

    expect(runHeaderFacts(shown, undefined, now)).toMatchObject({
      deliversTo: "Lands: Sub-tasks on their epic's branch, from its Mission (KIT-1 on feature/KIT-1)"
    })

    const hotfix = shownAs('succeeded', {
      run: { ...run, status: 'completed', completedAt: at(36) },
      header: {
        loopTitle: 'Build',
        startedBy: { kind: 'person', name: 'Ada' },
        deliversTo: { target: 'default_branch', layer: 'run' }
      }
    })

    expect(runHeaderFacts(hotfix, undefined, now)).toMatchObject({
      deliversTo: 'Lands: On the default branch, from this Run'
    })

    const onTarget = shownAs('running', {
      header: {
        loopTitle: 'Build',
        deliversTo: { target: 'default_branch', layer: 'workspace' },
        baseBranch: { branch: 'release/next', layer: 'mission' }
      }
    })

    expect(runHeaderFacts(onTarget, undefined, now)).toMatchObject({
      deliversTo: 'Lands: On release/next, from the Workspace',
      baseBranch: "Base: release/next, from the Mission's target branch"
    })
  })

  test('says which branch a Run starts from and merges into, and which layer it came from', () => {
    const shown = shownAs('running', {
      header: { loopTitle: 'Build', baseBranch: { branch: 'release/next', layer: 'mission' } }
    })

    expect(runHeaderFacts(shown, undefined, now)).toMatchObject({
      baseBranch: "Base: release/next, from the Mission's target branch"
    })

    for (const [layer, words] of [
      ['milestone', "Base: release/next, from the Milestone's target branch"],
      ['task', "Base: release/next, from the Task's own target branch"]
    ] as const)
      expect(
        runHeaderFacts(
          shownAs('running', { header: { loopTitle: 'Build', baseBranch: { branch: 'release/next', layer } } }),
          undefined,
          now
        )
      ).toMatchObject({ baseBranch: words })
  })

  test('names the integration branch a plan made, and the base and head it made it from', () => {
    const shown = shownAs('running', {
      header: {
        loopTitle: 'Plan',
        integrationBranches: [
          {
            repoBindingId: 'repo-api',
            repository: 'acme/api',
            branch: 'kitman/GLO-108/integration-01a284ee-35aa-7000-8000-000000000000',
            baseBranch: 'integration/globex-checkout-qa',
            baseRevision: 'a754bf525c0ffee'
          },
          {
            repoBindingId: 'repo-web',
            repository: 'acme/web',
            branch: 'kitman/GLO-108/integration',
            baseBranch: 'main'
          }
        ]
      }
    })

    expect(runHeaderFacts(shown, undefined, now)).toMatchObject({
      integrationBranches: [
        {
          label:
            'Integration: kitman/GLO-108/integration-01a284ee… in acme/api, made from integration/globex-checkout-qa at a754bf525',
          name: 'kitman/GLO-108/integration-01a284ee-35aa-7000-8000-000000000000'
        },
        {
          label: 'Integration: kitman/GLO-108/integration in acme/web, made from main',
          name: 'kitman/GLO-108/integration'
        }
      ]
    })
  })

  test('names the layer each Input field came from', () => {
    const shown = shownAs('running', {
      header: {
        loopTitle: 'Release',
        inputSources: [
          { field: 'taskId', layer: 'run' },
          { field: 'prerelease', layer: 'mission', when: 'milestone-done' },
          { field: 'autoFix', layer: 'kit' }
        ]
      }
    })

    expect(runHeaderFacts(shown, undefined, now)).toMatchObject({
      inputSources: [
        'taskId from the Run',
        'prerelease from its Mission, for milestone-done',
        "autoFix from the Kit's values"
      ]
    })
  })

  test('names no private Mission or Milestone a Release Run ships', () => {
    expect(
      releaseScopeWords({
        kind: 'milestone',
        missionId: 'project-1',
        milestoneId: 'milestone-1',
        tasks: [{ id: 'task-1', key: 'KIT-1', title: 'One' }]
      })
    ).toBe('Ships a Milestone of a Mission: KIT-1')
  })

  test('says how long a Run has waited on its open Question, failed, stopped or queued', () => {
    const settled = { ...run, completedAt: at(29, 30) }
    const { startedAt: _started, ...neverStarted } = run

    expect(runHeaderFacts(shownAs('needs_you', { questions: [question()] }), undefined, now).duration).toBe(
      'Waiting on you for 6m'
    )
    expect(
      runHeaderFacts(
        shownAs('needs_you', { questionsBelow: [{ name: 'rebuild:1', question: question() }] }),
        undefined,
        now
      ).duration
    ).toBe('Waiting on you for 6m')
    expect(runHeaderFacts(shownAs('failed', { run: settled }), undefined, now).duration).toBe('Failed after 27m 30s')
    expect(runHeaderFacts(shownAs('stopped', { run: settled }), undefined, now).duration).toBe('Stopped after 27m 30s')
    expect(runHeaderFacts(shownAs('queued', { run: neverStarted }), undefined, now).duration).toBe('Queued for 23m')
    expect(runHeaderFacts(shownAs('queued'), undefined, now).duration).toBe('23m since start, waiting for a Runner')
    expect(runHeaderFacts(shownAs('blocked'), undefined, now).duration).toBe('Blocked for 23m')
    expect(runHeaderFacts(shownAs('paused', { run: { ...run, pausedAt: at(20) } }), undefined, now).duration).toBe(
      'Paused for 5m'
    )
  })

  test('shows what the Run spent with its Child Runs and what it spent itself', () => {
    const tokensWithChildRuns = { input: '9007199254740993', output: '45600', cached: '98000000' }
    const tokens = { input: 900, output: 12_345, cached: 0 }

    expect(runHeaderFacts(shownAs('running', { tokens, tokensWithChildRuns }), undefined, now).tokens).toEqual([
      'Tokens with Child Runs: 9,007,199,254,740,993 input, 45,600 output, 98,000,000 cached',
      'Tokens, the Run’s own: 900 input, 12,345 output, 0 cached'
    ])
    expect(runHeaderFacts(shownAs('running', { tokensWithChildRuns }), undefined, now).tokens?.[1]).toBe(
      'Tokens, the Run’s own: none reported'
    )
    expect(runHeaderFacts(shownAs('running'), undefined, now).tokens).toEqual([
      'Tokens with Child Runs: none reported',
      'Tokens, the Run’s own: none reported'
    ])
  })

  test('says a Run started by hand was', () => {
    const shown = shownAs('running', {
      header: { loopTitle: 'Build', startedBy: { kind: 'event', event: 'manual.requested' } }
    })

    expect(runHeaderFacts(shown, undefined, now).startedBy).toBe('Started by hand')
  })
})

describe('runBanner', () => {
  test('asks the open Question, answered in place', () => {
    const open = question({ id: 'q-2' })

    expect(runBanner(shownAs('needs_you', { questions: [question({ status: 'answered' }), open] }))).toEqual({
      kind: 'question',
      title: 'fix:1 asks',
      questions: [open]
    })
  })

  test('asks every open Question as one questionnaire, the one a link names first', () => {
    const shown = shownAs('needs_you', {
      questions: [question({ id: 'q-1' }), question({ id: 'q-2' }), question({ id: 'q-3', status: 'answered' })]
    })

    expect(runBanner(shown, 'q-2')).toMatchObject({
      title: '2 Questions for you',
      questions: [{ id: 'q-2' }, { id: 'q-1' }]
    })
    expect(runBanner(shown, 'q-3')).toMatchObject({ questions: [{ id: 'q-1' }, { id: 'q-2' }] })
  })

  test('asks a Child Run’s open Question, naming the Child Run', () => {
    const below = question({ id: 'q-child', runId: 'run-child', stepKey: 'implement' })

    expect(runBanner(shownAs('needs_you', { questionsBelow: [{ name: 'rebuild:1', question: below }] }))).toEqual({
      kind: 'question',
      title: 'rebuild:1 asks',
      questions: [below]
    })
  })

  test('asks the Run’s own Questions before those of the Runs below it, unless a link names one', () => {
    const shown = shownAs('needs_you', {
      questions: [question({ id: 'q-own' })],
      questionsBelow: [{ name: 'rebuild:1', question: question({ id: 'q-child', runId: 'run-child' }) }]
    })

    expect(runBanner(shown)).toMatchObject({
      title: '2 Questions for you',
      questions: [{ id: 'q-own' }, { id: 'q-child' }]
    })
    expect(runBanner(shown, 'q-child')).toMatchObject({ questions: [{ id: 'q-child' }, { id: 'q-own' }] })
  })

  test('leaves an agent’s ask for a host to a banner of its own, whatever the Run does', () => {
    const own = question({ id: 'q-own', networkHost: { host: 'docs.example.com', reason: 'Docs.' } })
    const below = question({ id: 'q-below', runId: 'run-child', networkHost: { host: 'example.com', reason: 'Docs.' } })
    const other = question({ id: 'q-other' })
    const asking = { questions: [own], questionsBelow: [{ name: 'review', question: below }] }

    expect(runBanner(shownAs('running', asking))).toBeUndefined()
    expect(runBanner(shownAs('needs_you', { ...asking, questions: [own, other] }))).toMatchObject({
      questions: [other]
    })
    expect(hostRequestBanner(shownAs('running', asking))).toEqual({
      kind: 'question',
      title: 'Agents ask to reach 2 hosts',
      questions: [own, below]
    })
    expect(hostRequestBanner(shownAs('needs_you', { ...asking, questions: [own, other] }), 'q-below')).toMatchObject({
      questions: [below, own]
    })
    expect(hostRequestBanner(shownAs('running', { questions: [own] }))?.title).toBe('fix:1 asks')
    expect(
      hostRequestBanner(shownAs('running', { questions: [{ ...own, status: 'answered' }, other] }))
    ).toBeUndefined()
  })

  test('says a paused Run keeps its work, and that steers wait', () => {
    expect(runBanner(shownAs('paused', { questions: [question()] }))).toEqual({
      kind: 'paused',
      title: 'Paused',
      text: 'Runners take none of its work until you resume it. A Step already running finishes, and steers wait for the next agent Step.'
    })
  })

  test('sends a blocked Run to the Runners page', () => {
    expect(runBanner(shownAs('blocked'))).toEqual({
      kind: 'blocked',
      title: 'No eligible Runner is online',
      text: 'The Run carries on when a Runner for its Team is online.',
      link: { label: 'Open Runners', to: '/runners' }
    })
  })

  test('names the Step a failed Run failed in and why', () => {
    const shown = shownAs('failed', {
      run: { ...run, status: 'failed', failureSummary: 'test: 1 of 3 checks failed' },
      graph: { columns: [[node('implement')], [node('verify:2', { kind: 'check', status: 'failed' })]], needs: [] }
    })

    expect(runBanner(shown)).toEqual({ kind: 'failed', title: 'Verify 2 failed', text: 'test: 1 of 3 checks failed' })
  })

  test('leads a failure with words a person can read and keeps the raw message as its detail', () => {
    const raw = 'StepFailed: Step "merge:2" failed: GitLab refused to merge'
    const shown = shownAs('failed', { run: { ...run, status: 'failed', failureSummary: raw } })

    expect(runBanner(shown)).toMatchObject({ kind: 'failed', text: 'GitLab refused to merge', detail: raw })
  })

  test('falls back to the failed attempt’s summary when the Run has none', () => {
    const shown = shownAs('failed', {
      run: { ...run, status: 'failed' },
      graph: {
        columns: [
          [
            node('implement', {
              status: 'failed',
              attempts: [{ id: 'a-1', attempt: 1, status: 'failed', failureSummary: 'lost its lease' }]
            })
          ]
        ],
        needs: []
      }
    })

    expect(runBanner(shown)).toEqual({ kind: 'failed', title: 'Implement failed', text: 'lost its lease' })
  })

  test('lists what a partial Run and its Child Runs report left open, before what failed', () => {
    const shown = shownAs('partial', {
      run: { ...run, status: 'completed', output: { settled: false, unsettled: ['f1: the relay can OOM the Runner'] } },
      children: [
        {
          runId: 'child-1',
          name: 'build',
          status: 'completed',
          createdAt: at(30),
          unsettled: ['Unresolved blocker at a.ts:1: OOM']
        }
      ],
      graph: { columns: [[node('implement')], [node('docs', { status: 'failed' })]], needs: [] }
    })

    expect(runBanner(shown)).toEqual({
      kind: 'partial',
      title: 'Finished with parts missing',
      items: ['f1: the relay can OOM the Runner', 'build: Unresolved blocker at a.ts:1: OOM', 'Docs failed']
    })
  })

  test('lists what a partial Run is missing: Child Runs and Steps that did not succeed, but no not-aligned verdict', () => {
    const shown = shownAs('partial', {
      run: {
        ...run,
        status: 'completed',
        alignment: {
          verdict: 'not_aligned',
          intentVersion: 1,
          reasons: ['A delivery that gives up is not visible'],
          judgedAt: at(36)
        }
      },
      graph: {
        columns: [
          [node('implement')],
          [
            node('build:KIT-1', { kind: 'child', status: 'succeeded' }),
            node('build:KIT-2', { kind: 'child', status: 'stopped' }),
            node('docs', { status: 'failed' })
          ]
        ],
        needs: []
      }
    })

    expect(runBanner(shown)).toEqual({
      kind: 'partial',
      title: 'Finished with parts missing',
      items: ['Build KIT 2 stopped', 'Docs failed']
    })
  })

  test('says where a queued Child Run it waits on stands in the queue, among its own places', () => {
    const place = (name: string, position: number): RunQueuePlace => ({
      kind: 'queue',
      name,
      workUnitId: name,
      rank: 'in_progress',
      position,
      reason: 'behind 1 Run already in progress'
    })

    const waiting = [{ kind: 'child' as const, name: 'review', runId: 'run-review' }]
    const queuedBelow = [place('review › pin', 10)]

    expect(runBanner(shownAs('queued', { waiting, queuedBelow }))).toEqual({
      kind: 'queued',
      title: 'Waiting for a Runner slot',
      items: ['review › pin: #10 in the queue, behind 1 Run already in progress']
    })
    expect(runBanner(shownAs('queued', { waiting: [...waiting, place('fix', 12)], queuedBelow }))).toMatchObject({
      items: [expect.stringMatching(/^review › pin: #10 /), expect.stringMatching(/^fix: #12 /)]
    })
  })

  test("says where a queued Run's work stands in the queue and what is ahead of it", () => {
    const shown = shownAs('queued', {
      waiting: [
        {
          kind: 'queue',
          name: 'review:2',
          workUnitId: 'unit-2',
          rank: 'in_progress',
          position: 3,
          reason: 'behind 2 Runs already in progress'
        },
        {
          kind: 'queue',
          name: 'program',
          workUnitId: 'unit-1',
          rank: 'finishing',
          position: 1,
          reason: 'next in line for a free Runner slot'
        },
        { kind: 'question', name: 'clarify', questionId: 'question-1' }
      ]
    })

    expect(runBanner(shown)).toEqual({
      kind: 'queued',
      title: 'Waiting for a Runner slot',
      items: [
        'program: #1 in the queue, next in line for a free Runner slot',
        'review:2: #3 in the queue, behind 2 Runs already in progress'
      ]
    })
  })

  test('says a queued Run waits for its Runner to update, instead of for a slot', () => {
    const shown = shownAs('queued', {
      waiting: [
        {
          kind: 'queue',
          name: 'program',
          workUnitId: 'unit-1',
          rank: 'in_progress',
          position: 5,
          reason: 'behind 4 Runs already in progress',
          updating:
            'Runner "build-box" is draining to update to kitman 0.14.2: it takes no work until KIT-541 build finishes, or, for agent Steps, until 2026-11-28 15:43 UTC'
        }
      ]
    })

    expect(runBanner(shown)).toEqual({
      kind: 'queued',
      title: 'Waiting for a Runner to update',
      items: [
        'program: Runner "build-box" is draining to update to kitman 0.14.2: it takes no work until KIT-541 build finishes, or, for agent Steps, until 2026-11-28 15:43 UTC'
      ]
    })
  })

  test('says a queued Run waits for disk space when its Runner paused on disk_low', () => {
    const shown = shownAs('queued', {
      waiting: [
        {
          kind: 'queue',
          name: 'program',
          workUnitId: 'unit-1',
          rank: 'in_progress',
          position: 2,
          reason: 'behind 1 Run queued earlier',
          diskLow: 'Runner "build-box" paused claiming work because its disk is low'
        }
      ]
    })

    expect(runBanner(shown)).toEqual({
      kind: 'queued',
      title: 'Waiting for disk space on a Runner',
      items: ['program: Runner "build-box" paused claiming work because its disk is low']
    })
  })

  test('says of a queued Run that Runners keep giving its check back, not that it is next in line', () => {
    const shown = shownAs('queued', {
      waiting: [
        {
          kind: 'queue',
          name: 'verify',
          workUnitId: 'unit-1',
          rank: 'in_progress',
          position: 1,
          reason: 'next in line for a free Runner slot',
          givenBack: 'Runners claimed it 9 times in a row and gave it back unfinished each time'
        }
      ]
    })

    expect(runBanner(shown)).toEqual({
      kind: 'queued',
      title: 'Runners keep giving its check back',
      items: ['verify: Runners claimed it 9 times in a row and gave it back unfinished each time']
    })
  })

  test.each(['queued', 'running'] as const)('says a %s Run waits on quota, and until when', state => {
    const shown = shownAs(state, {
      waiting: [
        { kind: 'step', name: 'implement', stepAttemptId: 'unit-1' },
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

    expect(runBanner(shown)).toEqual({
      kind: 'queued',
      title: 'Waiting on quota',
      items: ['implement: waiting on quota until 2026-11-23 12:00 UTC']
    })
  })

  test('says a blocked Run’s quota wait beside its missing Runner', () => {
    const shown = shownAs('blocked', {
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

    expect(runBanner(shown)).toMatchObject({
      title: 'No eligible Runner is online',
      text: 'implement: waiting on quota until 2026-11-23 12:00 UTC. The Run carries on when a Runner for its Team is online.'
    })
  })

  test('says a Run waits its turn on a claim, and which Run holds it', () => {
    const shown = shownAs('queued', {
      waiting: [
        {
          kind: 'claim',
          name: 'turn:1',
          resource: 'merge:repo-1:main',
          holder: { runId: 'run-7', loopId: 'conductor' }
        }
      ]
    })

    expect(runBanner(shown)).toEqual({
      kind: 'turn',
      title: 'Waiting for its turn',
      items: ['Waiting for its turn on merge:repo-1:main, held by Run run-7 of conductor']
    })
  })

  test('says a running Run waits for a forge that did not answer, and when it asks again', () => {
    const firesAt = '2026-12-24T09:16:23.000Z'

    expect(
      runBanner(shownAs('running', { waiting: [{ kind: 'clock', name: 'looked#7/pipeline/unconfirmed/2', firesAt }] }))
    ).toEqual({
      kind: 'queued',
      title: 'Waiting for the forge',
      items: [`The forge did not answer looked#7/pipeline, asking again at ${firesAt}`]
    })
  })

  test('says a running Run waits until its base branch has the default branch’s recent work', () => {
    const behind = { branch: 'integration/inbox', base: 'master', runId: 'run-7' }

    expect(
      runBanner(
        shownAs('running', {
          waiting: [
            {
              kind: 'clock',
              name: 'kitman:target-branch/unconfirmed/2',
              firesAt: '2026-12-29T09:16:23.000Z',
              behind
            }
          ]
        })
      )
    ).toEqual({
      kind: 'queued',
      title: 'Waiting for its branch',
      items: ['Waiting until Kitman takes master into integration/inbox, in Run run-7']
    })
  })

  test('shows nothing beyond the header for a queued Run with no place yet, running, succeeded and stopped', () => {
    const quiet: readonly RunDisplayState[] = ['queued', 'running', 'succeeded', 'stopped']

    expect(quiet.map(state => runBanner(shownAs(state)))).toEqual([undefined, undefined, undefined, undefined])
  })
})

describe('runPrimaryAction', () => {
  const stop = { id: 'stop', title: 'Stop', kind: 'stop' as const }
  const offered = [stop, { id: 'resume', title: 'Resume', kind: 'resume' as const }]

  test('leads with Answer, Retry, Resume or Stop by display state, and Retry and Resume both resume the Run', () => {
    expect(Object.fromEntries(RunDisplayStates.map(state => [state, runPrimaryAction(state, offered)]))).toEqual({
      queued: { kind: 'stop', label: 'Stop', operation: 'stopRun' },
      running: { kind: 'stop', label: 'Stop', operation: 'stopRun' },
      paused: { kind: 'resume', label: 'Resume', operation: 'resumeRun' },
      needs_you: { kind: 'answer', label: 'Answer', operation: 'answerRun' },
      blocked: undefined,
      failed: { kind: 'retry', label: 'Retry', operation: 'resumeRun' },
      stopped: { kind: 'resume', label: 'Resume', operation: 'resumeRun' },
      succeeded: undefined,
      partial: undefined
    })
  })

  test('leads a Partial Run, which the API never lets resume, with its first offer, or else a new Run of its Loop', () => {
    const offer = { id: 'offer-1', title: 'Improve code quality', kind: 'offer' as const, loop: 'code-quality' }

    expect(runPrimaryAction('partial', [], true)).toEqual({ kind: 'rerun', label: 'Run again', operation: 'startRun' })
    expect(runPrimaryAction('partial', [])).toBeUndefined()
    expect(runPrimaryAction('partial', [offer], true)).toEqual({
      kind: 'offer',
      label: 'Improve code quality',
      operation: 'takeRunAction',
      action: offer
    })
    expect(runOverflowActions('partial', [offer, { ...offer, id: 'offer-2' }])).toEqual([{ ...offer, id: 'offer-2' }])
  })

  test('offers no Retry, Resume or Stop the Run does not allow now', () => {
    expect(runPrimaryAction('failed', [])).toBeUndefined()
    expect(runPrimaryAction('running', [])).toBeUndefined()
    expect(runPrimaryAction('needs_you', [])).toEqual({ kind: 'answer', label: 'Answer', operation: 'answerRun' })
  })

  test('moves the Run’s other actions to the overflow menu', () => {
    const offer = { id: 'offer-1', title: 'Improve code quality', kind: 'offer' as const, loop: 'code-quality' }

    expect(runOverflowActions('blocked', [...offered, offer])).toEqual([...offered, offer])
    expect(runOverflowActions('running', [stop, offer])).toEqual([offer])
  })

  test('gives Pause a button of its own beside the lead action, not the overflow menu', () => {
    const pause = { id: 'pause', title: 'Pause the Run', kind: 'pause' as const }

    expect(runOverflowActions('running', [stop, pause])).toEqual([])
    expect(runPauseAction([stop, pause])).toEqual(pause)
    expect(runPauseAction([stop])).toBeUndefined()
  })
})

describe('runGraphEnd', () => {
  test('promises more Steps while the Run is unsettled, and ends a settled one', () => {
    expect(RunDisplayStates.map(state => [state, runGraphEnd(state)])).toEqual([
      ['queued', 'Next Steps appear as the Loop reaches them'],
      ['running', 'Next Steps appear as the Loop reaches them'],
      ['paused', 'Next Steps appear once the Run resumes'],
      ['needs_you', 'Next Steps appear as the Loop reaches them'],
      ['blocked', 'Next Steps appear as the Loop reaches them'],
      ['failed', undefined],
      ['stopped', undefined],
      ['succeeded', undefined],
      ['partial', undefined]
    ])
  })
})

describe('graphOffers', () => {
  const offer = { id: 'offer-1', title: 'Improve code quality', kind: 'offer' as const }

  test('shows the Run’s offers as a node only once it settles', () => {
    expect(graphOffers({ status: 'running' }, [offer, { id: 'stop', title: 'Stop', kind: 'stop' }])).toEqual([])
    expect(graphOffers({ status: 'completed' }, [offer, { id: 'stop', title: 'Stop', kind: 'stop' }])).toEqual([offer])
  })
})

describe('runFindings', () => {
  const artifact = (id: string, kind: string, data: RunArtifact['data'], runId = 'run-1'): RunArtifact => ({
    id,
    runId,
    step: 'review:findings',
    kind,
    title: 'Review findings',
    text: 'Kitman review',
    data,
    createdAt: at(20)
  })

  test('lists every review-findings artifact in the lineage, with severity, where, and the seats that raised it', () => {
    const findings = runFindings([
      artifact(
        'a-1',
        'review-findings',
        {
          findings: [
            {
              id: 'src/a.ts:10',
              severity: 'blocker',
              file: 'src/a.ts',
              line: 10,
              detail: 'Budget is lost on restart',
              seats: ['correctness']
            },
            {
              id: 'src/b.ts:4',
              severity: 'minor',
              file: 'src/b.ts',
              line: 4,
              detail: 'Unseeded jitter',
              seats: ['standards', 'correctness']
            }
          ]
        },
        'run-review'
      ),
      artifact('a-2', 'notes', { findings: [{ severity: 'major', file: 'x', line: 1, detail: 'not a finding' }] }),
      artifact('a-3', 'review-findings', {
        findings: [
          { severity: 'major', file: 'scope', line: 0, detail: 'A criterion is not met', seats: [] },
          { nonsense: true }
        ]
      })
    ])

    expect(findings).toEqual([
      {
        key: 'a-1:0',
        severity: 'blocker',
        detail: 'Budget is lost on restart',
        where: 'src/a.ts:10',
        seats: ['correctness'],
        runId: 'run-review',
        outOfScope: false
      },
      {
        key: 'a-1:1',
        severity: 'minor',
        detail: 'Unseeded jitter',
        where: 'src/b.ts:4',
        seats: ['standards', 'correctness'],
        runId: 'run-review',
        outOfScope: false
      },
      {
        key: 'a-3:0',
        severity: 'major',
        detail: 'A criterion is not met',
        where: 'scope',
        seats: [],
        runId: 'run-1',
        outOfScope: false
      }
    ])
  })

  test('lists a finding on a Surface by its place there, as it has no file', () => {
    const page = { kind: 'surface', surface: 'web', target: 'settings', variant: 'phone-dark' }

    const [missing, down] = runFindings([
      artifact('a-1', 'review-findings', {
        findings: [
          {
            severity: 'major',
            subject: { ...page, check: 'not_found' },
            detail: 'No page answered',
            seats: ['look']
          },
          {
            severity: 'blocker',
            subject: { kind: 'surface', surface: 'web', check: 'not_up' },
            detail: 'Down',
            seats: []
          }
        ]
      })
    ])

    expect(missing).toMatchObject({ severity: 'major', detail: 'No page answered', where: 'web, settings, phone-dark' })
    expect(down).toMatchObject({ severity: 'blocker', where: 'web' })
  })

  test('lists each out-of-scope finding on one page of a Surface once, apart from another in the same words', () => {
    const clipped = (name: string) => ({
      id: `surface:web/settings/*/judged/clipping/button/${name}`,
      severity: 'minor',
      subject: {
        kind: 'surface',
        surface: 'web',
        target: 'settings',
        check: 'judged',
        defect: { kind: 'clipping', element: { role: 'button', name } }
      },
      detail: 'A label is clipped',
      seats: ['look']
    })

    const outOfScopeFindings = [clipped('Save'), clipped('Cancel')]

    const findings = runFindings(
      ['a-1', 'a-2'].map(id => artifact(id, 'review-findings', { findings: [], outOfScopeFindings }))
    )

    expect(findings.map(({ key }) => key)).toEqual(['a-2:out-of-scope:0', 'a-2:out-of-scope:1'])
  })

  test('lists what reviews found in the Task’s out-of-scope cases last, told apart and once, as the latest review gave it', () => {
    const finding = { file: 'src/a.ts', line: 10, detail: 'Budget is lost on restart', seats: ['correctness'] }

    const findings = runFindings([
      artifact('a-1', 'review-findings', { findings: [], outOfScopeFindings: [{ ...finding, severity: 'minor' }] }),
      artifact('a-2', 'review-findings', {
        findings: [{ ...finding, severity: 'minor' }],
        outOfScopeFindings: [{ ...finding, severity: 'major', seats: ['correctness', 'standards'] }]
      })
    ])

    expect(findings).toMatchObject([
      { key: 'a-2:0', severity: 'minor', outOfScope: false },
      {
        key: 'a-2:out-of-scope:0',
        severity: 'major',
        where: 'src/a.ts:10',
        seats: ['correctness', 'standards'],
        outOfScope: true
      }
    ])
    expect(findings).toHaveLength(2)
  })

  test('lists a finding in a listed case in code approved before with the rest out of scope, at its severity', () => {
    const findings = runFindings([
      artifact('a-1', 'review-findings', {
        findings: [],
        approvedFindings: [
          { file: 'src/a.ts', line: 10, detail: 'Skips it', seats: ['quality'], severity: 'major', item: 'SAML' },
          { file: 'src/b.ts', line: 1, detail: 'Names it badly', seats: ['quality'], severity: 'minor' }
        ]
      })
    ])

    expect(findings).toMatchObject([
      {
        key: 'a-1:approved:0',
        severity: 'major',
        detail: 'Skips it (Out of scope: SAML; in code approved before)',
        outOfScope: true
      }
    ])
    expect(findings).toHaveLength(1)

    const ordered = runFindings([
      artifact('a-1', 'review-findings', {
        findings: [],
        approvedFindings: [
          { file: 'src/a.ts', line: 10, detail: 'Skips it', seats: ['quality'], severity: 'major', item: 'SAML' }
        ]
      }),
      artifact('a-2', 'review-findings', {
        findings: [],
        outOfScopeFindings: [
          { file: 'src/c.ts', line: 2, detail: 'Drops it', seats: ['quality'], severity: 'minor', item: 'SAML' }
        ]
      })
    ])

    expect(ordered.map(finding => finding.key)).toEqual(['a-1:approved:0', 'a-2:out-of-scope:0'])
  })

  test('lists one excluded problem once when a later review repeats it in another list', () => {
    const excluded = {
      file: 'src/a.ts',
      line: 10,
      detail: 'Skips it',
      seats: ['quality'],
      severity: 'major',
      item: 'SAML'
    }

    const findings = runFindings([
      artifact('a-1', 'review-findings', {
        findings: [],
        outOfScopeFindings: [excluded]
      }),
      artifact('a-2', 'review-findings', {
        findings: [],
        approvedFindings: [excluded]
      }),
      artifact('a-3', 'review-findings', {
        findings: [],
        outOfScopeFindings: [{ ...excluded, item: 'Offline' }]
      })
    ])

    expect(findings).toMatchObject([
      {
        key: 'a-2:approved:0',
        detail: 'Skips it (Out of scope: SAML; in code approved before)'
      },
      { key: 'a-3:out-of-scope:0', detail: 'Skips it (Out of scope: Offline)' }
    ])
    expect(findings).toHaveLength(2)
  })

  test('lists one excluded problem once however each round words its rule and checked cases', () => {
    const excluded = {
      file: 'src/a.ts',
      line: 10,
      seats: ['quality'],
      severity: 'major',
      item: 'SAML',
      problem: 'Skips it'
    }

    const findings = runFindings([
      artifact('a-1', 'review-findings', {
        findings: [],
        outOfScopeFindings: [{ ...excluded, detail: '[Verify it] Skips it' }]
      }),
      artifact('a-2', 'review-findings', {
        findings: [],
        approvedFindings: [{ ...excluded, detail: 'Skips it Checked and fine: the issuer.' }]
      })
    ])

    expect(findings).toMatchObject([{ key: 'a-2:approved:0' }])
    expect(findings).toHaveLength(1)
  })
})

describe('a defined Step’s visit', () => {
  test('says how it ended, in its meta and its accessible name', () => {
    const [column] = runPipeline(
      { columns: [[node('step/climbed#2', { kind: 'activity', endedAt: at(2), outcome: 'Reverted' })]] },
      now
    )

    expect(column?.nodes.map(({ name, meta }) => [name, meta])).toEqual([
      ['Climbed#2, Activity, succeeded, Reverted, agent_work/step/climbed#2', 'Activity · Reverted']
    ])
  })
})

describe('runPipeline of a Plan Run', () => {
  const build = (key: string, extra: Partial<RunGraphNode> = {}) =>
    node(`ticketBuilt[${key}]/buildTried/build`, { id: `call/${key}`, kind: 'child', startedAt: at(10), ...extra })

  const record = node('step/ticketBuilt[api]', { id: 'step/ticketBuilt[api]', kind: 'activity', startedAt: at(20) })

  const graph: RunGraph = {
    columns: [[node('drafted/plan', { startedAt: at(2) })], [build('api'), build('cli')], [record]],
    needs: [],
    waves: [
      [
        {
          key: 'api',
          title: 'Build api',
          status: 'succeeded',
          outcome: 'merged',
          startedAt: at(10),
          endedAt: at(20),
          steps: ['call/api', 'step/ticketBuilt[api]']
        },
        { key: 'cli', title: 'Build cli', status: 'needs_you', startedAt: at(10), steps: ['call/cli'] }
      ],
      [{ key: 'web', title: 'Build web', status: 'queued', steps: [] }]
    ]
  }

  test('draws each wave as a column with one entry per ticket, holding its Steps', () => {
    const pipeline = runPipeline(graph, now)

    expect(pipeline.map(column => [column.name, column.label])).toEqual([
      ['Column 1 of 3', undefined],
      ['Column 2 of 3, wave 1 of 2', 'wave 1 of 2'],
      ['Column 3 of 3, wave 2 of 2', 'wave 2 of 2']
    ])
    expect(pipeline.flatMap(column => column.nodes.map(view => view.node.name))).toEqual(['drafted/plan'])
    expect(
      pipeline.flatMap(column =>
        column.tickets.map(view => [view.name, view.meta, view.steps.map(step => step.node.id)])
      )
    ).toEqual([
      ['api Build api, ticket, merged', 'Merged · 10m', ['call/api']],
      ['cli Build cli, ticket, needs you', 'Needs you · 15m so far', ['call/cli']],
      ['web Build web, ticket, queued', 'Queued', []]
    ])
  })

  test('keys a column by its wave or its first Step, so one more column moves none', () => {
    const delivery = [node('delivered/deliver:repo-a', { startedAt: at(30) })]
    const grown = runPipeline({ ...graph, columns: [...graph.columns, delivery] }, now).map(column => column.key)

    expect(runPipeline(graph, now).map(column => column.key)).toEqual([
      'steps agent_work/drafted/plan',
      'wave 1',
      'wave 2'
    ])
    expect(grown).toEqual([
      'steps agent_work/drafted/plan',
      'wave 1',
      'wave 2',
      'steps agent_work/delivered/deliver:repo-a'
    ])
  })

  test('counts up the time of an open ticket only', () => {
    const stopped = { key: 'cli', title: 'Build cli', status: 'stopped', startedAt: at(10), steps: [] } as const

    expect(runTicketView(stopped, new Map(), now).meta).toBe('Stopped')
  })

  test('draws every Step where lines join the Child Runs', () => {
    expect(runPipeline(graph, now, 'dependencies').map(column => column.nodes.map(view => view.node.id))).toEqual(
      graph.columns.map(column => column.map(entry => entry.id))
    )
  })
})

describe('stepLabel', () => {
  test('reads a Step id as words and keeps a name that already is', () => {
    expect(
      [
        'write_back/write-back:1',
        'sync/sync:1',
        'verify:1',
        'verify:2',
        'review/review:correctness:2',
        'release-gate-failed',
        'start-fix',
        'implement',
        'target-verify:3:0',
        'target-verify:3:1',
        'Implement the fix'
      ].map(stepLabel)
    ).toEqual([
      'Write back',
      'Sync',
      'Verify',
      'Verify 2',
      'Review correctness 2',
      'Release gate failed',
      'Start fix',
      'Implement',
      'Target verify 3 0',
      'Target verify 3',
      'Implement the fix'
    ])
  })
})

describe('runPipeline', () => {
  const graph = {
    columns: [
      [node('implement', { agent: { id: 'implementer' } })],
      [
        node('review:correctness', { startedAt: at(12), endedAt: at(16, 2), agent: { id: 'reviewer' } }),
        node('review:security', { startedAt: at(12), endedAt: undefined, status: 'running' })
      ],
      [
        node('docs', {
          kind: 'child',
          child: { runId: 'run-2', loopTitle: 'Docs', display: { state: 'queued', retried: false } },
          status: 'queued',
          endedAt: undefined,
          startedAt: at(24)
        })
      ]
    ]
  }

  test('names each column by its place, and labels a column of two nodes as in parallel', () => {
    expect(runPipeline(graph, now).map(column => [column.name, column.label])).toEqual([
      ['Column 1 of 3', undefined],
      ['Column 2 of 3', 'in parallel'],
      ['Column 3 of 3', undefined]
    ])
  })

  test('marks a Step that ran on a fallback with what it ran on and why, and no other', () => {
    const fellBack = node('review', {
      fallback: {
        harness: 'claude',
        model: 'opus',
        firstChoice: { harness: 'pi', model: 'gpt-6.2-sol', reason: 'out_of_quota' }
      }
    })

    const nodes = runPipeline({ columns: [[node('implement')], [fellBack]] }, now).flatMap(column => column.nodes)

    expect(nodes.map(view => view.fallback)).toEqual([
      undefined,
      'Fallback: claude · opus. First choice pi · gpt-6.2-sol: out of quota'
    ])
  })

  test('names each node by its label, kind, status and id, and shows its kind, Agent and duration', () => {
    const nodes = runPipeline(graph, now).flatMap(column => column.nodes)

    expect(nodes.map(view => [view.name, view.meta, view.status.label])).toEqual([
      ['Implement, agent Step, succeeded, agent_work/implement', 'agent · implementer · 9m 12s', 'Succeeded'],
      [
        'Review correctness, agent Step, succeeded, agent_work/review:correctness',
        'agent · reviewer · 4m 2s',
        'Succeeded'
      ],
      ['Review security, agent Step, running, agent_work/review:security', 'agent · 13m so far', 'Running'],
      ['Docs, Child Run, queued, agent_work/docs', 'Docs Run · 1m so far', 'Queued']
    ])
  })

  test('marks a failed Step a later attempt of the same Step superseded as retried, out of the failed colour', () => {
    const nodes = runPipeline(
      {
        columns: [
          [node('verify:1', { status: 'failed' })],
          [node('implement:2')],
          [node('verify:2')],
          [node('review:1', { status: 'failed' })]
        ]
      },
      now
    ).flatMap(column => column.nodes)

    expect(nodes[0]?.meta).toBe('failed, retried · agent · 9m 12s')
    expect(nodes.map(view => [view.node.name, view.retried, view.status.role, view.name])).toEqual([
      ['verify:1', true, 'neutral', 'Verify, agent Step, failed, retried, agent_work/verify:1'],
      ['implement:2', false, 'done', 'Implement 2, agent Step, succeeded, agent_work/implement:2'],
      ['verify:2', false, 'done', 'Verify 2, agent Step, succeeded, agent_work/verify:2'],
      ['review:1', false, 'failed', 'Review, agent Step, failed, agent_work/review:1']
    ])
  })
})

describe('runHeaderFacts branch', () => {
  test('shortens a UUID in the branch and keeps the full name to copy', () => {
    const shown = shownAs('succeeded')

    const facts = runHeaderFacts(
      { ...shown, header: { ...shown.header, branch: 'kitman/run-01a22812-aaa1-7290-9282-b86a9de3c487' } },
      undefined,
      now
    )

    expect(facts.branch).toEqual({
      label: 'kitman/run-01a22812…',
      name: 'kitman/run-01a22812-aaa1-7290-9282-b86a9de3c487'
    })
  })

  test('leaves a branch without a UUID as it is', () => {
    const shown = shownAs('succeeded')

    expect(
      runHeaderFacts({ ...shown, header: { ...shown.header, branch: 'feature/KIT-314' } }, undefined, now).branch
    ).toEqual({
      label: 'feature/KIT-314',
      name: 'feature/KIT-314'
    })
  })
})

describe('runOutlineNodeView', () => {
  const implement = node('implement', { agent: { id: 'implementer' } })

  test("reads a reached node with its newest Step's facts, and one ahead with where it is written", () => {
    const steps = graphNodesById({ columns: [[implement]] })

    const reached = runOutlineNodeView(
      { kind: 'step', label: 'agentWork implement as implementer', state: 'succeeded', steps: [implement.id] },
      steps,
      now
    )

    const ahead = runOutlineNodeView(
      { kind: 'step', label: 'verify checks', state: 'upcoming', at: 'src/build.ts:40' },
      steps,
      now
    )

    expect([reached.name, reached.status.label, reached.meta, reached.step?.id]).toEqual([
      'agentWork implement as implementer, succeeded',
      'Succeeded',
      'agent · implementer · 9m 12s',
      implement.id
    ])
    expect([ahead.name, ahead.status.label, ahead.meta, ahead.step]).toEqual([
      'verify checks, upcoming',
      'Upcoming',
      'src/build.ts:40',
      undefined
    ])
  })

  test('marks a Step the outline lacks', () => {
    const view = runOutlineNodeView(
      { kind: 'journaled', label: 'stray', state: 'not_taken', unlisted: true },
      new Map(),
      now
    )

    expect([view.name, view.status.label]).toEqual(['stray, not in the outline, not taken', 'Not taken'])
  })
})

describe('readableLoopTitle', () => {
  test('keeps a declared title and puts an id standing in for one in words', () => {
    expect(readableLoopTitle({ id: 'build', title: 'Build it' })).toBe('Build it')
    expect(readableLoopTitle({ id: 'mission-update', title: 'mission-update' })).toBe('Mission update')
  })
})
