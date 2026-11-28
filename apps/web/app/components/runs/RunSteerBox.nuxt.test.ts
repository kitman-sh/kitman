import type { RunSteer } from '@kitman/core'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { defineComponent, h, ref } from 'vue'
import RunSteerBox from './RunSteerBox.vue'

const queued: RunSteer = {
  id: 'steer-1',
  text: 'Keep the public API unchanged',
  delivery: 'queued',
  step: 'build',
  sender: { actorType: 'human', actorId: 'user-1' },
  createdAt: '2026-11-20T12:00:00.000Z'
}

afterEach(() => vi.unstubAllGlobals())

describe('RunSteerBox', () => {
  test('sends a note with runs.steer, and shows it queued, then delivered as the Run is read again', async () => {
    const posted: unknown[] = []

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      posted.push({
        url: input instanceof Request ? input.url : input.toString(),
        body: await new Response(init?.body).json()
      })

      return Response.json({ steer: queued, target: 'session' })
    })

    const steers = ref<readonly RunSteer[]>([])

    const wrapper = await mountSuspended(
      defineComponent(() => () => h(RunSteerBox, { runId: 'run-1', stepName: 'build', steers: steers.value }))
    )

    await wrapper.get('textarea').setValue('Keep the public API unchanged')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(posted).toEqual([
      {
        url: expect.stringMatching(/\/v1\/runs\/run-1\/steer$/),
        body: { text: 'Keep the public API unchanged', idempotencyKey: expect.any(String) }
      }
    ])
    expect(wrapper.get('[role="status"]').text()).toContain('Queued for the live agent in build.')

    steers.value = [{ ...queued, delivery: 'delivered' }]
    await flushPromises()

    expect(wrapper.get('[role="status"]').text()).toContain('Delivered to the agent in build.')

    steers.value = [{ ...queued, delivery: 'failed' }]
    await flushPromises()

    expect(wrapper.get('[role="status"]').text()).toContain('Failed: the agent in build did not get the note.')
  })

  test('says the note failed when Kitman refuses it', async () => {
    vi.stubGlobal('fetch', async () =>
      Response.json(
        { code: 'run_not_running', message: 'Run run-1 is canceled; only a running Run can be steered' },
        { status: 409 }
      )
    )

    const wrapper = await mountSuspended(RunSteerBox, { props: { runId: 'run-1' } })

    await wrapper.get('textarea').setValue('Hurry up')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(wrapper.get('[role="alert"]').text()).toContain('failed')
  })
})
