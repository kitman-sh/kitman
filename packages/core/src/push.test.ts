import * as Schema from 'effect/Schema'
import { describe, expect, it } from 'vitest'
import {
  decisionPushMessage,
  decisionPushUrl,
  formatHeldTasks,
  PushDevice,
  PushDeviceChange,
  PushDeviceInput,
  pushEventOf
} from './push'

// RFC 8291 section 5.
const keys = {
  p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg'
}

const takes = (endpoint: string) => Schema.is(PushDeviceInput)({ endpoint, keys })

const takesKeys = (p256dh: string, auth: string) =>
  Schema.is(PushDeviceInput)({ endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh, auth } })

describe('PushDeviceInput', () => {
  it('takes the push services browsers use', () => {
    expect(takes('https://fcm.googleapis.com/fcm/send/abc:def')).toBe(true)
    expect(takes('https://updates.push.services.mozilla.com/wpush/v2/abc')).toBe(true)
    expect(takes('https://web.push.apple.com/QGx')).toBe(true)
    expect(takes('https://wns2-par02p.notify.windows.com:443/w/?token=abc')).toBe(true)
  })

  it('refuses an endpoint the worker should not post to', () => {
    const refused = [
      'http://fcm.googleapis.com/fcm/send/abc',
      'https://127.0.0.1/push',
      'https://10.0.0.5:8080/push',
      'https://[::1]/push',
      'https://localhost/push',
      'https://localhost:3000/push',
      'https://api.internal/push',
      'https://printer.local/push',
      'https://user@fcm.googleapis.com/push',
      'https://intranet/push',
      'https://0x7f.0.0.1/push',
      'https://127.1.0.1.nip.io/push',
      'https://169.254.169.254.nip.io/latest',
      'https://localtest.me/push',
      'https://fcm.googleapis.com.example.com/push',
      'https://push.apple.com.example.com/push',
      'https://fcm.googleapis.com:8443/push',
      'https://push.example.com/push'
    ]

    expect(refused.filter(takes)).toEqual([])
  })

  it('takes only keys Web Push can encrypt to', () => {
    expect(takesKeys(keys.p256dh, keys.auth)).toBe(true)
    expect(takesKeys('not-a-key', keys.auth)).toBe(false)
    expect(takesKeys(keys.p256dh, 'x')).toBe(false)
    expect(takesKeys(`A${keys.p256dh.slice(1)}`, keys.auth)).toBe(false)
  })
})

describe('pushEventOf', () => {
  it('maps a Notification to the event a device chooses', () => {
    expect(pushEventOf('question_waiting')).toBe('question_asked')
    expect(pushEventOf('review_ready')).toBe('run_done')
    expect(pushEventOf('assigned')).toBeUndefined()
  })
})

describe('decisions push toggle and message helpers', () => {
  it('accepts decisions boolean on PushDeviceInput, PushDeviceChange, and requires it on PushDevice', () => {
    expect(
      Schema.is(PushDeviceInput)({ endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys, decisions: false })
    ).toBe(true)
    expect(Schema.is(PushDeviceChange)({ decisions: false })).toBe(true)
    expect(Schema.is(PushDeviceChange)({ decisions: true })).toBe(true)
    expect(
      Schema.is(PushDevice)({
        id: 'd1',
        label: 'Chrome',
        enabled: true,
        decisions: true,
        events: ['question_asked'],
        endpointHash: 'hash',
        createdAt: '2026-12-31T12:00:00.000Z'
      })
    ).toBe(true)
    expect(
      Schema.is(PushDevice)({
        id: 'd1',
        label: 'Chrome',
        enabled: true,
        events: ['question_asked'],
        endpointHash: 'hash',
        createdAt: '2026-12-31T12:00:00.000Z'
      })
    ).toBe(false)
  })

  it('formats held Tasks count and decision push link and message', () => {
    expect(formatHeldTasks(0)).toBe('Holds 0 Tasks')
    expect(formatHeldTasks(1)).toBe('Holds 1 Task')
    expect(formatHeldTasks(3)).toBe('Holds 3 Tasks')
    expect(decisionPushUrl('q/1 2')).toBe('/inbox/q%2F1%202')
    expect(
      decisionPushMessage({
        ref: 'question',
        id: 'q-1',
        title: 'Choose deploy target',
        heldCount: 2
      })
    ).toEqual({
      title: 'Choose deploy target',
      body: 'Holds 2 Tasks',
      tag: 'decision:question:q-1',
      url: '/inbox/q-1'
    })
  })
})
