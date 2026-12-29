import { testLoop, type VerifyResult } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { describe, expect, it } from 'bun:test'
import backport from './backport'

const input = { mergedChangeRequestId: 'cr-123', branch: 'release/1.x' }

const original = {
  id: 'cr-123',
  reference: '!123',
  url: 'https://forge.test/mr/123',
  title: 'Fix the cache key',
  mergeRevision: 'a'.repeat(40),
  status: 'merged' as const,
  targetBranch: 'main',
  tasks: [{ id: 'task-1', key: 'KIT-1', title: 'Cache key' }],
  releases: [],
  later: []
}

const passing: VerifyResult = {
  revision: 'r1',
  tree: 't1',
  passed: true,
  checks: [
    { name: 'test', command: 'bun test', status: 'passed', preExisting: false, durationMs: 900, evidenceId: 'e1' }
  ]
}

const landed = { status: 'merged' as const, reason: 'Merged at m1', fixRounds: 0, replies: 0 }

const host = (read: { readonly status?: 'open' | 'merged'; readonly reverted?: { readonly at: string } } = {}) => {
  const opened: { readonly title: string; readonly body: string }[] = []

  return {
    opened,
    activities: {
      changeRequestRead: { merged: () => Effect.succeed({ ...original, ...read }) },
      changeRequest: {
        run: (request: (typeof opened)[number]) =>
          Effect.sync(() => void opened.push(request)).pipe(
            Effect.as({ id: 'cr-200', number: '200', url: 'https://forge.test/mr/200' })
          )
      }
    }
  }
}

const output = <A>(result: Exit.Exit<A, unknown>) => {
  if (!Exit.isSuccess(result)) throw new Error(`Backport failed: ${String(result.cause)}`)

  return result.value
}

const notPublished = { code: 'loop_not_published', reason: 'Loop "conductor" is not published' }

const leftOpen = [expect.stringContaining('is open for a person to merge')]

describe('backport', () => {
  it('applies the change with no agent of its own, verifies, opens a ChangeRequest naming the original, and Conductor lands it', async () => {
    const { opened, activities } = host()

    const run = await Effect.runPromise(
      testLoop(backport, {
        input,
        outputs: { apply: { status: 'applied', revision: 'b'.repeat(40), settled: [] } },
        verifications: { verify: passing },
        children: { conductor: landed },
        activities
      })
    )

    expect(output(run.result)).toEqual({
      status: 'opened',
      reason:
        'https://forge.test/mr/200 backports https://forge.test/mr/123 to release/1.x; Conductor ended merged: Merged at m1',
      original: { reference: '!123', url: 'https://forge.test/mr/123', title: 'Fix the cache key' },
      changeRequest: { id: 'cr-200', number: '200', url: 'https://forge.test/mr/200' },
      landed
    })
    expect(run.steps.map(step => step.name)).toContain('verify')
    // The applyChange Step is the only agent Step, and its Runner starts no agent for a clean apply.
    expect(run.agentLaunches.map(launch => [launch.step, launch.applyChange])).toEqual([
      ['apply', { changeRequestId: 'cr-123' }]
    ])
    expect(opened).toEqual([
      {
        title: 'Fix the cache key (backport to release/1.x)',
        body: expect.stringContaining(
          'Backports https://forge.test/mr/123, Fix the cache key, merged into `main`, to `release/1.x`.\n\nIt applied cleanly.'
        )
      }
    ])
    expect(run.childLaunches).toEqual([
      {
        step: 'conductor',
        loop: 'conductor',
        input: { changeRequestId: 'cr-200', branch: 'release/1.x', offersBackports: false }
      }
    ])
  })

  it('says which files an agent settled, and hands Conductor the merge choice it was given', async () => {
    const { opened, activities } = host()

    const run = await Effect.runPromise(
      testLoop(backport, {
        input: { ...input, merge: true },
        outputs: { apply: { status: 'applied', revision: 'b'.repeat(40), settled: ['src/cache.ts'] } },
        verifications: { verify: passing },
        children: { conductor: landed },
        activities
      })
    )

    expect(output(run.result)).toMatchObject({ status: 'opened' })
    expect(opened[0]?.body).toContain('An agent settled its conflicts in `src/cache.ts`.')
    expect(run.childLaunches[0]?.input).toMatchObject({ merge: true })
  })

  it('ends as nothing to do when the branch already has the change', async () => {
    const { opened, activities } = host()

    const run = await Effect.runPromise(
      testLoop(backport, {
        input,
        outputs: { apply: { status: 'already' } },
        context: { continuing: undefined },
        activities
      })
    )

    expect(output(run.result)).toEqual({
      status: 'nothing_to_do',
      reason: 'release/1.x already has the change of https://forge.test/mr/123',
      original: { reference: '!123', url: 'https://forge.test/mr/123', title: 'Fix the cache key' }
    })
    expect(run.steps.map(step => step.name)).not.toContain('verify')
    expect(opened).toEqual([])
    expect(run.childLaunches).toEqual([])
  })

  it('lands the change an earlier attempt applied to the open ChangeRequest it continues', async () => {
    const { opened, activities } = host()

    const run = await Effect.runPromise(
      testLoop(backport, {
        input,
        outputs: { apply: { status: 'already' } },
        context: {
          continuing: {
            changeRequestId: 'cr-200',
            number: '200',
            url: 'https://forge.test/mr/200',
            branch: 'kitman/backport',
            targetBranch: 'release/1.x'
          }
        },
        verifications: { verify: passing },
        children: { conductor: landed },
        activities
      })
    )

    expect(output(run.result)).toMatchObject({ status: 'opened', landed })
    expect(opened[0]?.body).toContain('An earlier attempt on this branch applied it.')
    expect(run.childLaunches.map(launch => launch.loop)).toEqual(['conductor'])
  })

  it.each([
    [{ status: 'open' as const }, 'not_merged', '!123 is open, so it has no change to backport'],
    [
      { reverted: { at: '2026-11-20T10:00:00.000Z' } },
      'reverted',
      '!123 was reverted out of main at 2026-11-20T10:00:00.000Z, so it is not backported'
    ]
  ])('applies nothing of a ChangeRequest whose change does not stand (%o)', async (read, status, reason) => {
    const { opened, activities } = host(read)

    const run = await Effect.runPromise(
      testLoop(backport, {
        input,
        outputs: { apply: { status: 'applied', revision: 'b'.repeat(40), settled: [] } },
        activities
      })
    )

    expect(output(run.result)).toMatchObject({ status, reason })
    expect(run.steps.map(step => step.name)).not.toContain('apply')
    expect(opened).toEqual([])
    expect(run.childLaunches).toEqual([])
  })

  it('opens nothing when the change conflicts in files the agent could not settle', async () => {
    const { opened, activities } = host()

    const run = await Effect.runPromise(
      testLoop(backport, {
        input,
        outputs: { apply: { status: 'conflict', files: ['src/cache.ts'], reason: 'the cache moved' } },
        activities
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'conflict',
      reason: 'The change of https://forge.test/mr/123 conflicts with release/1.x in src/cache.ts: the cache moved'
    })
    expect(opened).toEqual([])
    expect(run.childLaunches).toEqual([])
  })

  it('asks what to do with its ChangeRequest while Kitman finds no Conductor, which gets the same Input again', async () => {
    const backporting = (answer: string) =>
      Effect.runPromise(
        testLoop(backport, {
          input: { ...input, hold: true },
          outputs: { apply: { status: 'applied', revision: 'b'.repeat(40), settled: [] } },
          verifications: { verify: passing },
          refusedChildren: { conductor: notPublished },
          answers: { 'relanded/unpublished': answer },
          children: { 'relanded/land': landed },
          activities: host().activities
        })
      )

    const takenOver = await backporting('Taken over')
    const again = await backporting('Try again')

    expect(output(takenOver.result)).toMatchObject({
      status: 'opened',
      changeRequest: { id: 'cr-200' },
      unsettled: leftOpen
    })
    expect(output(again.result)).toMatchObject({ status: 'opened', landed })
    expect(again.childLaunches).toEqual([
      {
        step: 'relanded/land',
        loop: 'conductor',
        input: { changeRequestId: 'cr-200', branch: 'release/1.x', offersBackports: false, hold: true }
      }
    ])
  })
})
