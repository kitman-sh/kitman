import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { encodeJsonStringSync } from '@kitman/core/json'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import Storage from './Storage.vue'

const gib = 1024 ** 3

const settings = {
  usedBytes: 6.2 * gib,
  quotaBytes: 10 * gib,
  byPurpose: { runFile: 4.4 * gib, taskAsset: 1.4 * gib, checkpoint: 0.4 * gib },
  limits: { fileBytes: 2 * gib, filesPerRun: 200 },
  runFiles: {
    topLevelRuns: { files: 120, bytes: 2.4 * gib },
    childRuns: { files: 300, bytes: 1.9 * gib },
    uploading: { files: 2, bytes: 0.1 * gib }
  },
  runFileRetentionDays: 90
}

const mountStorage = async () => {
  const saved: unknown[] = []

  const fetchFake = async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method !== 'PUT') return new Response(encodeJsonStringSync(settings))

    saved.push(await new Response(init.body).json())

    return new Response(encodeJsonStringSync({ ...settings, runFileRetentionDays: 30, willExpire: 12 }))
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  const wrapper = await mountSuspended(Storage, {
    props: { workspaceId: 'ws-1', workspaceName: 'Acme', canChange: true },
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()

  return { wrapper, saved }
}

describe('Settings › Storage', () => {
  test('gives the meter a text equivalent stating what is used and the quota', async () => {
    const { wrapper } = await mountStorage()

    expect(wrapper.get('[role="img"]').attributes('aria-label')).toBe('6.2 GiB of 10 GiB used')
  })

  test('says where the counted Run file bytes are, child Runs and unfinished uploads included', async () => {
    const { wrapper } = await mountStorage()

    expect(
      wrapper
        .get('[aria-label="Where Run files are"]')
        .findAll('li')
        .map(item => item.text())
    ).toEqual([
      '2.4 GiB in 120 files on top-level Runs',
      '1.9 GiB in 300 files on child Runs, which the Runs list leaves out',
      '102.4 MiB held for 2 uploads not finished yet'
    ])
  })

  test('saves the retention and says how many files it will expire', async () => {
    const { wrapper, saved } = await mountStorage()

    await wrapper.get('input').setValue('30')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(saved).toEqual([{ runFileRetentionDays: 30 }])
    expect(wrapper.get('[role="status"]').text()).toBe('Saved. 12 files will expire within the hour.')
  })

  test('shows a refused value’s error tied to its field, and saves nothing', async () => {
    const { wrapper, saved } = await mountStorage()
    const input = wrapper.get('input')

    await input.setValue('0')
    await wrapper.get('form').trigger('submit')

    const described = input.attributes('aria-describedby')?.split(' ') ?? []
    const error = described.map(id => wrapper.find(`[id="${id}"]`)).find(found => found.exists())

    expect(saved).toEqual([])
    expect(input.attributes('aria-invalid')).toBe('true')
    expect(error?.text()).toBe('Enter a whole number of days from 1 to 3650, or leave it empty.')
  })
})
