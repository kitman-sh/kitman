import type { Runner, RunnerSettings as Settings } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { nextTick } from 'vue'
import RunnerSettings from './RunnerSettings.vue'

mockNuxtImport('useSelectedWorkspaceId', () => () => ref('ws-1'))

afterEach(() => {
  vi.unstubAllGlobals()
  useNuxtApp().vueApp.runWithContext(() => useQueryClient().clear())
})

const settings: Settings = {
  ioConcurrency: 3,
  computeConcurrency: 'auto',
  priority: 'normal',
  sandbox: 'srt',
  checkSandbox: null,
  dockerImage: null,
  checkHosts: [],
  checkDockerImage: null,
  checkRegistryImage: null,
  failedWorkspaceRetentionHours: 0,
  memoryGib: 'auto',
  cpuCores: 'auto',
  previousHarnesses: [],
  environmentDiskGib: 'auto'
}

// SAFETY: a partial Runner fixture; the settings panel reads only these fields.
const runner = {
  id: 'runner-1',
  ownership: { kind: 'personal' },
  state: { kind: 'online' },
  capabilities: {},
  appliedSettings: { ...settings, ioConcurrency: 3, computeConcurrency: 1, fullAccessAllowed: false }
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

type Mounted = Awaited<ReturnType<typeof mountSettings>>['wrapper']

const save = (wrapper: Mounted) => wrapper.get('button[type="submit"]')

/** Opens the select labelled `label` from the keyboard, and finds its choices. */
const openChoices = async (wrapper: Mounted, label: string) => {
  await wrapper.get(`button[aria-label="${label}"]`).trigger('keydown', { key: 'Enter' })
  await flushPromises()
  await nextTick()

  return [...document.querySelectorAll<HTMLElement>('[role="option"]')]
}

const choice = (choices: readonly HTMLElement[], label: string) => {
  const found = choices.find(option => option.textContent?.includes(label))

  if (found === undefined) throw new Error(`No choice ${label}`)

  return found
}

describe('Runner settings form', () => {
  test('refuses a concurrency that is neither auto nor a whole number from 1 up, rather than saving another', async () => {
    const { wrapper, sent } = await mountSettings()
    const concurrency = wrapper.get<HTMLInputElement>('input[aria-label="IO concurrency"]')

    for (const typed of ['0', '1.5', '']) {
      await concurrency.setValue(typed)
      await concurrency.trigger('blur')

      expect(concurrency.element.value).toBe(typed)
      expect(wrapper.text()).toContain('Enter auto or a whole number from 1 up.')
      expect(save(wrapper).attributes('disabled')).toBeDefined()
    }

    await concurrency.setValue('40')

    expect(wrapper.text()).not.toContain('Enter auto or a whole number from 1 up.')
    expect(save(wrapper).attributes('disabled')).toBeUndefined()

    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(sent.map(body => JSON.parse(String(body)))).toEqual([{ ioConcurrency: 40 }])
  })

  test("says that the images of a pipeline check's Docker do nothing in a VM", async () => {
    const { wrapper } = await mountSettings()

    expect(wrapper.text().match(/image a pipeline check[^.]*\. Does nothing for checks in a VM\./gu)).toHaveLength(2)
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
          ioConcurrency: 3,
          computeConcurrency: 1,
          memoryGib: 8,
          environmentDiskGib: 300,
          cpuCores: 4,
          fullAccessAllowed: false,
          priority: 'normal',
          priorityNotApplied: reason
        }
      },
      background
    )

    expect(wrapper.text()).toContain(`Priority: normal now, because ${reason}.`)
  })

  test('takes a compute concurrency above the io one, and shows what auto runs', async () => {
    const { wrapper, sent } = await mountSettings()
    const compute = wrapper.get<HTMLInputElement>('input[aria-label="Compute concurrency"]')

    expect(compute.element.value).toBe('auto')
    expect(wrapper.text()).toContain('auto (1 on this machine)')

    await compute.setValue('32')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(sent.map(body => JSON.parse(String(body)))).toEqual([{ computeConcurrency: 32 }])
  })

  test('chooses a virtual machine for checks alone, sending only that', async () => {
    const { wrapper, sent } = await mountSettings()
    const choices = await openChoices(wrapper, 'Checks run in')

    expect(choices[0]?.textContent).toContain('Same as agents')

    const vm = choice(choices, 'Virtual machine')

    expect(vm.textContent).toContain('New, and off by default.')
    vm.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flushPromises()

    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(sent.map(body => JSON.parse(String(body)))).toEqual([{ checkSandbox: 'vm' }])
  })

  test('chooses a virtual machine for agents and checks', async () => {
    const { wrapper, sent } = await mountSettings()

    choice(await openChoices(wrapper, 'Sandbox'), 'Virtual machine').dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })
    )
    await flushPromises()

    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(sent.map(body => JSON.parse(String(body)))).toEqual([{ sandbox: 'vm' }])
  })

  test.each(['Sandbox', 'Checks run in'])(
    'disables a choice of %s the machine cannot run, with what is missing',
    async label => {
      const { wrapper } = await mountSettings({
        ...runner,
        capabilities: {
          ...runner.capabilities,
          sandboxUnavailable: [{ backend: 'vm', missing: ['the Runner has no Engine to start VMs with'] }]
        }
      })

      const choices = await openChoices(wrapper, label)
      const vm = choice(choices, 'Virtual machine')

      expect(vm.getAttribute('aria-disabled')).toBe('true')
      expect(vm.textContent).toContain('the Runner has no Engine to start VMs with')
      expect(choice(choices, 'Docker').getAttribute('aria-disabled')).not.toBe('true')
    }
  )

  test('shows checks as the same as agents while they have no sandbox of their own', async () => {
    const { wrapper } = await mountSettings()

    expect(wrapper.get('button[aria-label="Checks run in"]').text()).toBe('Same as agents')
  })

  test('shows where checks run now beside the choice the Runner has not applied', async () => {
    const { wrapper } = await mountSettings(runner, { ...settings, checkSandbox: 'vm' })

    expect(wrapper.get('button[aria-label="Checks run in"]').text()).toBe('Virtual machine')
    expect(wrapper.text()).toContain('Checks run in: srt now, because')
  })
})
