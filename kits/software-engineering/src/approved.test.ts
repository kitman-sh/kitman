import { describe, expect, it } from 'bun:test'
import {
  type ApproveChangeRequestRequest,
  defineLoop,
  landed,
  type MergeResult,
  type PipelineStatus,
  StepFailed,
  testLoop
} from '@kitman-sh/sdk/loop'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import { approved } from './approved'
import review from './review'

const before = 'a'.repeat(40)

const after = 'b'.repeat(40)

const fixed = 'c'.repeat(40)

type Payload = Parameters<typeof approved>[0]

const Outcome = Schema.Struct({
  tag: Schema.String,
  head: Schema.optional(Schema.String),
  approval: Schema.optional(Schema.String),
  notRun: Schema.optional(Schema.Array(Schema.String)),
  review: Schema.optional(Schema.String),
  findings: Schema.optional(Schema.Array(Schema.String)),
  reason: Schema.optional(Schema.String)
})

/** Gets a head approved, and says how it ended. */
const approving = (payload: Omit<Payload, 'changeRequestId'>) =>
  defineLoop({
    id: 'approving',
    title: 'Approving',
    input: Schema.Struct({}),
    output: Outcome,
    agents: { implementer: 'implementer' },
    checkout: 'write',
    capabilities: ['ask', 'call', 'verify', 'approve_change_request', 'read_change_request'],
    calls: () => [review],
    run: () =>
      approved({ changeRequestId: 'cr-1', ...payload }).pipe(
        Effect.map((result): typeof Outcome.Type => ({
          tag: result._tag,
          head: result.head,
          ...(result.approval === undefined ? undefined : { approval: result.approval })
        })),
        Effect.catchTags({
          LeftToPerson: left =>
            Effect.succeed({
              tag: left._tag,
              head: left.head,
              ...(left.notRun === undefined ? undefined : { notRun: left.notRun }),
              ...(left.review === undefined ? undefined : { review: left.review })
            }),
          ChangesWanted: wanted =>
            Effect.succeed({ tag: wanted._tag, findings: wanted.findings.map(finding => finding.id) }),
          ApprovalRefused: refused => Effect.succeed({ tag: refused._tag, head: refused.head, reason: refused.reason })
        })
      )
  })

const reviewed = (blocking: boolean) => ({
  summary: blocking ? 'Fix it.' : 'No findings: nothing stands in the way of merging.',
  findings: blocking
    ? [
        {
          id: 'src/a.ts:1',
          severity: 'blocker',
          file: 'src/a.ts',
          line: 1,
          detail: 'Dropped a side',
          seats: ['code-review']
        }
      ]
    : [],
  followUps: [],
  verdicts: [],
  blocking,
  artifactId: 'findings'
})

const skippedNew = (head: string) => ({
  revision: head,
  tree: 't',
  passed: true,
  checks: [
    {
      name: 'test',
      command: 'bun run test',
      status: 'passed' as const,
      preExisting: false,
      durationMs: 1,
      evidenceId: 'e-1',
      newNotRun: ['docker.test.ts > waits']
    }
  ]
})

const approvedOn = (
  payload: Omit<Payload, 'changeRequestId'>,
  script: Omit<Parameters<typeof testLoop>[1], 'input' | 'activities'> & {
    readonly refuse?: string
    /** What the forge requires, read or not, when asked. */
    readonly forge?: { readonly forgeChecksRequired?: boolean } | 'unread'
  } = {}
) => {
  const approvals: (typeof ApproveChangeRequestRequest.Type)[] = []

  return testLoop(approving(payload), {
    ...script,
    input: {},
    activities: {
      changeRequestRead: {
        pipeline: ({ forgeChecksRequired }) =>
          script.forge === 'unread'
            ? Effect.fail(new StepFailed({ step: 'forge-checks', reason: 'The forge did not answer' }))
            : Effect.succeed({
                head: payload.head,
                status: 'success' as const,
                source: 'forge' as const,
                jobs: [],
                ...(forgeChecksRequired === true ? script.forge : undefined)
              })
      },
      mergeChangeRequest: {
        approve: request =>
          Effect.sync(() => {
            approvals.push(request)

            return script.refuse === undefined
              ? { approved: true as const, reviewId: `approval-${approvals.length}` }
              : { approved: false as const, reason: script.refuse }
          })
      }
    }
  }).pipe(Effect.map(run => ({ ...run, approvals })))
}

const outcome = <A>(exit: Exit.Exit<A, unknown>) => (Exit.isSuccess(exit) ? exit.value : Cause.squash(exit.cause))

const files = { files: ['src/a.ts'], caughtUp: after, sync: 'level/sync' }

describe('approved', () => {
  it('gives Approved at once for a head that is approved already', async () => {
    const run = await Effect.runPromise(approvedOn({ head: before, approved: before }))

    expect(outcome(run.result)).toEqual({ tag: 'Approved', head: before })
    expect(run.steps).toEqual([])
  })

  it.each([false, true])(
    'reviews only the files a catch-up left unreviewed and approves with the carried approval, asking nobody (full auto: %p)',
    async fullAuto => {
      const run = await Effect.runPromise(
        approvedOn(
          { head: after, target: 'main', unreviewed: files },
          { fullAuto, children: { 'approved/review': reviewed(false) } }
        )
      )

      expect(outcome(run.result)).toEqual({ tag: 'Approved', head: after, approval: 'approval-1' })
      expect(run.childLaunches).toEqual([
        {
          step: 'approved/review',
          loop: 'review',
          input: { base: 'origin/main', deliveredBy: 'cr-1', head: after, files: ['src/a.ts'] }
        }
      ])
      expect(run.questions).toEqual([])
      expect(run.approvals).toEqual([
        {
          changeRequestId: 'cr-1',
          head: after,
          summary: 'A review of the files merging main in changed (src/a.ts) passed with nothing blocking.',
          review: 'approved/review',
          // No Step of that name ran in this Run, so the name is read under the visit.
          carries: 'approved/level/sync'
        }
      ])
    }
  )

  it('reviews a fix made after the files were merged with the files, since the head the catch-up pushed', async () => {
    const run = await Effect.runPromise(
      approvedOn(
        { head: fixed, unreviewed: files, reviewed: after },
        { children: { 'approved/review': reviewed(false) } }
      )
    )

    expect(run.childLaunches[0]?.input).toEqual({
      base: 'origin/HEAD',
      deliveredBy: 'cr-1',
      head: fixed,
      files: ['src/a.ts'],
      since: after,
      reviewed: after
    })
  })

  it('fails with ChangesWanted and the findings when the Review blocks, and approves nothing', async () => {
    const run = await Effect.runPromise(
      approvedOn({ head: after, unreviewed: files }, { children: { 'approved/review': reviewed(true) } })
    )

    expect(outcome(run.result)).toEqual({ tag: 'ChangesWanted', findings: ['src/a.ts:1'] })
    expect(run.approvals).toEqual([])
  })

  it('fails with ApprovalRefused when Kitman refuses the approval of a passing Review', async () => {
    const run = await Effect.runPromise(
      approvedOn(
        { head: after, unreviewed: files },
        { children: { 'approved/review': reviewed(false) }, refuse: 'this Run pushed to the branch' }
      )
    )

    expect(outcome(run.result)).toEqual({
      tag: 'ApprovalRefused',
      head: after,
      reason: 'this Run pushed to the branch'
    })
  })

  it('asks whether to review a head nobody approved, then reviews what changed since the last approved head', async () => {
    const run = await Effect.runPromise(
      approvedOn(
        { head: after, approved: before, which: 'the head whose pipeline passed' },
        { answers: { 'approved/unapproved': 'review' }, children: { 'approved/review': reviewed(false) } }
      )
    )

    expect(outcome(run.result)).toEqual({ tag: 'Approved', head: after, approval: 'approval-1' })
    expect(run.questions[0]?.prompt).toBe(
      `Nobody has approved ${after}, the head whose pipeline passed. Have Kitman review it?`
    )
    expect(run.verifyLaunches.map(launch => [launch.step, launch.revision])).toEqual([['approved/verify', after]])
    expect(run.childLaunches[0]?.input).toEqual({
      base: 'origin/HEAD',
      deliveredBy: 'cr-1',
      head: after,
      approved: before
    })
    expect(run.approvals).toEqual([
      {
        changeRequestId: 'cr-1',
        head: after,
        summary: `A review of what changed between ${before}, the last approved head, and ${after} passed with nothing blocking.`,
        review: 'approved/review'
      }
    ])
  })

  it('leaves a head to a person when an affected test never ran, though the forge runs the whole suite', async () => {
    const run = await Effect.runPromise(
      approvedOn(
        { head: after, unasked: true },
        {
          forge: { forgeChecksRequired: true },
          verifications: { 'approved/verify': skippedNew(after) },
          children: { 'approved/review': reviewed(false) }
        }
      )
    )

    expect(run.verifyLaunches).toEqual([{ step: 'approved/verify', revision: after, tier: 'landing' }])
    expect(outcome(run.result)).toEqual({
      tag: 'LeftToPerson',
      head: after,
      notRun: ['test skipped 1 new test on the tree t, so verify never ran them: docker.test.ts > waits'],
      review: 'approved/review'
    })
    expect(run.approvals).toEqual([])
  })

  it('verifies every check whole when Kitman could not read what the forge requires', async () => {
    const run = await Effect.runPromise(
      approvedOn({ head: after, unasked: true }, { forge: 'unread', children: { 'approved/review': reviewed(false) } })
    )

    expect(outcome(run.result)).toMatchObject({ tag: 'Approved', head: after })
    expect(run.verifyLaunches).toEqual([{ step: 'approved/verify', revision: after }])
  })

  it('leaves the head to a person who says to wait, with no Review', async () => {
    const run = await Effect.runPromise(approvedOn({ head: after }, { answers: { 'approved/unapproved': 'wait' } }))

    expect(outcome(run.result)).toEqual({ tag: 'LeftToPerson', head: after })
    expect(run.childLaunches).toEqual([])
    expect(run.approvals).toEqual([])
  })

  it.each([
    { team: 'gated', script: { answers: { 'approved/unapproved': 'review' } } },
    { team: 'full-auto', script: { fullAuto: true } }
  ])('leaves a head whose tests verify never ran to a person in a $team Team, unapproved', async ({ script }) => {
    const run = await Effect.runPromise(
      approvedOn(
        { head: after, notRun: ['e2e: not configured'] },
        {
          ...script,
          verifications: { 'approved/verify': skippedNew(after) },
          children: { 'approved/review': reviewed(false) }
        }
      )
    )

    expect(outcome(run.result)).toMatchObject({ tag: 'LeftToPerson', head: after, review: 'approved/review' })
    expect(run.childLaunches[0]?.input).toMatchObject({ notRun: ['e2e: not configured', expect.any(String)] })
    expect(run.approvals).toEqual([])
  })
})

describe('approved, passed to landed', () => {
  const landing = defineLoop({
    id: 'landing',
    title: 'Landing',
    input: Schema.Struct({}),
    output: Schema.String,
    agents: { implementer: 'implementer' },
    checkout: 'write',
    capabilities: [
      'ask',
      'call',
      'verify',
      'approve_change_request',
      'read_change_request',
      'merge_change_request',
      'claim',
      'agent_work'
    ],
    calls: () => [review],
    run: () =>
      landed({ changeRequestId: 'cr-1', agent: 'implementer', approve: approved, target: 'main' }).pipe(
        Effect.map(merged => `${merged._tag} ${merged.head}`),
        Effect.catch(error => Effect.succeed(error._tag))
      )
  })

  const pipeline = (head: string, approvedAt: string): PipelineStatus => ({
    head,
    status: 'success',
    source: 'forge',
    jobs: [],
    approved: approvedAt
  })

  it("reviews the files the target's catch-up settled at the head it pushed, then merges that head", async () => {
    const merges: (string | undefined)[] = []
    let reads = 0

    const run = await Effect.runPromise(
      testLoop(landing, {
        input: {},
        outputs: {
          'landed/level/sync': {
            status: 'merged',
            settled: ['src/a.ts'],
            catchUp: {
              from: before,
              head: after,
              conflicted: ['src/a.ts'],
              rewritten: [],
              changed: ['src/a.ts'],
              truncated: false
            }
          }
        },
        children: { 'landed/approved#2/review': reviewed(false) },
        activities: {
          changeRequestRead: {
            pipeline: () => Effect.sync(() => (reads++ === 0 ? pipeline(before, before) : pipeline(after, before)))
          },
          mergeChangeRequest: {
            run: request =>
              Effect.sync((): MergeResult => {
                merges.push(request.head)

                return merges.length === 1
                  ? { status: 'conflict', reason: 'behind' }
                  : { status: 'merged', revision: 'm' }
              })
          }
        }
      })
    )

    expect(outcome(run.result)).toBe(`Merged ${after}`)
    expect(merges).toEqual([before, after])
    expect(run.childLaunches).toEqual([
      expect.objectContaining({
        step: 'landed/approved#2/review',
        input: expect.objectContaining({ head: after, files: ['src/a.ts'] })
      })
    ])
  })
})
