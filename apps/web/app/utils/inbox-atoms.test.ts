import { AtomRegistry } from '@effect/atom-vue'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { describe, expect, it } from '@effect/vitest'
import { changeInboxAtom, InboxChangedInPart } from './inbox-atoms'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from './kitman-atoms'

const SentSubjects = Schema.fromJsonString(Schema.Struct({ subjects: Schema.Array(Schema.Unknown) }))

const subjects = Array.from({ length: 150 }, (_, index) => ({ kind: 'task' as const, id: `task-${index}` }))

const inbox = (answer: (call: number) => Response) => {
  const sent: number[] = []

  const fetchFake = (_input: RequestInfo | URL, init?: RequestInit) => {
    sent.push(Schema.decodeUnknownSync(SentSubjects)(init?.body).subjects.length)

    return Promise.resolve(answer(sent.length))
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  return { registry, sent }
}

const counts = () => new Response(encodeJsonStringSync({ items: 0, unread: 0 }))

const unavailable = () =>
  new Response(encodeJsonStringSync({ error: { code: 'Unavailable', message: 'Try again.' } }), { status: 503 })

describe('changing Inbox items', () => {
  it.effect('sends more than the API admits at once in parts of 100', () =>
    Effect.gen(function* () {
      const { registry, sent } = inbox(counts)

      registry.set(changeInboxAtom, { workspaceId: 'ws-1', userId: 'u-1', subjects, change: { kind: 'done' } })
      yield* AtomRegistry.getResult(registry, changeInboxAtom, { suspendOnWaiting: true })

      expect(sent).toEqual([100, 50])
    })
  )

  it.effect('names the subjects it changed when a later part fails', () =>
    Effect.gen(function* () {
      const { registry, sent } = inbox(call => (call === 1 ? counts() : unavailable()))

      registry.set(changeInboxAtom, { workspaceId: 'ws-1', userId: 'u-1', subjects, change: { kind: 'done' } })
      const failure = yield* Effect.flip(AtomRegistry.getResult(registry, changeInboxAtom, { suspendOnWaiting: true }))

      expect(sent).toEqual([100, 50])
      expect(failure instanceof InboxChangedInPart ? failure.changed : failure).toEqual(subjects.slice(0, 100))
    })
  )

  it.effect('fails as the API did when the first part fails', () =>
    Effect.gen(function* () {
      const { registry, sent } = inbox(unavailable)

      registry.set(changeInboxAtom, { workspaceId: 'ws-1', userId: 'u-1', subjects, change: { kind: 'done' } })
      const failure = yield* Effect.flip(AtomRegistry.getResult(registry, changeInboxAtom, { suspendOnWaiting: true }))

      expect(sent).toEqual([100])
      expect(failure).not.toBeInstanceOf(InboxChangedInPart)
    })
  )
})
