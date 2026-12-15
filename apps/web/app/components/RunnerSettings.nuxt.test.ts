import type { Runner, RunnerSettings as Settings } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import RunnerSettings from './RunnerSettings.vue'

mockNuxtImport('useSelectedWorkspaceId', () => () => ref('ws-1'))

afterEach(() => {
  vi.unstubAllGlobals()
  useNuxtApp().vueApp.runWithContext(() => useQueryClient().clear())
})

const settings: Settings = {
  concurrency: 3,
  verificationConcurrency: 'auto',
  priority: 'normal',
  sandbox: 'srt',
  dockerImage: null,
  checkHosts: [],
  checkDockerImage: null,
  checkRegistryImage: null,
  failedWorkspaceRetentionHours: 0
}

// SAFETY: a partial Runner fixture; the settings panel reads only these fields.
const runner = {
  id: 'runner-1',
  ownership: { kind: 'personal' },
  state: { kind: 'online' },
  capabilities: { readsAutoSettings: true },
  appliedSettings: { ...settings, verificationConcurrency: 1, fullAccessAllowed: false }
} as Runner

const mountSettings = async (shown: Runner = runner, kept: Settings = settings) => {
  const sent: unknown[] = []

  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init)

    if (request.method === 'PATCH') sent.push(init?.body ?? request.body)

    return Promise.resolve(
      new Response(encodeJsonStringSync(request.method === 'PATCH' ? { ...runner, settings } : { items: [] }), {
        headers: { 'content-type': 'application/json' }
      })
    )
  })

  const wrapper = await mountSuspended(RunnerSettings, {
    props: { runner: shown, settings: kept, canManage: true, me: 'user-1' }
  })

  await flushPromises()

  return { wrapper, sent }
}

const save = (wrapper: Awaited<ReturnType<typeof mountSettings>>['wrapper']) => wrapper.get('button[type="submit"]')

describe('Runner settings form', () => {
  test('refuses a concurrency that is not a whole number from 1 up, rather than saving another', async () => {
    const { wrapper, sent } = await mountSettings()
    const concurrency = wrapper.get<HTMLInputElement>('input[aria-label="Concurrency"]')

    for (const typed of ['0', '1.5', '']) {
      await concurrency.setValue(typed)
      await concurrency.trigger('blur')

      expect(concurrency.element.value).toBe(typed)
      expect(wrapper.text()).toContain('Enter a whole number from 1 up.')
      expect(save(wrapper).attributes('disabled')).toBeDefined()
    }

    await concurrency.setValue('40')

    expect(wrapper.text()).not.toContain('Enter a whole number from 1 up.')
    expect(save(wrapper).attributes('disabled')).toBeUndefined()

    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(sent.map(body => JSON.parse(String(body)))).toEqual([{ concurrency: 40 }])
  })

  test('sets Priority to background, sending only that', async () => {
    const { wrapper, sent } = await mountSettings()

    const priority = wrapper
      .findAllComponents({ name: 'USelect' })
      .find(select => select.find('[aria-label="Priority"]').exists())

    expect(priority).toBeDefined()
    priority?.vm.$emit('update:modelValue', 'background')
    await flushPromises()

    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(sent.map(body => JSON.parse(String(body)))).toEqual([{ priority: 'background' }])
  })

  test('shows a background Priority the Runner could not apply, with the reason', async () => {
    const background: Settings = { ...settings, priority: 'background' }
    const reason = 'its machine has no systemd user manager it can reach'

    const { wrapper } = await mountSettings(
      {
        ...runner,
        appliedSettings: {
          ...settings,
          verificationConcurrency: 1,
          fullAccessAllowed: false,
          priority: 'normal',
          priorityNotApplied: reason
        }
      },
      background
    )

    expect(wrapper.text()).toContain(`Priority: normal now, because ${reason}.`)
  })

  test('gives the explicit number its own field, with its own id, and takes one above the concurrency', async () => {
    const { wrapper } = await mountSettings()

    const ids = () => wrapper.findAll('[id]').map(element => element.attributes('id'))

    expect(wrapper.find('input[aria-label="Verifications at once"]').exists()).toBe(false)

    wrapper.findComponent({ name: 'USelect' }).vm.$emit('update:modelValue', 'number')
    await flushPromises()

    const number = wrapper.get<HTMLInputElement>('input[aria-label="Verifications at once"]')

    expect(new Set(ids()).size).toBe(ids().length)
    expect(wrapper.get(`label[for="${number.attributes('id')}"]`).text()).toContain('Verifications at once')

    await number.setValue('0')

    expect(save(wrapper).attributes('disabled')).toBeDefined()

    await number.setValue('32')
    await number.trigger('blur')

    expect(number.element.value).toBe('32')
    expect(save(wrapper).attributes('disabled')).toBeUndefined()
  })
})
