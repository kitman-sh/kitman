import { testLoop, type VerifyResult } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { describe, expect, it } from 'bun:test'
import settleBranch from './settle-branch'

const input = { branch: 'integration/inbox', base: 'main', repoBindingId: 'repo-1' }

const passing: VerifyResult = {
  revision: 'r1',
  tree: 't1',
  passed: true,
  checks: [
    { name: 'test', command: 'bun test', status: 'passed', preExisting: false, durationMs: 900, evidenceId: 'e1' }
  ]
}

const settled = { status: 'merged' as const, settled: ['src/a.ts'], base: 'main-2' }

const conducted = (status: 'merged' | 'needs_you', reason: string) => ({ status, reason, fixRounds: 0, replies: 0 })

const url = 'https://forge.test/mr/200'

const host = () => {
  const opened: { readonly title: string; readonly body: string }[] = []

  return {
    opened,
    activities: {
      changeRequest: {
        run: (request: (typeof opened)[number]) =>
          Effect.sync(() => void opened.push(request)).pipe(Effect.as({ id: 'cr-200', number: '200', url }))
      }
    }
  }
}

describe('settle-branch', () => {
  it('has an agent settle the conflict, checks it, and lands it as a ChangeRequest Conductor merges unasked', async () => {
    const { opened, activities } = host()

    const run = await Effect.runPromise(
      testLoop(settleBranch, {
        input,
        outputs: { sync: settled },
        verifications: { verify: passing },
        children: { conductor: conducted('merged', 'Merged at m1') },
        activities
      })
    )

    expect(run.result).toMatchObject(Exit.succeed({ status: 'landed', base: 'main-2' }))
    expect(run.agentLaunches).toMatchObject([{ step: 'sync', mergeTarget: 'main', questions: 'refuse' }])
    expect(run.steps.map(step => step.name)).toContain('verify')
    expect(opened).toMatchObject([
      {
        title: 'Merge main into integration/inbox',
        body: expect.stringContaining('An agent settled its conflicts in `src/a.ts`.')
      }
    ])
    expect(run.childLaunches).toMatchObject([
      {
        loop: 'conductor',
        input: {
          changeRequestId: 'cr-200',
          branch: 'integration/inbox',
          merge: true,
          unattended: true,
          offersBackports: false,
          releaseTrigger: 'manual'
        }
      }
    ])
  })

  it('opens nothing for files the agent could not settle, and names them', async () => {
    const { opened, activities } = host()

    const run = await Effect.runPromise(
      testLoop(settleBranch, {
        input,
        outputs: { sync: { status: 'conflict', files: ['src/a.ts'], reason: 'it means two things' } },
        activities
      })
    )

    expect(run.result).toEqual(
      Exit.succeed({
        status: 'conflict',
        reason: 'main conflicts with integration/inbox in src/a.ts: it means two things',
        files: ['src/a.ts']
      })
    )
    expect(opened).toEqual([])
  })

  it('ends as nothing once the branch has it, as after a person merged it by hand', async () => {
    const run = await Effect.runPromise(
      testLoop(settleBranch, { input, outputs: { sync: { status: 'up_to_date', base: 'main-2' } } })
    )

    expect(run.result).toMatchObject(Exit.succeed({ status: 'nothing', base: 'main-2' }))
  })

  it.each([
    ['stopped', { children: { conductor: conducted('needs_you', 'A check fails') } }, 'A check fails'],
    [
      'could not start',
      { refusedChildren: { conductor: { code: 'loop_not_published', reason: 'Loop "conductor" is not published' } } },
      'is not published'
    ]
  ] as const)('needs a person, naming the ChangeRequest, when Conductor %s', async (_, script, why) => {
    const run = await Effect.runPromise(
      testLoop(settleBranch, {
        input,
        outputs: { sync: settled },
        verifications: { verify: passing },
        activities: host().activities,
        ...script
      })
    )

    expect(run.result).toMatchObject(Exit.succeed({ status: 'needs_you', reason: expect.stringContaining(why) }))
    expect(run.result).toMatchObject(Exit.succeed({ reason: expect.stringContaining(url) }))
  })
})
