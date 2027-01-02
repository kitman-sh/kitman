import { describe, expect, test } from 'vitest'
import type { Question, Run, RunShow, RunWaiting } from './loop'
import { listedSummary, runDisplay, unsettledItems, type RunDisplayInput } from './run-display'
import { mergeTurnResource } from './resource-claim'

const run = (status: Run['status'], fields: Partial<Run> = {}): Run => ({
  id: 'run-1',
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  loopId: 'build',
  resourceVersion: 1,
  status,
  trigger: { event: 'manual', eventId: 'event-1', occurredAt: '2026-10-09T10:00:00.000Z', metadata: {} },
  state: { stepStates: [], resultMetadata: {} },
  createdAt: '2026-10-09T10:00:00.000Z',
  updatedAt: '2026-10-09T11:00:00.000Z',
  ...fields
})

const question = (prompt: string, status: Question['status'] = 'open'): Question => ({
  id: `question-${prompt}`,
  workspaceId: 'workspace-1',
  runId: 'run-1',
  stepKey: 'scope',
  waitId: 'wait-1',
  prompt,
  acceptsDrafts: false,
  askerWriting: false,
  responderPolicy: { eligibleMemberIds: ['user-1'], allowWorkspaceAdmins: true },
  status,
  createdAt: '2026-10-09T11:30:00.000Z',
  updatedAt: '2026-10-09T11:30:00.000Z'
})

const step = (name: string, ...statuses: RunShow['steps'][number]['status'][]): RunShow['steps'][number] => ({
  name,
  status: statuses.at(-1) ?? 'completed',
  startedAt: '2026-10-09T10:00:00.000Z',
  attempts: statuses.map((status, index) => ({ id: `${name}-${index + 1}`, attempt: index + 1, status }))
})

const child = (name: string, status: Run['status']): RunShow['children'][number] => ({
  runId: `child-${name}`,
  name,
  status,
  createdAt: '2026-10-09T10:00:00.000Z'
})

const input = (shown: Run, fields: Partial<RunDisplayInput> = {}): RunDisplayInput => ({
  run: shown,
  steps: [],
  questions: [],
  children: [],
  waiting: [],
  claimed: true,
  runnerOnline: true,
  failedChecks: [],
  ...fields
})

describe('runDisplay', () => {
  test('a paused unsettled Run is paused before anything else, and says what it was in', () => {
    const paused = run('running', {
      pausedAt: '2026-10-09T11:40:00.000Z',
      pausedBy: { actorType: 'human', actorId: 'user-1' }
    })

    expect(
      runDisplay(
        input(paused, { steps: [step('build', 'running')], questions: [question('Which scope?')], runnerOnline: false })
      )
    ).toEqual({ state: 'paused', retried: false, summary: 'Paused; In build' })
  })

  test('a settled Run left paused shows as its settled state', () => {
    expect(runDisplay(input(run('canceled', { pausedAt: '2026-10-09T11:40:00.000Z' })))).toEqual({
      state: 'stopped',
      retried: false
    })
  })

  test('an unsettled Run with an open Question needs you, and says what it asks', () => {
    expect(
      runDisplay(input(run('running'), { questions: [question('Old?', 'answered'), question('Which scope?')] }))
    ).toEqual({ state: 'needs_you', retried: false, summary: 'Which scope?' })
  })

  test('a Run whose agent asked for a host, its own or a Child Run’s, shows as working', () => {
    const request = {
      ...question('Step "build" asks to reach docs.example.com'),
      networkHost: { host: 'docs.example.com' }
    }

    expect(
      runDisplay(
        input(run('running'), {
          steps: [step('build', 'running')],
          questions: [request],
          questionsBelow: [{ name: 'review', question: request }]
        })
      )
    ).toEqual({ state: 'running', retried: false, summary: 'In build' })
    expect(runDisplay(input(run('running'), { questions: [request, question('Which scope?')] }))).toMatchObject({
      state: 'needs_you',
      summary: 'Which scope?'
    })
  })

  test('an unsettled Run whose Child Run asks a person needs you, naming the Child Run and its Question', () => {
    const asked = { ...question('Which limit?'), id: 'question-limit', runId: 'child-build' }

    expect(
      runDisplay(
        input(run('running'), {
          runnerOnline: false,
          questionsBelow: [{ name: 'build:output-limits', question: asked }]
        })
      )
    ).toEqual({
      state: 'needs_you',
      retried: false,
      summary: 'build:output-limits asks: Which limit?',
      childQuestion: {
        runId: 'child-build',
        name: 'build:output-limits',
        questionId: 'question-limit',
        prompt: 'Which limit?'
      }
    })
  })

  test("a Run's own open Question comes before one below it", () => {
    expect(
      runDisplay(
        input(run('running'), {
          questions: [question('Ship it?')],
          questionsBelow: [{ name: 'review', question: question('Which scope?') }]
        })
      )
    ).toEqual({ state: 'needs_you', retried: false, summary: 'Ship it?' })
  })

  test('a settled Run shows its own state whatever is open below it', () => {
    expect(
      runDisplay(
        input(run('canceled'), {
          questionsBelow: [{ name: 'review', question: question('Which scope?') }]
        })
      ).state
    ).toBe('stopped')
  })

  test('an open Question needs you even when no eligible Runner is online', () => {
    expect(runDisplay(input(run('blocked'), { questions: [question('Ship it?')], runnerOnline: false }))).toEqual({
      state: 'needs_you',
      retried: false,
      summary: 'Ship it?'
    })
  })

  test('an unsettled Run no eligible Runner is online for is blocked', () => {
    expect(runDisplay(input(run('pending'), { runnerOnline: false }))).toEqual({
      state: 'blocked',
      retried: false,
      summary: 'No eligible Runner is online'
    })
  })

  test('a pending Run with a Runner online is queued', () => {
    expect(runDisplay(input(run('pending')))).toEqual({ state: 'queued', retried: false })
  })

  test('a running Run no Runner has ever claimed is queued', () => {
    expect(runDisplay(input(run('running'), { claimed: false }))).toEqual({ state: 'queued', retried: false })
  })

  test('a queued Run says its place in the queue and why it waits', () => {
    expect(
      runDisplay(
        input(run('running'), {
          claimed: false,
          waiting: [
            {
              kind: 'queue',
              name: 'program',
              workUnitId: 'unit-1',
              rank: 'new',
              position: 3,
              reason: 'behind 1 Run already in progress, 1 Run of a more urgent Task'
            }
          ]
        })
      )
    ).toEqual({
      state: 'queued',
      retried: false,
      summary: '#3 in the queue, behind 1 Run already in progress, 1 Run of a more urgent Task'
    })
  })

  test('a Run waiting its turn on a claim says so, and for whom', () => {
    const turn = { kind: 'claim', name: 'turn:2', resource: 'merge:repo-1:main' } as const

    const waiting = (entry: RunWaiting) =>
      runDisplay(input(run('running'), { claimed: false, waiting: [entry] })).summary

    expect(waiting({ ...turn, holder: { runId: 'run-7', loopId: 'conductor' } })).toBe(
      'Waiting for its turn on merge:repo-1:main, held by Run run-7 of conductor'
    )
    expect(waiting(turn)).toBe('Waiting for its turn on merge:repo-1:main, held by a Run of a private Team')
    expect(
      waiting({
        ...turn,
        heldBy: { actorId: 'user-1', name: 'Ada', since: '2026-11-22T09:00:00.000Z', reason: '0.14.0-rc.1 is cut' }
      })
    ).toBe('Waiting for its turn on merge:repo-1:main, held by Ada since 2026-11-22T09:00:00.000Z: 0.14.0-rc.1 is cut')
  })

  test('names the merge turn of a RepoBinding branch as Conductor claims it', () => {
    expect(mergeTurnResource('Repo_1', 'release/0.14.0')).toBe('merge:repo_1:release-0.14.0')
    expect(mergeTurnResource(undefined, 'main')).toBe('merge:main')
  })

  test('a running Run whose next Step waits for a slot says where that Step is in the queue', () => {
    expect(
      runDisplay(
        input(run('running'), {
          steps: [step('review', 'waiting')],
          waiting: [
            { kind: 'step', name: 'review', stepAttemptId: 'review-1' },
            {
              kind: 'queue',
              name: 'review',
              workUnitId: 'review-1',
              rank: 'in_progress',
              position: 1,
              reason: 'next in line for a free Runner slot'
            }
          ]
        })
      )
    ).toEqual({
      state: 'running',
      retried: false,
      summary: 'In review; #1 in the queue, next in line for a free Runner slot'
    })
  })

  describe('a running Run waiting on a Child Run', () => {
    const place = (position: number): Extract<RunWaiting, { readonly kind: 'queue' }> => ({
      kind: 'queue',
      name: 'pin',
      workUnitId: `pin-${position}`,
      rank: 'in_progress',
      position,
      reason: 'behind 1 Run already in progress'
    })

    const waitsOn = (...names: readonly string[]): RunWaiting[] =>
      names.map(name => ({ kind: 'child', name, runId: `child-${name}` }))

    test("is queued, with the Child Run's place, when the Child Run waits for a Runner slot", () => {
      expect(
        runDisplay(
          input(run('running'), {
            children: [child('review', 'running')],
            waiting: waitsOn('review'),
            queuedChildren: new Map([['child-review', [place(10)]]])
          })
        )
      ).toEqual({
        state: 'queued',
        retried: false,
        summary: '#10 in the queue, behind 1 Run already in progress; In review'
      })
    })

    test('names the first place of its queued Child Runs and its own', () => {
      expect(
        runDisplay(
          input(run('running'), {
            steps: [step('pin', 'waiting')],
            waiting: [...waitsOn('review', 'judge'), { kind: 'step', name: 'pin', stepAttemptId: 'pin-12' }, place(12)],
            queuedChildren: new Map([
              ['child-review', [place(10)]],
              ['child-judge', [place(4)]]
            ])
          })
        )
      ).toMatchObject({
        state: 'queued',
        summary: '#4 in the queue, behind 1 Run already in progress; In review, judge, pin'
      })
    })

    test('is running, and still names the place, while another Child Run it waits on is not queued', () => {
      expect(
        runDisplay(
          input(run('running'), {
            waiting: waitsOn('review', 'judge'),
            queuedChildren: new Map([['child-review', [place(10)]]])
          })
        )
      ).toEqual({
        state: 'running',
        retried: false,
        summary: 'In review, judge; #10 in the queue, behind 1 Run already in progress'
      })
    })

    test('says its own next Step waits for a slot when one Child Run woke it and another still runs', () => {
      expect(
        runDisplay(input(run('running'), { waiting: [...waitsOn('judge'), { ...place(3), name: 'program' }] }))
      ).toEqual({
        state: 'running',
        retried: false,
        summary: 'In judge; #3 in the queue, behind 1 Run already in progress'
      })
    })

    test('is running, and still names the place, while its own work moves or it waits on more than a slot', () => {
      const queuedChildren = new Map([['child-review', [place(10)]]])
      const placed = expect.stringMatching(/^In .*review.*; #10 in the queue, behind 1 Run already in progress$/)

      expect(
        runDisplay(input(run('running'), { waiting: waitsOn('review'), queuedChildren, working: true }))
      ).toMatchObject({ state: 'running', summary: placed })

      expect(
        runDisplay(
          input(run('running'), { steps: [step('fix', 'running')], waiting: waitsOn('review'), queuedChildren })
        )
      ).toMatchObject({ state: 'running', summary: placed })

      expect(
        runDisplay(
          input(run('running'), {
            waiting: [
              ...waitsOn('review'),
              { kind: 'event', name: 'ci', event: 'pipeline.finished', timesOutAt: '2026-10-09T12:00:00.000Z' }
            ],
            queuedChildren
          })
        )
      ).toMatchObject({ state: 'running', summary: placed })
    })
  })

  test('a Run whose queued work no online Runner can run says so and why, ahead of its other places', () => {
    expect(
      runDisplay(
        input(run('running'), {
          claimed: true,
          waiting: [
            {
              kind: 'queue',
              name: 'review',
              workUnitId: 'review-1',
              rank: 'in_progress',
              position: 1,
              reason: 'next in line for a free Runner slot'
            },
            {
              kind: 'queue',
              name: 'deploy',
              workUnitId: 'deploy-1',
              rank: 'in_progress',
              position: 2,
              reason: 'behind 1 Run queued earlier',
              unrunnable: 'Runner "laptop" runs kitman 0.10.93, which does not run deploys'
            }
          ]
        })
      ).summary
    ).toBe('no online Runner can run it: Runner "laptop" runs kitman 0.10.93, which does not run deploys')
  })

  test('a blocked Run still says what quota it waits on', () => {
    expect(
      runDisplay(
        input(run('running'), {
          runnerOnline: false,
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
      )
    ).toMatchObject({
      state: 'blocked',
      summary: 'No eligible Runner is online; waiting on quota until 2026-11-23 12:00 UTC'
    })
  })

  test('a Run whose Step waits on quota says until when, ahead of its other places', () => {
    const place = {
      kind: 'queue',
      workUnitId: 'unit-1',
      rank: 'in_progress',
      reason: 'next in line for a free Runner slot'
    } as const

    expect(
      runDisplay(
        input(run('running'), {
          claimed: true,
          waiting: [
            { ...place, name: 'review', position: 1 },
            { ...place, name: 'implement', position: 2, quotaUntil: '2026-11-23T12:00:00.000Z' }
          ]
        })
      ).summary
    ).toBe('waiting on quota until 2026-11-23 12:00 UTC')
  })

  test('a running Run is running, in the Steps it waits on and the ones still going', () => {
    expect(
      runDisplay(
        input(run('running'), {
          steps: [step('implement', 'completed'), step('review:a', 'running'), step('review:b', 'waiting')],
          waiting: [{ kind: 'step', name: 'review:b', stepAttemptId: 'review:b-1' }]
        })
      )
    ).toEqual({ state: 'running', retried: false, summary: 'In review:b, review:a' })
  })

  test('a blocked Run waiting on a clock is running, not blocked', () => {
    expect(
      runDisplay(
        input(run('blocked'), { waiting: [{ kind: 'clock', name: 'cool-down', firesAt: '2026-10-09T12:00:00.000Z' }] })
      )
    ).toEqual({ state: 'running', retried: false, summary: 'In cool-down' })
  })

  test('a Run waiting on a forge that did not answer says for which Step and when it asks again', () => {
    const firesAt = '2026-12-24T09:16:23.000Z'

    expect(
      runDisplay(
        input(run('running'), {
          steps: [step('review', 'running')],
          waiting: [{ kind: 'clock', name: 'looked#7/pipeline/unconfirmed/2', firesAt }]
        })
      )
    ).toEqual({
      state: 'running',
      retried: false,
      summary: `The forge did not answer looked#7/pipeline, asking again at ${firesAt}; In review`
    })
  })

  test('a Run whose base branch is behind says it waits for its sync, in which Run or why it is not done', () => {
    const waiting = { kind: 'clock', name: 'kitman:target-branch/unconfirmed/2', firesAt: '2026-12-29T09:16:23.000Z' }
    const behind = { branch: 'integration/inbox', base: 'master' }

    const summary = (more: { readonly runId: string } | { readonly reason: string }) =>
      runDisplay(input(run('running'), { waiting: [{ ...waiting, kind: 'clock', behind: { ...behind, ...more } }] }))
        .summary

    expect(summary({ runId: 'run-7' })).toBe('Waiting until Kitman takes master into integration/inbox, in Run run-7')
    expect(summary({ reason: 'src/a.ts conflicts' })).toBe(
      'Waiting until Kitman takes master into integration/inbox: src/a.ts conflicts'
    )
  })

  test('a failed or expired Run is failed, with its failure summary, whether or not a Runner is online', () => {
    expect(
      runDisplay(input(run('failed', { failureSummary: 'verify:2 failed: test' }), { runnerOnline: false }))
    ).toEqual({ state: 'failed', retried: false, summary: 'verify:2 failed: test' })
    expect(runDisplay(input(run('expired', { failureSummary: 'Timed out' })))).toEqual({
      state: 'failed',
      retried: false,
      summary: 'Timed out'
    })
  })

  test('a canceled Run is stopped', () => {
    expect(runDisplay(input(run('canceled'), { steps: [step('fix', 'canceled')] }))).toEqual({
      state: 'stopped',
      retried: false
    })
  })

  test('a completed Run whose Child Run did not complete is partial, naming it', () => {
    expect(
      runDisplay(
        input(run('completed'), {
          children: [child('build:KIT-203', 'failed'), child('build:KIT-204', 'completed')]
        })
      )
    ).toEqual({ state: 'partial', retried: false, summary: 'build:KIT-203 failed' })
  })

  test('a completed Child Run that reports items left open makes its parent partial, naming them', () => {
    expect(
      runDisplay(
        input(run('completed'), {
          children: [
            { ...child('build', 'completed'), unsettled: ['Unresolved blocker at a.ts:1: OOM'] },
            { ...child('docs', 'completed'), unsettled: [] }
          ]
        })
      )
    ).toEqual({ state: 'partial', retried: false, summary: 'build: Unresolved blocker at a.ts:1: OOM' })
  })

  test('a completed Run with a caught Step failure is partial, naming the Step', () => {
    expect(runDisplay(input(run('completed'), { steps: [step('review', 'failed')] }))).toEqual({
      state: 'partial',
      retried: false,
      summary: 'review failed'
    })
  })

  test('a Step started once the Run settled, such as a late judge that failed, leaves its display alone', () => {
    const settled = run('completed', { completedAt: '2026-10-09T11:00:00.000Z' })
    const late = { ...step('judge:1', 'failed', 'failed'), startedAt: '2026-10-09T11:00:00.000Z' }
    const caught = { ...step('review', 'failed'), startedAt: '2026-10-09T10:59:59.999Z' }

    expect(runDisplay(input(settled, { steps: [late] }))).toEqual({ state: 'succeeded', retried: false })
    expect(runDisplay(input(settled, { steps: [caught, late] }))).toEqual({
      state: 'partial',
      retried: false,
      summary: 'review failed'
    })
  })

  test("a judge that failed without ever running its agent did none of the Run's work, so it leaves the display alone", () => {
    const settled = run('completed', { completedAt: '2026-10-09T11:00:00.000Z' })
    const judge = step('judge:2', 'failed')
    const unstartedJudges = ['judge:2']

    expect(runDisplay(input(settled, { steps: [step('review'), judge], unstartedJudges }))).toEqual({
      state: 'succeeded',
      retried: false
    })
    expect(runDisplay(input(settled, { steps: [step('fix', 'failed'), judge], unstartedJudges }))).toEqual({
      state: 'partial',
      retried: false,
      summary: 'fix failed'
    })
    expect(runDisplay(input(settled, { steps: [step('review'), judge] }))).toEqual({
      state: 'partial',
      retried: false,
      summary: 'judge:2 failed'
    })
  })

  test('a background Classifier Step that failed resolves to unknown and does not mark a completed Run partial', () => {
    const settled = run('completed', { completedAt: '2026-10-09T11:00:00.000Z' })
    const classifierStep = step('classify:risk:r1:0123456789abcdef', 'failed')
    const classifierSteps = ['classify:risk:r1:0123456789abcdef']

    expect(runDisplay(input(settled, { steps: [step('review'), classifierStep], classifierSteps }))).toEqual({
      state: 'succeeded',
      retried: false
    })
    expect(runDisplay(input(settled, { steps: [step('fix', 'failed'), classifierStep], classifierSteps }))).toEqual({
      state: 'partial',
      retried: false,
      summary: 'fix failed'
    })
  })

  test('a completed Run whose output reports unsettled items is partial, naming them, whatever its Loop', () => {
    expect(
      runDisplay(
        input(
          run('completed', {
            loopId: 'someone-elses-loop',
            output: { unsettled: ['f1: the relay can OOM the Runner', 'Criterion not met: x'] }
          }),
          { steps: [step('review', 'failed')] }
        )
      )
    ).toEqual({
      state: 'partial',
      retried: false,
      summary: 'f1: the relay can OOM the Runner; Criterion not met: x; review failed'
    })
  })

  test('a completed Release whose check gate failed published nothing, so it does not succeed and says why', () => {
    const reason = 'The checks fail at ea7494743, and again in a fresh checkout that did not run alone: test'

    const shown = runDisplay(
      input(run('completed', { loopId: 'release', output: { status: 'gate_failed', reason, revision: 'ea7494743' } }))
    )

    expect(shown.state).not.toBe('succeeded')
    expect(shown.summary).toContain(reason)
  })

  test.each([
    ['release', { status: 'published', tag: '1.0.0' }],
    ['release', { status: 'deployed', tag: '1.0.0' }],
    ['release-set', { status: 'released', repositories: [{ name: 'acme/web', tag: '1.0.0' }] }],
    ['build', { status: 'gate_failed', reason: 'Not a Release' }],
    ['build', { status: 'published' }]
  ])('a completed %s Run with output %j succeeds', (loopId, output) => {
    expect(runDisplay(input(run('completed', { loopId, output }))).state).toBe('succeeded')
  })

  test.each([
    [{ status: 'nothing_to_release', reason: 'Nothing merged' }, 'nothing_to_release: Nothing merged'],
    [{ status: 'not_due' }, 'not_due'],
    [{ status: 'drafted', reason: 'Stopped after notes' }, 'drafted: Stopped after notes'],
    [{ status: 'rejected', reason: 'Declined' }, 'rejected: Declined']
  ])('a completed Release with output %j published no tag and failed nothing, so it is partial', (output, summary) => {
    expect(runDisplay(input(run('completed', { loopId: 'release', output })))).toEqual({
      state: 'partial',
      retried: false,
      summary
    })
  })

  test.each([
    [{ status: 'published' }, 'published, but it published no tag'],
    [{ status: 'deployed', tag: 7 }, 'deployed, but it published no tag'],
    [{ status: 123 }, 'It published no tag'],
    [{ reason: 'Crashed' }, 'It published no tag: Crashed'],
    [undefined, 'It published no tag']
  ])('a completed Release with output %j published no tag, so it fails', (output, summary) => {
    const release = run('completed', { loopId: 'release' })

    if (output !== undefined) Object.assign(release, { output })

    expect(runDisplay(input(release))).toEqual({ state: 'failed', retried: false, summary })
  })

  test('a released Release Set none of whose repositories has a tag fails', () => {
    expect(
      runDisplay(input(run('completed', { loopId: 'release-set', output: { status: 'released', repositories: [{}] } })))
        .state
    ).toBe('failed')
  })

  test('a completed Run of another Loop that declares the release role reads as a Release', () => {
    expect(
      runDisplay(
        input(
          run('completed', { loopId: 'ship-it', role: 'release', output: { status: 'gate_failed', reason: 'test' } })
        )
      )
    ).toEqual({ state: 'failed', retried: false, summary: 'gate_failed: test' })
  })

  test('a Release with nothing to release and failed Steps lists both', () => {
    expect(
      runDisplay(
        input(run('completed', { loopId: 'release', output: { status: 'not_due' } }), {
          steps: [step('notes', 'failed')]
        })
      ).summary
    ).toBe('not_due; notes failed')
  })

  test('a completed Release Set that tagged nothing fails, with its reason', () => {
    expect(
      runDisplay(
        input(
          run('completed', {
            loopId: 'release-set',
            output: { status: 'not_drafted', reason: 'acme/web ended rejected' }
          })
        )
      )
    ).toEqual({ state: 'failed', retried: false, summary: 'not_drafted: acme/web ended rejected' })
  })

  test.each([
    ['no output', undefined],
    ['an output that is not an object', 'done'],
    ['no unsettled field', { settled: false }],
    ['an empty list', { settled: true, unsettled: [] }],
    ['a field that is not a list', { unsettled: 'none' }],
    ['a list with no strings', { unsettled: [1, null] }]
  ])('a completed Run with %s reports nothing unsettled and succeeds', (_, output) => {
    expect(runDisplay(input(run('completed', output === undefined ? {} : { output })))).toEqual({
      state: 'succeeded',
      retried: false
    })
  })

  test('a failed Run stays failed whatever its output reports', () => {
    expect(runDisplay(input(run('failed', { failureSummary: 'Timed out', output: { unsettled: ['f1'] } }))).state).toBe(
      'failed'
    )
  })

  test('a completed Run judged not aligned with nothing missing is succeeded', () => {
    expect(
      runDisplay(
        input(
          run('completed', {
            alignment: { verdict: 'not_aligned', reasons: [], intentVersion: 1, judgedAt: '2026-10-09T12:00:00.000Z' }
          })
        )
      )
    ).toEqual({ state: 'succeeded', retried: false })
  })

  test('a completed Run judged not aligned is partial only for what it is missing', () => {
    expect(
      runDisplay(
        input(
          run('completed', {
            alignment: { verdict: 'not_aligned', reasons: [], intentVersion: 1, judgedAt: '2026-10-09T12:00:00.000Z' },
            output: { unsettled: ['f1'] }
          }),
          { children: [child('docs', 'canceled')] }
        )
      )
    ).toEqual({ state: 'partial', retried: false, summary: 'f1; docs canceled' })
  })

  test('a completed Run is otherwise succeeded', () => {
    expect(
      runDisplay(
        input(
          run('completed', {
            alignment: { verdict: 'aligned', reasons: [], intentVersion: 1, judgedAt: '2026-10-09T12:00:00.000Z' }
          }),
          { children: [child('docs', 'completed')], steps: [step('implement', 'completed')] }
        )
      )
    ).toEqual({ state: 'succeeded', retried: false })
  })

  test('a Step with more than one attempt marks the Run retried, and a retry that succeeded is no caught failure', () => {
    expect(runDisplay(input(run('completed'), { steps: [step('fix', 'failed', 'completed')] }))).toEqual({
      state: 'succeeded',
      retried: true
    })
    expect(
      runDisplay(input(run('failed', { failureSummary: 'boom' }), { steps: [step('fix', 'failed', 'failed')] }))
    ).toEqual({ state: 'failed', retried: true, summary: 'boom' })
  })

  test('a Run another Run retried into its current attempt is marked retried', () => {
    expect(
      runDisplay(input(run('running', { attempt: 2, retriedBy: { runId: 'pm-1', reason: 'Retried once' } })))
    ).toEqual({ state: 'running', retried: true })
  })
})

describe('unsettledItems', () => {
  test("gives a Run's own items, then each Child Run's by name", () => {
    expect(
      unsettledItems({
        run: run('completed', { output: { unsettled: ['mine'] } }),
        children: [{ ...child('build', 'completed'), unsettled: ['theirs'] }, child('docs', 'completed')]
      })
    ).toEqual(['mine', 'build: theirs'])
  })
})

describe('listedSummary', () => {
  test('leaves a short summary as it is', () => {
    expect(listedSummary('In fix:1')).toBe('In fix:1')
  })

  test('puts a long summary on one short line', () => {
    const listed = listedSummary(`Unresolved blocker at a.ts:1:\n\n${'x'.repeat(2_000)}`)

    expect(listed).toMatch(/^Unresolved blocker at a\.ts:1: x+…$/)
    expect(listed.length).toBe(121)
  })
})
