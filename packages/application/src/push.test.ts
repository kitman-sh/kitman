import { decisionPushMessage } from '@kitman/core'
import { toDate } from '@kitman/core/time'
import { describe, expect, it } from '@effect/vitest'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import * as TestClock from 'effect/testing/TestClock'
import {
  maxPushMessageBytes,
  planPushes,
  pushGroupKey,
  pushMessageBytes,
  pushMessageOf,
  webPushSender,
  type PendingPush
} from './push'
import { generateVapidKeys } from './web-push'

const now = toDate('2026-11-07T12:00:00Z')

const pending = (notificationId: string, overrides: Partial<PendingPush> = {}): PendingPush => ({
  notificationId,
  recipientUserId: 'ada',
  kind: 'question_waiting',
  subjectKind: 'run',
  subjectId: 'run-1',
  createdAt: now,
  ...overrides
})

describe('planPushes', () => {
  it('pushes once per recipient, kind and Run', () => {
    const plan = planPushes({
      pending: [
        pending('n1'),
        pending('n2'),
        pending('n3', { recipientUserId: 'grace' }),
        pending('n4', { subjectId: 'run-2' }),
        pending('n5', { kind: 'run_failed' })
      ],
      lastSent: new Map(),
      now
    })

    expect(plan.hold).toEqual([])
    expect(plan.send.map(group => [group.recipientUserId, group.kind, group.subjectId, group.notificationIds])).toEqual(
      [
        ['ada', 'question_waiting', 'run-1', ['n1', 'n2']],
        ['grace', 'question_waiting', 'run-1', ['n3']],
        ['ada', 'question_waiting', 'run-2', ['n4']],
        ['ada', 'run_failed', 'run-1', ['n5']]
      ]
    )
  })

  it('holds a group pushed within the last minute until the minute is up', () => {
    const plan = planPushes({
      pending: [pending('n1'), pending('n2'), pending('n3', { subjectId: 'run-2' })],
      lastSent: new Map([
        [
          pushGroupKey({ recipientUserId: 'ada', kind: 'question_waiting', subjectKind: 'run', subjectId: 'run-1' }),
          toDate(now.getTime() - 20_000)
        ],
        [
          pushGroupKey({ recipientUserId: 'ada', kind: 'question_waiting', subjectKind: 'run', subjectId: 'run-2' }),
          toDate(now.getTime() - 60_000)
        ]
      ]),
      now
    })

    expect(plan.hold).toEqual([
      { group: expect.objectContaining({ notificationIds: ['n1', 'n2'] }), until: toDate(now.getTime() + 40_000) }
    ])
    expect(plan.send.map(group => group.notificationIds)).toEqual([['n3']])
  })

  it('alerts again only for a push that does not just update one sent within the minute', () => {
    const key = (subjectId: string) =>
      pushGroupKey({ recipientUserId: 'ada', kind: 'question_waiting', subjectKind: 'run', subjectId })

    const plan = planPushes({
      pending: [
        pending('held', { createdAt: toDate(now.getTime() - 50_000) }),
        pending('later', { subjectId: 'run-2', createdAt: toDate(now.getTime() - 50_000) }),
        pending('first', { subjectId: 'run-3' })
      ],
      lastSent: new Map([
        [key('run-1'), toDate(now.getTime() - 61_000)],
        [key('run-2'), toDate(now.getTime() - 20 * 60_000)]
      ]),
      now
    })

    expect(plan.send.map(group => [group.notificationIds, group.quiet])).toEqual([
      [['held'], true],
      [['later'], false],
      [['first'], false]
    ])
  })
})

describe('pushMessageOf', () => {
  const yes = { answer: 'Yes', label: 'Yes' }

  const asked = {
    kind: 'question_waiting' as const,
    subjectKind: 'run',
    subjectId: 'run-1',
    cause: 'run-1:ask/scope',
    payload: { taskKey: 'KIT-184', taskTitle: 'Push', loopTitle: 'Build', cause: 'scope' }
  }

  it('shows the Task key, the first line of the oldest open Question and its recommended answer', () => {
    expect(
      pushMessageOf({
        notifications: [asked],
        questions: [{ id: 'q1', prompt: 'Merge now?\nSECRET details below', recommended: yes }]
      })
    ).toEqual({
      title: 'KIT-184 needs your answer',
      body: 'Merge now?\nRecommended: Yes',
      tag: 'run:run-1',
      url: '/runs/run-1?question=q1',
      accept: { runId: 'run-1', questionId: 'q1', value: 'Yes' }
    })
  })

  it("shows a decision's recommended option by its label, and accepts it by its id", () => {
    expect(
      pushMessageOf({
        notifications: [asked],
        questions: [{ id: 'q1', prompt: 'Which ships?', recommended: { answer: 'new', label: 'New layout' } }]
      })
    ).toMatchObject({
      body: 'Which ships?\nRecommended: New layout',
      accept: { runId: 'run-1', questionId: 'q1', value: 'new' }
    })
  })

  it('counts several Questions, and offers no recommendation without a default', () => {
    expect(
      pushMessageOf({
        notifications: [asked, asked],
        questions: [
          { id: 'q1', prompt: 'Which branch?' },
          { id: 'q2', prompt: 'Merge?', recommended: yes }
        ]
      })
    ).toEqual({
      title: 'KIT-184 has 2 Questions for you',
      body: 'Which branch?',
      tag: 'run:run-1',
      url: '/runs/run-1?question=q1'
    })
  })

  it('leaves out Accept recommendation when the whole answer would not fit in one push', () => {
    const message = pushMessageOf({
      notifications: [asked],
      questions: [
        { id: 'q1', prompt: 'Which plan?', recommended: { answer: 'ø'.repeat(4000), label: 'ø'.repeat(4000) } }
      ]
    })

    expect(message?.accept).toBeUndefined()
    expect(message?.body).toMatch(/^Which plan\?\nRecommended: ø+…$/u)
    expect(message === undefined ? 0 : pushMessageBytes(message)).toBeLessThanOrEqual(maxPushMessageBytes)
  })

  it('pushes nothing once every Question is answered or every Notification resolved', () => {
    expect(pushMessageOf({ notifications: [asked], questions: [] })).toBeUndefined()
    expect(pushMessageOf({ notifications: [], questions: [] })).toBeUndefined()
  })

  it('links a failed Run to its page', () => {
    expect(
      pushMessageOf({
        notifications: [
          { ...asked, kind: 'run_failed', cause: 'failed:3', payload: { ...asked.payload, cause: 'failed' } }
        ],
        questions: []
      })
    ).toEqual({ title: 'Build failed', body: 'KIT-184 Push: the Run failed.', tag: 'run:run-1', url: '/runs/run-1' })
  })
})

describe('webPushSender', () => {
  const target = {
    id: 'd1',
    endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
    // RFC 8291 section 5.
    p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
    auth: 'BTBZMqHH6r4Tts7J_aSIgg'
  }

  const message = { title: 'KIT-184 needs your answer', body: 'Merge?', tag: 'run:run-1', url: '/runs/run-1' }

  const sender = (
    respond: (request: Parameters<Parameters<typeof HttpClient.make>[0]>[0]) => Effect.Effect<Response>
  ) =>
    Effect.map(generateVapidKeys, keys =>
      webPushSender(
        { keys, subject: 'mailto:ops@example.com' },
        HttpClient.make(request =>
          Effect.map(respond(request), response => HttpClientResponse.fromWeb(request, response))
        )
      )
    )

  it.effect('sends to the endpoint and removes a device its push service no longer knows', () =>
    Effect.gen(function* () {
      const posted: string[] = []

      const ok = yield* sender(request =>
        Effect.sync(() => (posted.push(request.url), new Response(null, { status: 201 })))
      )

      const gone = yield* sender(() => Effect.succeed(new Response(null, { status: 410 })))

      expect(yield* ok.send(target, message)).toBe('sent')
      expect(posted).toEqual([target.endpoint])
      expect(yield* gone.send(target, message)).toBe('gone')
    })
  )

  it.effect('removes a device whose keys cannot be encrypted to, without posting', () =>
    Effect.gen(function* () {
      let posted = 0
      const send = yield* sender(() => Effect.sync(() => (posted++, new Response(null, { status: 201 }))))

      expect(yield* send.send({ ...target, p256dh: 'p256dh' }, message)).toBe('gone')
      // 65 bytes starting 0x04, but not a point on the curve.
      expect(yield* send.send({ ...target, p256dh: `B${'A'.repeat(86)}` }, message)).toBe('gone')
      expect(yield* send.send({ ...target, auth: 'x' }, message)).toBe('gone')
      expect(posted).toBe(0)
    })
  )

  it.effect('gives up on a push service that does not answer', () =>
    Effect.gen(function* () {
      const posted = yield* Deferred.make<void>()
      const send = yield* sender(() => Effect.andThen(Deferred.succeed(posted, undefined), Effect.never))
      const fiber = yield* Effect.forkChild(send.send(target, message))

      yield* Deferred.await(posted)
      yield* TestClock.adjust('11 seconds')

      expect(yield* Fiber.join(fiber)).toBe('failed')
    })
  )
})

describe('decisionPushMessage', () => {
  it('truncates long titles and builds an /inbox/<decision> link', () => {
    const built = decisionPushMessage({
      ref: 'proposal',
      id: 'prop-1',
      title: 'A'.repeat(200),
      heldCount: 1
    })

    expect(built.title.length).toBeLessThanOrEqual(120)
    expect(built.title.endsWith('…')).toBe(true)
    expect(built.body).toBe('Holds 1 Task')
    expect(built.tag).toBe('decision:proposal:prop-1')
    expect(built.url).toBe('/inbox/prop-1')
    expect(pushMessageBytes(built)).toBeLessThanOrEqual(maxPushMessageBytes)
  })
})
