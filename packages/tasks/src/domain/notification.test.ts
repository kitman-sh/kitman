import { describe, expect, test } from 'vitest'
import {
  inboxItems,
  mentionsIn,
  newMentions,
  notificationRecipients,
  taskSubscribers,
  UserId,
  type InboxNotification
} from './index'

const user = (id: string) => UserId.make(id)

const human = (id: string) => ({ type: 'human', id }) as const

describe('who a Notification goes to', () => {
  test('a waiting Question goes to the Delivery Owner and to the Task’s assignee when that is someone else', () => {
    expect(
      notificationRecipients({
        kind: 'question_waiting',
        deliveryOwner: user('owner'),
        assignee: user('assignee')
      })
    ).toEqual(['owner', 'assignee'])
  })

  test('a Delivery Owner who is also the assignee gets one Notification', () => {
    expect(
      notificationRecipients({ kind: 'question_waiting', deliveryOwner: user('owner'), assignee: user('owner') })
    ).toEqual(['owner'])
  })

  test('Run outcomes go to the Delivery Owner, and nobody when the Run has none', () => {
    for (const kind of [
      'run_failed',
      'review_ready',
      'no_runner',
      'run_finished',
      'drift_unresolved',
      'start_blocked'
    ] as const) {
      expect(notificationRecipients({ kind, deliveryOwner: user('owner') })).toEqual(['owner'])
      expect(notificationRecipients({ kind })).toEqual([])
    }
  })

  test('a Proposal goes to the people who may decide it', () => {
    expect(notificationRecipients({ kind: 'proposal_waiting', deciders: [user('a'), user('b'), user('a')] })).toEqual([
      'a',
      'b'
    ])
  })

  test('an assignment goes to the assignee, and a mention to each person mentioned', () => {
    expect(notificationRecipients({ kind: 'assigned', assignee: user('assignee') })).toEqual(['assignee'])
    expect(notificationRecipients({ kind: 'mentioned', mentioned: [user('a'), user('b')] })).toEqual(['a', 'b'])
  })

  test('the rating of a PM interruption goes to the person it was addressed to', () => {
    expect(notificationRecipients({ kind: 'question_rating', rater: user('lead') })).toEqual(['lead'])
  })

  test('comments, state changes, Run progress and ChangeRequest updates go to the Task’s subscribers', () => {
    const subscribers = [user('a'), user('b')]

    for (const kind of ['commented', 'state_changed', 'run_progress', 'change_request_update'] as const)
      expect(notificationRecipients({ kind, subscribers })).toEqual(['a', 'b'])
  })

  test('never tells people about their own action', () => {
    expect(
      notificationRecipients({
        kind: 'question_waiting',
        deliveryOwner: user('owner'),
        assignee: user('assignee'),
        actor: human('owner')
      })
    ).toEqual(['assignee'])
    expect(notificationRecipients({ kind: 'assigned', assignee: user('me'), actor: human('me') })).toEqual([])
    expect(
      notificationRecipients({ kind: 'commented', subscribers: [user('me'), user('you')], actor: human('me') })
    ).toEqual(['you'])
  })

  test('an agent acting is nobody to leave out', () => {
    expect(
      notificationRecipients({ kind: 'assigned', assignee: user('agent-1'), actor: { type: 'agent', id: 'agent-1' } })
    ).toEqual(['agent-1'])
  })
})

describe('a Task’s subscribers', () => {
  test('are its assignee, creator, commenters, people mentioned in it and followers, once each', () => {
    expect(
      taskSubscribers({
        assignee: user('assignee'),
        creator: user('creator'),
        commenters: [user('commenter'), user('assignee')],
        mentioned: [user('mentioned')],
        followers: [user('follower')],
        unsubscribed: []
      })
    ).toEqual(['assignee', 'creator', 'commenter', 'mentioned', 'follower'])
  })

  test('leave out anyone who unsubscribed, even the assignee', () => {
    expect(
      taskSubscribers({
        assignee: user('assignee'),
        commenters: [],
        mentioned: [],
        followers: [user('follower')],
        unsubscribed: [user('follower'), user('assignee')]
      })
    ).toEqual([])
  })
})

describe('mentions', () => {
  test('are user references in markdown', () => {
    expect(
      mentionsIn(
        'Hi [@ id="user-1" label="Ada"] and [@ label="Bo" id="user-2"], ping [@ id="user-1" label="Ada"], not [Ada](user-3)'
      )
    ).toEqual(['user-1', 'user-2'])
    expect(mentionsIn('A [link](https://example.com) and an @ada without a reference')).toEqual([])
  })

  test('notify only the people newly mentioned', () => {
    expect(
      newMentions('[@ id="user-1" label="Ada"]', '[@ id="user-1" label="Ada"] [@ id="user-2" label="Bo"]')
    ).toEqual(['user-2'])
    expect(newMentions(undefined, '[@ id="user-1" label="Ada"]')).toEqual(['user-1'])
  })
})

const at = (minute: number) => new Date(Date.UTC(2026, 9, 15, 10, minute))

const notification = (fields: Partial<InboxNotification> & Pick<InboxNotification, 'id'>): InboxNotification => ({
  kind: 'commented',
  subject: { kind: 'task', id: 'task-1' },
  createdAt: at(0),
  ...fields
})

describe('Inbox items', () => {
  const now = at(30)

  test('group a person’s Notifications by subject, newest item first, each with its unread count', () => {
    const items = inboxItems(
      [
        notification({ id: 'n1', createdAt: at(1) }),
        notification({ id: 'n2', createdAt: at(3), readAt: at(4) }),
        notification({ id: 'n3', subject: { kind: 'run', id: 'run-1' }, kind: 'run_failed', createdAt: at(2) })
      ],
      { now, filter: 'inbox' }
    )

    expect(items.map(item => [item.subject.id, item.notifications.map(entry => entry.id), item.unread])).toEqual([
      ['task-1', ['n2', 'n1'], 1],
      ['run-1', ['n3'], 1]
    ])
  })

  test('name the action an unresolved Notification still asks for', () => {
    const [item] = inboxItems(
      [
        notification({ id: 'n1', kind: 'question_waiting', subject: { kind: 'run', id: 'run-1' } }),
        notification({ id: 'n2', kind: 'run_finished', subject: { kind: 'run', id: 'run-1' }, createdAt: at(5) })
      ],
      { now, filter: 'inbox' }
    )

    expect(item?.action).toBe('answer')
  })

  test('ask to start a Run that agent pickup could not start', () => {
    const [item] = inboxItems([notification({ id: 'n1', kind: 'start_blocked' })], { now, filter: 'inbox' })

    expect(item?.action).toBe('start')
  })

  test('leave out resolved Notifications, and an item with nothing left', () => {
    expect(
      inboxItems([notification({ id: 'n1', kind: 'question_waiting', resolvedAt: at(2) })], { now, filter: 'inbox' })
    ).toEqual([])
  })

  test('a done item shows under Done until a new Notification reopens it', () => {
    const done = [notification({ id: 'n1', doneAt: at(2) })]

    expect(inboxItems(done, { now, filter: 'inbox' })).toEqual([])
    expect(inboxItems(done, { now, filter: 'done' }).map(item => item.subject.id)).toEqual(['task-1'])

    const reopened = [...done, notification({ id: 'n2', createdAt: at(3) })]

    expect(inboxItems(reopened, { now, filter: 'inbox' }).map(item => item.unread)).toEqual([2])
    expect(inboxItems(reopened, { now, filter: 'done' })).toEqual([])
  })

  test('a snoozed item hides until its time, and shows under Snoozed meanwhile', () => {
    const snoozed = [notification({ id: 'n1', snoozedUntil: at(40) })]

    expect(inboxItems(snoozed, { now, filter: 'inbox' })).toEqual([])
    expect(inboxItems(snoozed, { now, filter: 'snoozed' }).map(item => item.snoozedUntil)).toEqual([at(40)])
    expect(inboxItems(snoozed, { now: at(41), filter: 'inbox' }).map(item => item.subject.id)).toEqual(['task-1'])
  })

  test('Unread shows only items with something unread', () => {
    expect(inboxItems([notification({ id: 'n1', readAt: at(1) })], { now, filter: 'unread' })).toEqual([])
  })
})
