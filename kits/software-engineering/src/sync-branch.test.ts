import { scriptedFailure, testLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { describe, expect, it } from 'bun:test'
import syncBranch from './sync-branch'

const input = { branch: 'integration/inbox', base: 'main', lead: 'user-lead', syncsBranch: true }

const repository = {
  repoBinding: { id: 'repo-1', provider: 'github', host: 'github.com', owner: 'acme', name: 'web' },
  defaultBranch: 'main'
}

const conflicted = { status: 'unsettled' as const, files: ['src/a.ts'], reason: 'both sides changed it' }

const started = (
  script: Partial<Parameters<typeof testLoop<typeof syncBranch.input.Type, typeof syncBranch.output.Type, never>>[1]>
) => Effect.runPromise(testLoop(syncBranch, { input, context: { repository }, ...script }))

describe('sync-branch', () => {
  it('starts when Kitman says the branch is behind', () => {
    expect(syncBranch.when).toEqual([
      { event: 'branch.behind', input: { branch: 'branch', repoBindingId: 'repository' } }
    ])
  })

  it('ends a clean merge with no agent of its own, no Child Run and nobody asked', async () => {
    const run = await started({ outputs: { sync: { status: 'merged', settled: [], base: 'main-2' } } })

    expect(run.result).toEqual(
      Exit.succeed({ status: 'synced', reason: 'Merged main into integration/inbox', base: 'main-2' })
    )
    expect(run.agentLaunches).toMatchObject([{ step: 'sync', mergeTarget: 'main', leavesConflicts: true }])
    expect(run.childLaunches).toEqual([])
    expect(run.questions).toEqual([])
  })

  it('has a conflict settled in a Run of its own, asking nobody', async () => {
    const run = await started({
      outputs: { sync: conflicted },
      children: { 'settle:1': { status: 'landed', reason: 'Landed it', base: 'main-2' } }
    })

    expect(run.result).toEqual(Exit.succeed({ status: 'synced', reason: 'Landed it', base: 'main-2' }))
    expect(run.childLaunches).toMatchObject([
      {
        step: 'settle:1',
        loop: 'settle-branch',
        input: { branch: 'integration/inbox', base: 'main', repoBindingId: 'repo-1' }
      }
    ])
    expect(run.questions).toEqual([])
  })

  it('has a merge the forge refuses to have pushed landed by a Run of its own, asking nobody', async () => {
    const run = await started({
      outputs: { sync: scriptedFailure('the branch takes no pushes') },
      children: { 'settle:1': { status: 'landed', reason: 'Landed it', base: 'main-2' } }
    })

    expect(run.result).toEqual(Exit.succeed({ status: 'synced', reason: 'Landed it', base: 'main-2' }))
    expect(run.questions).toEqual([])
  })

  it.each(['landed', 'approved'] as const)(
    "merges the branch it was settled on once %s, so a forge that squashes leaves the base's commit in it too",
    async status => {
      const run = await started({
        outputs: { sync: conflicted, 'join:1': { status: 'merged', settled: [], base: 'settled-1' } },
        children: { 'settle:1': { status, reason: 'Settled it', base: 'main-2', settledOn: 'kitman/settle-1' } }
      })

      expect(run.result).toEqual(Exit.succeed({ status: 'synced', reason: 'Settled it', base: 'main-2' }))
      expect(run.agentLaunches).toMatchObject([
        { step: 'sync', mergeTarget: 'main' },
        { step: 'join:1', mergeTarget: 'kitman/settle-1', leavesConflicts: true }
      ])
      expect(run.questions).toEqual([])
    }
  )

  it('asks when neither the forge merges it nor the branch takes the push, naming both', async () => {
    const run = await started({
      outputs: { sync: conflicted, 'join:1': scriptedFailure('the branch takes no pushes') },
      children: {
        'settle:1': { status: 'approved', reason: 'the forge refused the merge', settledOn: 'kitman/settle-1' }
      },
      answers: { 'unsettled:1': 'leave_it' }
    })

    expect(run.result).toMatchObject(
      Exit.succeed({ status: 'left', reason: expect.stringMatching(/refused the merge.*takes no pushes/) })
    )
    expect(run.questions).toHaveLength(1)
  })

  it('asks the lead once it cannot be settled, and settles afresh on Try again', async () => {
    const run = await started({
      outputs: { sync: conflicted },
      children: {
        'settle:1': { status: 'conflict', reason: 'src/a.ts means two things', files: ['src/a.ts'] },
        'settle:2': { status: 'nothing', reason: 'It has everything', base: 'main-3' }
      },
      answers: { 'unsettled:1': 'try_again' }
    })

    expect(run.result).toEqual(Exit.succeed({ status: 'synced', reason: 'It has everything', base: 'main-3' }))
    expect(run.questions).toMatchObject([
      {
        step: 'unsettled:1',
        to: 'user-lead',
        humanOnly: true,
        prompt: expect.stringContaining('src/a.ts means two things'),
        decision: {
          options: [expect.objectContaining({ id: 'try_again' }), expect.objectContaining({ id: 'leave_it' })],
          unanswered: { waits: true }
        }
      }
    ])
  })

  it('leaves it to the person who says so, and reads partial', async () => {
    const run = await started({
      outputs: { sync: conflicted },
      children: { 'settle:1': { status: 'needs_you', reason: 'Its ChangeRequest did not merge' } },
      answers: { 'unsettled:1': 'leave_it' }
    })

    expect(run.result).toEqual(
      Exit.succeed({
        status: 'left',
        reason: 'Its ChangeRequest did not merge',
        unsettled: ['Its ChangeRequest did not merge']
      })
    )
  })

  it('asks the lead once when the Run that settles it fails', async () => {
    const run = await started({
      outputs: { sync: conflicted },
      children: { 'settle:1': scriptedFailure('its checks could not run') },
      answers: { 'unsettled:1': 'leave_it' }
    })

    expect(run.result).toMatchObject(
      Exit.succeed({ status: 'left', reason: expect.stringContaining('its checks could not run') })
    )
    expect(run.questions).toMatchObject([
      { step: 'unsettled:1', prompt: expect.stringContaining('its checks could not run') }
    ])
  })

  it('asks whom it acts for about an epic in no Mission, when settling it failed', async () => {
    const run = await started({
      input: { branch: 'epic/kit-1', base: 'main' },
      outputs: { sync: conflicted },
      refusedChildren: { 'settle:1': { code: 'loop_not_published', reason: 'Loop "settle-branch" is not published' } },
      answers: { 'unsettled:1:unaddressed': 'leave_it' }
    })

    expect(run.result).toMatchObject(Exit.succeed({ status: 'left' }))
    expect(run.questions).toHaveLength(1)
    expect(run.questions[0]).not.toHaveProperty('to')
  })
})
