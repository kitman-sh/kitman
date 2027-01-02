import * as Schema from 'effect/Schema'
import { describe, expect, test } from 'vitest'
import type { Question, Run, RunQueuePlace, RunShow } from './loop'
import { RunProjectedStatus } from './projected-status'
import { runDisplay, type RunDisplayInput } from './run-display'
import { projectRunStatus } from './run-status'

const enteredAt = '2026-10-09T10:30:00.000Z'

const uuid = '01a2a6a8-481c-7652-afc6-c51edebaf93f'

const run = (status: Run['status'], fields: Partial<Run> = {}): Run => ({
  id: 'run-1',
  workspaceId: 'workspace-1',
  loopId: 'build',
  resourceVersion: 1,
  status,
  trigger: { event: 'manual', eventId: 'event-1', occurredAt: '2026-10-09T10:00:00.000Z', metadata: {} },
  state: { stepStates: [], resultMetadata: {} },
  createdAt: '2026-10-09T10:00:00.000Z',
  updatedAt: '2026-10-09T11:00:00.000Z',
  ...fields
})

const step = (name: string, ...statuses: RunShow['steps'][number]['status'][]): RunShow['steps'][number] => ({
  name,
  status: statuses.at(-1) ?? 'completed',
  startedAt: '2026-10-09T10:00:00.000Z',
  attempts: statuses.map((status, index) => ({ id: `${name}-${index + 1}`, attempt: index + 1, status }))
})

const question = (prompt: string): Question => ({
  id: 'question-1',
  workspaceId: 'workspace-1',
  runId: 'run-1',
  stepKey: 'ask/standing/unsettled',
  waitId: 'wait-1',
  prompt,
  acceptsDrafts: false,
  askerWriting: false,
  responderPolicy: { eligibleMemberIds: ['user-1'], allowWorkspaceAdmins: true },
  status: 'open',
  createdAt: enteredAt,
  updatedAt: enteredAt
})

const place = (position: number, fields: Partial<RunQueuePlace> = {}): RunQueuePlace => ({
  kind: 'queue',
  name: 'program',
  workUnitId: 'unit-1',
  rank: 'new',
  position,
  reason: 'behind Runs queued earlier',
  ...fields
})

const ahead = (title: string, runs: number) => ({ loop: { id: title.toLowerCase(), title }, runs })

const projected = (shown: Run, fields: Partial<RunDisplayInput> & { readonly resumable?: boolean } = {}) => {
  const input = {
    run: shown,
    steps: [],
    questions: [],
    children: [],
    waiting: [],
    claimed: true,
    runnerOnline: true,
    failedChecks: [],
    resumable: true,
    ...fields
  }

  const status = projectRunStatus(input, runDisplay(input), enteredAt)

  expect(Schema.is(RunProjectedStatus)(status)).toBe(true)

  return status
}

const queued = (...places: RunQueuePlace[]) => projected(run('running'), { claimed: false, waiting: places })

describe('projectRunStatus', () => {
  test('a queued Run names its place and what is ahead', () => {
    expect(queued(place(3, { ahead: [ahead('Build', 2)] }))).toEqual({
      entity: 'run',
      kind: 'queued',
      role: 'stopped',
      word: 'Queued',
      reason: '3rd, behind 2 Builds',
      since: enteredAt,
      facts: { retries: 0, queuePlace: 3, ahead: [ahead('Build', 2)] }
    })
  })

  test.each([
    [1, [], '1st in line'],
    [2, [ahead('Build', 1)], '2nd, behind 1 Build'],
    [4, [ahead('Build', 2), ahead('Review', 1)], '4th, behind 2 Builds and 1 Review'],
    [3, [ahead('Tidy', 2)], '3rd, behind 2 Tidies'],
    [3, [ahead('Fix CI', 2)], '3rd, behind 2 Fix CI Runs'],
    [2, [ahead('Fix CI', 1)], '2nd, behind 1 Fix CI Run'],
    [5, [ahead('Build', 2), ahead('Review', 1), ahead('Plan', 1)], '5th, behind 4 Runs'],
    [11, undefined, '11th, behind 10 Runs'],
    [22, undefined, '22nd, behind 21 Runs'],
    [113, undefined, '113th, behind 112 Runs']
  ] as const)('place %i reads as a person says it', (position, runsAhead, reason) => {
    const status = queued(place(position, runsAhead === undefined ? {} : { ahead: runsAhead }))

    expect(status.reason).toBe(reason)
    expect(status.facts.queuePlace).toBe(position)
  })

  test.each([
    [{ unrunnable: 'Runner "a" has no docker sandbox' }, 'No online Runner can run it'],
    [{ quotaUntil: enteredAt }, 'Waiting for model quota to reset'],
    [{ updating: 'Runner "a" is draining' }, 'Waiting for a Runner to update'],
    [{ diskLow: 'Runner "a" paused claiming' }, 'Waiting for disk space on a Runner'],
    [{ hostPressure: 'Runner "a" is online but holds back checks (9% RAM free)' }, 'Waiting for a busy Runner']
  ])('what holds it whatever its place comes before the place, without raw readings', (held, reason) => {
    const status = queued(place(2, held))

    expect(status.reason).toBe(reason)
    expect(status.facts.queuePlace).toBe(2)
  })

  test.each([
    [1, [], '1st in line among the Runs you can see'],
    [2, [ahead('Build', 1)], '2nd, behind 1 Build among the Runs you can see']
  ] as const)('place %i says so when a Runner may first claim work the reader cannot see', (position, runs, reason) => {
    const status = queued(place(position, { ahead: runs, unseenWork: true }))

    expect(status).toMatchObject({ reason, facts: { queuePlace: position, unseenWork: true } })
  })

  test('a Run that waits for its turn on a resource says so without naming the resource', () => {
    expect(
      projected(run('pending'), { waiting: [{ kind: 'claim', name: 'merge', resource: 'merge:repo-1:main' }] }).reason
    ).toBe('Waiting for its turn')
  })

  test('a Run held up by a queued Child Run has that place', () => {
    const status = projected(run('running'), {
      waiting: [{ kind: 'child', name: 'review', runId: 'child-1' }],
      queuedChildren: new Map([['child-1', [place(2, { ahead: [ahead('Build', 1)] })]]])
    })

    expect(status).toMatchObject({ kind: 'queued', reason: '2nd, behind 1 Build' })
  })

  test('a running Run has no queue position, in its reason or its facts', () => {
    const status = projected(run('running'), {
      steps: [step('implement', 'running')],
      waiting: [place(9, { ahead: [ahead('Build', 8)] })]
    })

    expect(status).toEqual({
      entity: 'run',
      kind: 'running',
      role: 'live',
      word: 'Running',
      since: enteredAt,
      facts: { retries: 0 }
    })
  })

  test('a succeeded Run with a retried Step stays succeeded, with one retry', () => {
    expect(projected(run('completed'), { steps: [step('implement', 'failed', 'completed')] })).toEqual({
      entity: 'run',
      kind: 'succeeded',
      role: 'success',
      word: 'Succeeded',
      reason: '1 retry',
      since: enteredAt,
      facts: { retries: 1 }
    })
  })

  test('counts every attempt after a Step’s first', () => {
    const steps = [step('implement', 'failed', 'failed', 'completed'), step('review', 'failed', 'completed')]

    expect(projected(run('completed'), { steps })).toMatchObject({ reason: '3 retries', facts: { retries: 3 } })
  })

  test('a Run another Run retried counts that retry once, though its Steps ran again', () => {
    const retried = run('completed', { attempt: 2, retriedBy: { runId: 'pm', reason: 'It can go on' } })

    expect(projected(retried).facts.retries).toBe(1)
    expect(projected(retried, { steps: [step('implement', 'failed', 'completed')] }).facts.retries).toBe(1)
  })

  test('a succeeded Run nothing was retried in gives no reason', () => {
    expect(projected(run('completed'), { steps: [step('implement', 'completed')] }).reason).toBeUndefined()
  })

  test('a partial Run counts what is missing', () => {
    const status = projected(run('completed', { output: { unsettled: ['The page still blocks'] } }), {
      failedChecks: ['verified/verify']
    })

    expect(status).toMatchObject({
      kind: 'partial',
      word: 'Partial',
      reason: '2 parts missing',
      facts: { missing: 2 }
    })
    expect(status.action).toBeUndefined()
  })

  test('a Release with nothing to publish says so', () => {
    const release = run('completed', { loopId: 'release', role: 'release', output: { status: 'nothing_to_release' } })

    expect(projected(release)).toMatchObject({ kind: 'partial', reason: 'It published no Release' })
  })

  test('a Run that needs you names what its Question asks, and offers answer', () => {
    expect(projected(run('running'), { questions: [question('Which scope?\n\nThe Task names two.')] })).toMatchObject({
      kind: 'needs_you',
      word: 'Needs you',
      reason: 'Which scope?',
      action: { kind: 'answer' }
    })
  })

  test.each([
    [
      `Build ${uuid} for Task ${uuid} ended failed: the check failed. It failed again. How should its work go on?`,
      'Build ended failed: the check failed. It failed again. How should its work go on?'
    ],
    ['Merged at 9f1c2d3e4b5a69788796a5b4c3d2e1f00f1e2d3c. Release it now?', 'Merged. Release it now?'],
    [
      `The ChangeRequest for KIT-12 (https://gitlab.com/acme/platform/app/-/merge_requests/1181) conflicts with kitman/${uuid}/integration. Rebuild KIT-12?`,
      'The ChangeRequest for KIT-12 conflicts with the branch. Rebuild KIT-12?'
    ],
    [`${uuid}\n\nWhich scope?`, 'Which scope?']
  ])('a Question reads without its ids, commits and URLs, on the Run and on those above it', (prompt, reason) => {
    expect(projected(run('running'), { questions: [question(prompt)] }).reason).toBe(reason)
    expect(projected(run('running'), { questionsBelow: [{ name: 'build', question: question(prompt) }] }).reason).toBe(
      reason
    )
  })

  test('a Run below which a Run asks names that Question, not the Run’s journal name', () => {
    expect(
      projected(run('running'), {
        questionsBelow: [{ name: 'build:x › review', question: question('Which limit?') }]
      })
    ).toMatchObject({ kind: 'needs_you', reason: 'Which limit?', action: { kind: 'answer' } })
  })

  test('a failed Run says why and offers retry', () => {
    expect(projected(run('failed', { failureSummary: 'The Runner stopped responding' }))).toMatchObject({
      kind: 'failed',
      reason: 'The Runner stopped responding',
      action: { kind: 'retry' }
    })
  })

  test('a failure reads without its error tag, ids and later lines', () => {
    const failureSummary = 'StepFailed: Run 01a2a6a8-481c-7652-afc6-c51edebaf93f was lost\nat worker.ts:12'

    expect(projected(run('failed', { failureSummary })).reason).toBe('Run was lost')
  })

  test.each([
    ['gate_failed: the pipeline is red', 'the pipeline is red'],
    ['The CI/CD pipeline failed', 'The CI/CD pipeline failed'],
    ['Could not push feature/x to apps/web', 'Could not push feature/x to apps/web']
  ])('says what a person can read of a failure: %s', (failureSummary, reason) => {
    expect(projected(run('failed', { failureSummary })).reason).toBe(reason)
  })

  test.each([
    'Step implemented/implement ended',
    'implemented/implement',
    'no_eligible_runner',
    'gate_failed: no_eligible_runner'
  ])('leaves out a failure only a developer can read: %s', failureSummary => {
    expect(projected(run('failed', { failureSummary })).reason).toBeUndefined()
  })

  test.each([
    ['Child Run of "review" for Step "reviewed/pin" failed: The pipeline is red', 'The pipeline is red'],
    [
      'ChildFailed: Child Run of "build" for Step "built/a" failed: Step "implemented/implement" failed: The tests are red',
      'The tests are red'
    ],
    ['Step "asked/scope" needs a decision nobody may be asked: Which scope?', 'Which scope?']
  ])('says why a nested Step failed without naming it: %s', (failureSummary, reason) => {
    expect(projected(run('failed', { failureSummary })).reason).toBe(reason)
  })

  test.each([
    ['spaces', ' '],
    ['tabs', '\t'],
    ['newlines', '\n'],
    ['opening brackets', '['],
    ['opening parentheses', '('],
    ['blank links', '[ ](https://a.b)'],
    ['bracketed links that never close', '(https://a.b, '],
    ['links in a list', 'https://a.b, '],
    ['dotted links', 'https://.'],
    ['slashes', 'a/'],
    ['codes', 'a_'],
    ['ids', `${uuid} `]
  ])('reads a long run of %s in linear time', (_name, piece) => {
    const text = `Which${piece.repeat(Math.ceil(50_000 / piece.length))} scope?`
    const startedAt = performance.now()

    projected(run('running'), { questions: [question(text)] })
    projected(run('failed', { failureSummary: text }))

    expect(performance.now() - startedAt).toBeLessThan(500)
  })

  test('offers no retry of a Run that cannot be resumed', () => {
    expect(projected(run('failed'), { resumable: false }).action).toBeUndefined()
  })

  test('a paused Run offers resume, and only while it can be', () => {
    const paused = run('running', { pausedAt: enteredAt })

    expect(projected(paused)).toMatchObject({ kind: 'paused', word: 'Paused', action: { kind: 'resume' } })
    expect(projected(paused, { resumable: false }).action).toBeUndefined()
  })

  test('a blocked Run names what blocks it', () => {
    expect(projected(run('running'), { runnerOnline: false })).toMatchObject({
      kind: 'blocked',
      word: 'Blocked',
      reason: 'No eligible Runner is online'
    })
  })

  test('a stopped Run says only that', () => {
    const status = projected(run('canceled'), { steps: [step('implemented/implement', 'canceled')] })

    expect(status).toMatchObject({ kind: 'stopped', word: 'Stopped' })
    expect(status.reason).toBeUndefined()
  })
})
