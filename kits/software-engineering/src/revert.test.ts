import { testLoop, type ChangeRequestRequest } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { describe, expect, it } from 'bun:test'
import revert, { revertTitle } from './revert'

const original = {
  id: 'cr-123',
  reference: '!123',
  title: 'KIT-7 Sign in with passkeys',
  url: 'https://forge.test/mr/123',
  mergeRevision: 'm123',
  status: 'merged',
  targetBranch: 'release/0.14',
  mergedAt: '2026-11-01T10:00:00.000Z',
  tasks: [{ id: 'task-7', key: 'KIT-7', title: 'Sign in with passkeys' }],
  releases: [
    { tag: '0.14.2-rc.1', version: '0.14.2-rc.1', prerelease: true },
    { tag: '0.14.2', version: '0.14.2', prerelease: false },
    { tag: '0.14.3', version: '0.14.3', prerelease: false }
  ],
  later: [
    {
      id: 'cr-130',
      reference: '!130',
      title: 'Remember the passkey',
      url: 'https://forge.test/mr/130',
      mergeRevision: 'm130'
    },
    { id: 'cr-131', reference: '!131', title: 'Docs', url: 'https://forge.test/mr/131', mergeRevision: 'm131' }
  ]
} as const

const merged = { status: 'merged', reason: 'Merged at m200', fixRounds: 0, replies: 0 } as const

const recorded = {
  revertedAt: '2026-11-27T12:00:00.000Z',
  revision: 'm200',
  tasks: [{ id: 'task-7', key: 'KIT-7', state: 'In Progress' }]
} as const

const opening = () => {
  const opened: (typeof ChangeRequestRequest.Type)[] = []

  return {
    opened,
    activities: {
      changeRequest: {
        run: (request: typeof ChangeRequestRequest.Type) =>
          Effect.sync(() => void opened.push(request)).pipe(
            Effect.as({ id: 'cr-200', number: '200', url: 'https://forge.test/mr/200' })
          )
      }
    }
  }
}

const output = <A>(result: Exit.Exit<A, unknown>) => {
  if (!Exit.isSuccess(result)) throw new Error(`Revert failed: ${String(result.cause)}`)

  return result.value
}

const notPublished = { code: 'loop_not_published', reason: 'Loop "conductor" is not published' }

const leftOpen = [expect.stringContaining('is open for a person to merge')]

describe('revert', () => {
  it('names the original but no Task key in its title, so its merge completes none of the Tasks it reopens', () => {
    expect(revertTitle(original)).toBe('Revert !123 Sign in with passkeys')
    expect(revertTitle({ reference: '#4', title: 'Fix ENG-12 and OPS-3 together' })).toBe('Revert #4 Fix and together')
    expect(revertTitle({ reference: '#5', title: 'kit-12 fix totals' })).toBe('Revert #5 fix totals')
    expect(revertTitle({ reference: '#6', title: 'FOO_KIT-12 and X-3 again' })).toBe('Revert #6 FOO_ and again')
    // A letter that upper-cases into a key, as the dotless ı does, leaves only the reference.
    expect(revertTitle({ reference: '#7', title: 'Fix ı-3' })).toBe('Revert #7')
  })

  it('reverts the change on its branch, lands the revert with Conductor and moves its Tasks back', async () => {
    const { opened, activities } = opening()

    const run = await Effect.runPromise(
      testLoop(revert, {
        input: { changeRequestId: 'cr-123', reason: 'It locks people out' },
        hostSteps: { original, 'record-revert': recorded },
        outputs: { revert: { status: 'applied', revision: 'r1', settled: [] } },
        children: { conductor: merged },
        activities
      })
    )

    expect(output(run.result)).toEqual({
      status: 'reverted',
      reason: 'https://forge.test/mr/200 took !123 out of release/0.14. !123 shipped in 0.14.2.',
      shippedIn: '0.14.2',
      changeRequest: { id: 'cr-200', number: '200', url: 'https://forge.test/mr/200' },
      landed: merged,
      reopened: [{ key: 'KIT-7', state: 'In Progress' }]
    })
    expect(run.agentLaunches.map(launch => [launch.step, launch.applyChange])).toEqual([
      ['revert', { changeRequestId: 'cr-123', revert: true }]
    ])
    expect(run.verifyLaunches.map(launch => [launch.step, launch.revision])).toEqual([['verify', 'r1']])
    expect(opened).toHaveLength(1)
    expect(opened[0]?.title).toBe('Revert !123 Sign in with passkeys')
    expect(opened[0]?.body).toContain(
      'Reverts !123 [KIT-7 Sign in with passkeys](https://forge.test/mr/123) on `release/0.14`.'
    )
    expect(opened[0]?.body).toContain('Why: It locks people out')
    expect(opened[0]?.body).toContain('!123 shipped in 0.14.2.')
    expect(opened[0]?.body).toContain("KIT-7 move back to their Team's first started state")
    expect(run.childLaunches).toEqual([
      { step: 'conductor', loop: 'conductor', input: { changeRequestId: 'cr-200', branch: 'release/0.14' } }
    ])
    expect(run.questions).toEqual([])
  })

  it('names the later changes that depend on it, and asks before it goes on', async () => {
    const { opened, activities } = opening()

    const run = await Effect.runPromise(
      testLoop(revert, {
        input: { changeRequestId: 'cr-123' },
        hostSteps: { original },
        outputs: {
          revert: { status: 'applied', revision: 'r1', settled: ['src/passkey.ts'] },
          'find-dependents': {
            dependents: [
              { changeRequestId: 'cr-130', files: ['src/passkey.ts'], why: 'It stores the passkey this adds.' },
              { changeRequestId: 'cr-999', files: ['src/other.ts'], why: 'Not one of the later changes.' }
            ]
          }
        },
        answers: { dependents: 'stop' },
        activities
      })
    )

    expect(output(run.result)).toEqual({
      status: 'stopped',
      reason: 'A person stopped the revert',
      shippedIn: '0.14.2',
      dependents: [{ reference: '!130', url: 'https://forge.test/mr/130', files: ['src/passkey.ts'] }]
    })
    expect(run.agentLaunches.find(launch => launch.step === 'find-dependents')?.prompt).toContain(
      "git log --format='%H %s' m123..HEAD"
    )
    expect(run.questions.map(question => question.step)).toEqual(['dependents'])
    expect(run.questions[0]?.prompt).toContain('Later changes depend on it: !130 (src/passkey.ts).')
    expect(run.questions[0]?.prompt).toContain('!123 shipped in 0.14.2.')
    expect(run.questions[0]?.decision?.unanswered).toEqual({ waits: true })
    expect(run.questions[0]?.decision?.blocks).toContainEqual({
      kind: 'table',
      columns: ['ChangeRequest', 'Files', 'URL'],
      rows: [['!130', 'src/passkey.ts', 'https://forge.test/mr/130']]
    })
    expect(opened).toEqual([])
  })

  it('opens a revert the person lets go on, saying what it settled for later changes', async () => {
    const { opened, activities } = opening()

    const run = await Effect.runPromise(
      testLoop(revert, {
        input: { changeRequestId: 'cr-123' },
        hostSteps: { original, 'record-revert': recorded },
        outputs: {
          revert: { status: 'applied', revision: 'r1', settled: ['src/passkey.ts'] },
          'find-dependents': {
            dependents: [{ changeRequestId: 'cr-130', files: ['src/passkey.ts'], why: 'It builds on it.' }]
          }
        },
        answers: { dependents: 'open_revert' },
        children: { conductor: merged },
        activities
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'reverted',
      dependents: [{ reference: '!130' }]
    })
    expect(opened[0]?.body).toContain(
      'The revert conflicted with later changes in src/passkey.ts; the agent settled them so that work stays. Later changes depend on it: !130 (src/passkey.ts).'
    )
  })

  it('ends with the files it could not settle, and asks a person', async () => {
    const { opened, activities } = opening()

    const run = await Effect.runPromise(
      testLoop(revert, {
        input: { changeRequestId: 'cr-123' },
        hostSteps: { original },
        outputs: {
          revert: { status: 'conflict', files: ['src/passkey.ts'], reason: 'both rewrote the sign-in form' },
          'find-dependents': {
            dependents: [{ changeRequestId: 'cr-130', files: ['src/passkey.ts'], why: 'It builds on it.' }]
          }
        },
        answers: { conflict: 'revert_by_hand' },
        activities
      })
    )

    expect(output(run.result)).toEqual({
      status: 'conflict',
      reason: 'Reverting !123 conflicts in src/passkey.ts: both rewrote the sign-in form',
      shippedIn: '0.14.2',
      dependents: [{ reference: '!130', url: 'https://forge.test/mr/130', files: ['src/passkey.ts'] }]
    })
    expect(run.questions.map(question => question.step)).toEqual(['conflict'])
    expect(run.questions[0]?.prompt).toContain('Later changes depend on it: !130 (src/passkey.ts).')
    expect(run.questions[0]?.decision?.unanswered).toEqual({ waits: true })
    expect(run.questions[0]?.decision?.blocks).toContainEqual({
      kind: 'table',
      columns: ['ChangeRequest', 'Files', 'URL'],
      rows: [['!130', 'src/passkey.ts', 'https://forge.test/mr/130']]
    })
    expect(run.agentLaunches.find(launch => launch.step === 'find-dependents')?.prompt).toContain(
      'Kitman put the branch back as it was.'
    )
    expect(opened).toEqual([])
    expect(run.childLaunches).toEqual([])

    const leftIn = await Effect.runPromise(
      testLoop(revert, {
        input: { changeRequestId: 'cr-123' },
        hostSteps: { original },
        outputs: {
          revert: { status: 'conflict', files: ['src/passkey.ts'], reason: 'both rewrote the sign-in form' },
          'find-dependents': {
            dependents: [{ changeRequestId: 'cr-130', files: ['src/passkey.ts'], why: 'It builds on it.' }]
          }
        },
        answers: { conflict: 'leave_in' },
        activities
      })
    )

    expect(output(leftIn.result)).toMatchObject({ status: 'conflict' })
    expect(leftIn.questions[0]?.decision?.unanswered).toEqual({ waits: true })
  })

  it('asks before it opens a revert whose checks fail', async () => {
    const { opened, activities } = opening()

    const run = await Effect.runPromise(
      testLoop(revert, {
        input: { changeRequestId: 'cr-123' },
        hostSteps: { original },
        outputs: { revert: { status: 'applied', revision: 'r1', settled: [] } },
        verifications: {
          verify: {
            revision: 'r1',
            tree: 't1',
            passed: false,
            checks: [
              {
                name: 'unit-tests',
                command: 'bun test',
                status: 'failed',
                preExisting: false,
                durationMs: 900,
                evidenceId: 'e1'
              }
            ]
          }
        },
        answers: { 'checks-failed': 'stop' },
        activities
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'stopped',
      reason: "A person stopped the revert: unit-tests fail without !123's change"
    })
    expect(run.questions[0]?.decision?.unanswered).toEqual({ waits: true })
    expect(opened).toEqual([])

    const openedAnyway = await Effect.runPromise(
      testLoop(revert, {
        input: { changeRequestId: 'cr-123' },
        hostSteps: { original, 'record-revert': recorded },
        outputs: { revert: { status: 'applied', revision: 'r1', settled: [] } },
        verifications: {
          verify: {
            revision: 'r1',
            tree: 't1',
            passed: false,
            checks: [
              {
                name: 'unit-tests',
                command: 'bun test',
                status: 'failed',
                preExisting: false,
                durationMs: 900,
                evidenceId: 'e1'
              }
            ]
          }
        },
        answers: { 'checks-failed': 'open_anyway' },
        children: { conductor: merged },
        activities
      })
    )

    expect(output(openedAnyway.result)).toMatchObject({ status: 'reverted' })
    expect(openedAnyway.questions[0]?.decision?.unanswered).toEqual({ waits: true })
  })

  it('leaves the revert open when Conductor does not land it, and moves no Task', async () => {
    const { activities } = opening()
    const waiting = { status: 'needs_you', reason: 'Nobody approved the head', fixRounds: 0, replies: 0 } as const

    const run = await Effect.runPromise(
      testLoop(revert, {
        input: { changeRequestId: 'cr-123' },
        hostSteps: { original },
        outputs: { revert: { status: 'applied', revision: 'r1', settled: [] } },
        children: { conductor: waiting },
        activities
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'opened',
      reason: 'https://forge.test/mr/200 reverts !123; Conductor ended needs_you: Nobody approved the head',
      landed: waiting
    })
    expect(run.steps.map(step => step.name)).not.toContain('record-revert')
  })

  it.each([
    [
      { ...original, reverted: { at: '2026-11-20T00:00:00.000Z' } },
      { status: 'applied', revision: 'r1', settled: [] },
      'was reverted already'
    ],
    [original, { status: 'already' }, 'does not have']
  ] as const)('takes nothing out of a branch that no longer has the change', async (read, applied, why) => {
    const run = await Effect.runPromise(
      testLoop(revert, {
        input: { changeRequestId: 'cr-123' },
        hostSteps: { original: read },
        outputs: { revert: applied },
        activities: opening().activities
      })
    )

    expect(output(run.result)).toMatchObject({ status: 'already', reason: expect.stringContaining(why) })
    expect(run.childLaunches).toEqual([])
  })

  it('reverts a change in no Release, and says so', async () => {
    const { opened, activities } = opening()

    await Effect.runPromise(
      testLoop(revert, {
        input: { changeRequestId: 'cr-123' },
        hostSteps: { original: { ...original, releases: [] }, 'record-revert': recorded },
        outputs: { revert: { status: 'applied', revision: 'r1', settled: [] } },
        children: { conductor: merged },
        activities
      })
    )

    expect(opened[0]?.body).toContain('!123 is in no Release Kitman recorded.')
  })

  it('asks what to do with its ChangeRequest while Kitman finds no Conductor', async () => {
    const reverting = (answers: Readonly<Record<string, string>>, children = {}) =>
      Effect.runPromise(
        testLoop(revert, {
          input: { changeRequestId: 'cr-123' },
          hostSteps: { original, 'record-revert': recorded },
          outputs: { revert: { status: 'applied', revision: 'r1', settled: [] } },
          refusedChildren: { conductor: notPublished },
          answers,
          children,
          activities: opening().activities
        })
      )

    const takenOver = await reverting({ 'relanded/unpublished': 'Taken over' })
    const again = await reverting({ 'relanded/unpublished': 'Try again' }, { 'relanded/land': merged })

    expect(output(takenOver.result)).toMatchObject({
      status: 'opened',
      changeRequest: { id: 'cr-200' },
      unsettled: leftOpen
    })
    expect(output(again.result)).toMatchObject({ status: 'reverted', landed: merged })
    expect(output(again.result)).not.toHaveProperty('unsettled')
  })
})
