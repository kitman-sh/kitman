import { encodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { createOperationalCliClient } from './operational'
import { fakeFetch } from './test-support'
import { KitmanEffectClient } from '@kitman-sh/sdk/effect'

describe('operational CLI SDK adapter', () => {
  it.effect('adapts event triggers and fenced WorkUnit mutations without local transitions', () =>
    Effect.gen(function* () {
      const requests: Array<{ url: string; method: string; body?: string }> = []

      const client = new KitmanEffectClient({
        baseUrl: 'https://api.kitman.test',
        fetch: fakeFetch((url, init) => {
          requests.push({
            url,
            method: init?.method ?? 'GET',
            ...(RuntimeType.isString(init?.body) ? { body: init.body } : undefined)
          })

          return Response.json({ id: 'resource-1', status: 'queued' })
        })
      })

      const operational = createOperationalCliClient(client)

      yield* operational.trigger({ eventType: 'manual', payload: { value: 1 } }, 'trigger-1')
      yield* operational.mutateWorkUnit('unit-1', 'complete', { result: { summary: 'safe' } }, 'done-1')

      expect(requests).toEqual([
        {
          url: 'https://api.kitman.test/v1/events',
          method: 'POST',
          body: encodeJsonStringSync({ eventType: 'manual', payload: { value: 1 } })
        },
        {
          url: 'https://api.kitman.test/v1/work-units/unit-1/complete',
          method: 'POST',
          body: encodeJsonStringSync({ result: { summary: 'safe' } })
        }
      ])
    })
  )
})
