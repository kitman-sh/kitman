import { describe, expect, it } from 'bun:test'
import {
  type ApproveChangeRequestRequest,
  type ApproveChangeRequestResult,
  type CommentRequest,
  defineLoop,
  StepFailed,
  testLoop,
  type WriteBackRequest
} from '@kitman-sh/sdk/loop'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import * as kit from '../kitman.config'
import { done } from './errand'
import { Opened, opened } from './opened'
import { rallied } from './rallied'
import { surveyed, tidied } from './tidy'

type Payload = Parameters<typeof opened>[0]

const opening = (payload: Partial<Payload>) =>
  defineLoop({
    id: 'opening',
    title: 'Opening',
    input: Schema.Struct({}),
    output: Opened,
    agents: {},
    checkout: 'write',
    capabilities: ['change_request', 'write_back', 'post_comment', 'approve_change_request'],
    run: () => opened({ title: 'Cache sessions', body: 'Keyed by locale.', ...payload })
  })

const ours = { id: 'cr-1', number: '7', url: 'https://code.example/acme/app/pull/7' }

const theirs = { changeRequestId: 'cr-9', number: '9', url: 'https://code.example/acme/app/pull/9' }

const settled = {
  head: 'r1',
  summary: 'Review round 1 passed with nothing blocking.',
  review: 'rallied/reviewed/review'
}

const openOn = (
  payload: Partial<Payload>,
  approve: Effect.Effect<typeof ApproveChangeRequestResult.Type, StepFailed> = Effect.succeed({
    approved: true,
    reviewId: 'review-1'
  })
) => {
  const created: { readonly title: string; readonly body: string }[] = []
  const written: (typeof WriteBackRequest.Type)[] = []
  const comments: (typeof CommentRequest.Type)[] = []
  const approvals: (typeof ApproveChangeRequestRequest.Type)[] = []

  return Effect.runPromise(
    testLoop(opening(payload), {
      input: {},
      activities: {
        changeRequest: { run: request => Effect.sync(() => void created.push(request)).pipe(Effect.as(ours)) },
        writeBack: { run: request => Effect.sync(() => void written.push(request)) },
        comment: { run: request => Effect.sync(() => void comments.push(request)) },
        mergeChangeRequest: {
          approve: request => Effect.sync(() => void approvals.push(request)).pipe(Effect.andThen(approve))
        }
      }
    })
  ).then(run => ({
    ended: Exit.isSuccess(run.result) ? run.result.value : Cause.squash(run.result.cause),
    created,
    written,
    comments,
    approvals
  }))
}

describe('opened', () => {
  it("opens the Run's ChangeRequest and writes change_request_opened back, approving nothing it was not told is settled", async () => {
    const { ended, created, written, comments, approvals } = await openOn({})

    expect(ended).toEqual(new Opened({ changeRequest: ours }))
    expect(created).toEqual([{ title: 'Cache sessions', body: 'Keyed by locale.' }])
    expect(written).toEqual([{ milestone: 'change_request_opened', changeRequestUrl: ours.url }])
    expect(comments).toEqual([])
    expect(approvals).toEqual([])
  })

  it('opens without write_back when it is told to write nothing back', async () => {
    const { ended, created, written } = await openOn({ writeBack: false })

    expect(ended).toEqual(new Opened({ changeRequest: ours }))
    expect(created).toHaveLength(1)
    expect(written).toEqual([])
  })

  it('reports on the ChangeRequest a Run continues, and writes nothing back', async () => {
    const { ended, created, written, comments } = await openOn({ continues: theirs, report: 'kitman-opening' })

    expect(ended).toEqual(new Opened({ changeRequest: { id: 'cr-9', number: '9', url: theirs.url } }))
    expect(comments).toEqual([{ changeRequestId: 'cr-9', body: 'Keyed by locale.', summary: 'kitman-opening' }])
    expect(created).toEqual([])
    expect(written).toEqual([])
  })

  it.each([
    { on: 'a new ChangeRequest', payload: {}, changeRequestId: 'cr-1' },
    { on: 'a continued ChangeRequest', payload: { continues: theirs }, changeRequestId: 'cr-9' }
  ])('approves the head of $on when told nothing is unsettled', async ({ payload, changeRequestId }) => {
    const { ended, approvals } = await openOn({ ...payload, settled })

    expect(ended).toMatchObject({ approval: { approved: true, reviewId: 'review-1' } })
    expect(approvals).toMatchObject([
      { changeRequestId, head: 'r1', summary: settled.summary, review: expect.stringContaining(settled.review) }
    ])
  })

  it.each([
    { how: 'refuses', approve: Effect.succeed({ approved: false as const, reason: 'this Run pushed to the branch' }) },
    {
      how: 'fails',
      approve: Effect.fail(new StepFailed({ step: 'opened/approve', reason: 'this Run pushed to the branch' }))
    }
  ])('gives the reason when the approval $how, with the ChangeRequest open', async ({ approve }) => {
    const { ended, written } = await openOn({ settled }, approve)

    expect(ended).toEqual(
      new Opened({ changeRequest: ours, approval: { approved: false, reason: 'this Run pushed to the branch' } })
    )
    expect(written).toHaveLength(1)
  })
})

describe('the Kit', () => {
  it('exports the Steps it defines, beside its Loops', () => {
    expect(kit.steps).toMatchObject({ done, opened, rallied, surveyed, tidied })
    expect(kit.done).toBe(done)
    expect(kit.surveyed).toBe(surveyed)
    expect(kit.tidied).toBe(tidied)
    expect(kit.opened).toBe(opened)
    expect(kit.rallied).toBe(rallied)
  })
})
