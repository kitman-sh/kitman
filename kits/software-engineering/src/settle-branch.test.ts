import {
  type MergeResult,
  scriptedFailure,
  StepFailed,
  testLoop,
  type TestLoopScript,
  type VerifyResult
} from '@kitman-sh/sdk/loop'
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

const context = { branch: 'kitman/settle-1' }

const conducted = (status: 'merged' | 'ready' | 'needs_you', reason: string) => ({
  status,
  reason,
  fixRounds: 0,
  replies: 0
})

const url = 'https://forge.test/mr/200'

const host = () => {
  const opened: { readonly title: string; readonly body: string }[] = []

  const merged: string[] = []

  return {
    opened,
    merged,
    activities: {
      changeRequest: {
        run: (request: (typeof opened)[number]) =>
          Effect.sync(() => void opened.push(request)).pipe(Effect.as({ id: 'cr-200', number: '200', url }))
      },
      mergeChangeRequest: {
        run: ({ changeRequestId }: { readonly changeRequestId: string }) =>
          Effect.sync(() => void merged.push(changeRequestId)).pipe(
            Effect.as({ status: 'merged' as const, revision: 'm1' })
          )
      }
    }
  }
}

describe('settle-branch', () => {
  it('has an agent settle the conflict, checks it, and merges the ChangeRequest Conductor approved unasked', async () => {
    const { opened, merged, activities } = host()

    const run = await Effect.runPromise(
      testLoop(settleBranch, {
        input,
        context,
        outputs: { sync: settled },
        verifications: { verify: passing },
        children: { 'conductor:1': conducted('ready', 'Approved at r1') },
        activities
      })
    )

    expect(run.result).toMatchObject(Exit.succeed({ status: 'landed', base: 'main-2', settledOn: 'kitman/settle-1' }))
    expect(merged).toEqual(['cr-200'])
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
          hold: true,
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
        context,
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
      testLoop(settleBranch, { input, context, outputs: { sync: { status: 'up_to_date', base: 'main-2' } } })
    )

    expect(run.result).toMatchObject(Exit.succeed({ status: 'nothing', base: 'main-2' }))
  })

  const landing = (script: {
    readonly merges: readonly Effect.Effect<MergeResult, StepFailed>[]
    readonly children?: TestLoopScript['children']
    readonly pipeline?: { readonly head: string; readonly approved?: string }
    readonly queued?: boolean
  }) => {
    const { activities } = host()
    const heads: (string | undefined)[] = []

    return Effect.runPromise(
      testLoop(settleBranch, {
        input,
        context,
        outputs: { sync: settled },
        verifications: { verify: passing },
        children: script.children ?? {
          'conductor:1': conducted('ready', 'Approved at r1'),
          'conductor:2': conducted('ready', 'Approved at r1'),
          'conductor:3': conducted('ready', 'Approved at r1')
        },
        hostSteps: { queue: { available: script.queued === true, queued: false } },
        activities: {
          ...activities,
          changeRequestRead: {
            pipeline: () =>
              Effect.succeed({
                head: 'r1',
                approved: 'r1',
                status: 'success' as const,
                source: 'forge' as const,
                jobs: [],
                ...script.pipeline
              })
          },
          mergeChangeRequest: {
            run: ({ head }: { readonly head?: string }) =>
              Effect.suspend(() => {
                heads.push(head)

                return script.merges[heads.length - 1] ?? Effect.die(new Error('Merged once more than scripted'))
              })
          }
        }
      })
    ).then(run => ({ run, heads }))
  }

  const refusedAs = (reason: 'behind' | 'conflicts' | 'not_ready') =>
    Effect.succeed({ status: 'conflict', reason } satisfies MergeResult)

  const noMergeCommits = Effect.fail(new StepFailed({ step: 'merge', reason: 'Merge commits are not allowed' }))

  const merged = Effect.succeed({ status: 'merged', revision: 'm1' } satisfies MergeResult)

  it.each([
    ['refuses merge commits', noMergeCommits],
    ['holds it back', refusedAs('not_ready')]
  ])('ends approved, naming the branch that holds the merge, when the forge %s twice at one head', async (_, merge) => {
    const { run, heads } = await landing({ merges: [merge, merge] })

    expect(heads).toEqual(['r1', 'r1'])
    expect(run.result).toMatchObject(
      Exit.succeed({
        status: 'approved',
        base: 'main-2',
        settledOn: 'kitman/settle-1',
        changeRequest: { id: 'cr-200' }
      })
    )
  })

  it.each([
    ['is behind', refusedAs('behind')],
    ['conflicts', refusedAs('conflicts')],
    ['is held back for now', refusedAs('not_ready')],
    ['moved', Effect.succeed({ status: 'moved', head: 'r2' } satisfies MergeResult)]
  ])('has Conductor bring it level and approved again, then merges it, when it %s', async (_, refused) => {
    const { run } = await landing({ merges: [refused, merged] })

    expect(run.result).toMatchObject(Exit.succeed({ status: 'landed' }))
    expect(run.childLaunches.map(({ step }) => step)).toEqual(['conductor:1', 'conductor:2'])
  })

  it('has a head pushed after the approval conducted before it merges it', async () => {
    const { run, heads } = await landing({ pipeline: { head: 'r2', approved: 'r1' }, merges: [merged] })

    expect(run.result).toMatchObject(Exit.succeed({ status: 'landed' }))
    expect(run.childLaunches).toHaveLength(2)
    expect(heads).toEqual(['r2'])
  })

  it.each([
    ['behind', refusedAs('behind'), 'approved'],
    ['moved', Effect.succeed({ status: 'moved', head: 'r2' } satisfies MergeResult), 'needs_you']
  ])('stops once it was %s each of five times', async (_, refused, status) => {
    const { run, heads } = await landing({
      children: Object.fromEntries(
        [1, 2, 3, 4, 5].map(round => [`conductor:${round}`, conducted('ready', 'Approved at r1')])
      ),
      merges: Array.from({ length: 5 }, () => refused)
    })

    expect(heads).toHaveLength(5)
    expect(run.result).toMatchObject(Exit.succeed({ status }))
  })

  it.each([
    ['merged', 'landed'],
    ['needs_you', 'needs_you']
  ] as const)('leaves a branch with a merge queue to Conductor, which ended %s', async (ended, status) => {
    const { run, heads } = await landing({
      queued: true,
      children: { 'conductor:queue': conducted(ended, 'The queue ended it') },
      merges: []
    })

    expect(run.result).toMatchObject(Exit.succeed({ status }))
    expect(run.childLaunches).toMatchObject([{ step: 'conductor:queue', input: { merge: true, unattended: true } }])
    expect(run.childLaunches[0]?.input).not.toHaveProperty('hold')
    expect(heads).toEqual([])
  })

  it.each([
    ['stopped', { children: { 'conductor:1': conducted('needs_you', 'A check fails') } }, 'A check fails'],
    ['failed', { children: { 'conductor:1': scriptedFailure('its Runner was lost') } }, 'its Runner was lost'],
    [
      'could not start',
      {
        refusedChildren: { 'conductor:1': { code: 'loop_not_published', reason: 'Loop "conductor" is not published' } }
      },
      'is not published'
    ]
  ] as const)('needs a person, naming the ChangeRequest, when Conductor %s', async (_, script, why) => {
    const run = await Effect.runPromise(
      testLoop(settleBranch, {
        input,
        context,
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
