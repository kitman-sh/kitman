import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { encodeJsonStringSync } from '@kitman/core/json'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises, type VueWrapper } from '@vue/test-utils'
import { describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import KnowledgeMemory from './KnowledgeMemory.vue'

const proposed = (id: string, content: string) => ({
  id,
  workspaceId: 'ws-1',
  scopeType: 'workspace',
  scopeId: 'ws-1',
  content,
  status: 'proposed',
  confidence: 'medium',
  createdByActorType: 'human',
  createdByActorId: 'user-1',
  createdAt: '2026-11-01T12:00:00.000Z',
  updatedAt: '2026-11-01T12:00:00.000Z'
})

const semver = proposed('m-1', 'Name versions in full semver')

const memories = [semver, proposed('m-2', 'Run the focused test first')]

/** Mounts the Memory list on an API whose writes to `held` stay unanswered until `answerHeld` is called. */
const mountMemory = async (held: string, items: typeof memories = memories) => {
  const waiting: (() => void)[] = []

  const fetchFake = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init)
    const path = new URL(request.url).pathname

    if (request.method === 'GET')
      return path.endsWith('/memories')
        ? new Response(encodeJsonStringSync({ items }))
        : new Response(encodeJsonStringSync({ items: [] }))

    if (path === held) await new Promise<void>(resolve => waiting.push(resolve))

    return new Response(encodeJsonStringSync({ memory: semver }))
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  const wrapper = await mountSuspended(KnowledgeMemory, {
    props: { workspaceId: 'ws-1' },
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()

  return { wrapper, answerHeld: () => waiting.splice(0).forEach(answer => answer()) }
}

const button = (wrapper: VueWrapper, name: string) => {
  const found = wrapper
    .findAll('button')
    .find(candidate => (candidate.attributes('aria-label') ?? candidate.text()) === name)

  if (found === undefined) throw new Error(`No "${name}" button`)

  return found
}

const spins = (wrapper: VueWrapper, name: string) => button(wrapper, name).find('.animate-spin').exists()

/** The reason a disabled button gives on hover, or undefined while it can be pressed. */
const reason = (wrapper: VueWrapper, name: string) => {
  const found = button(wrapper, name)

  return found.attributes('disabled') === undefined ? undefined : found.attributes('title')
}

describe('Memory review buttons', () => {
  test('while one proposal is rejected, only its Reject spins and every other review action says why it waits', async () => {
    const { wrapper, answerHeld } = await mountMemory('/v1/memories/m-1/reject')

    for (const name of ['Accept', 'Edit', 'Reject'].map(action => `${action} Memory: Name versions in full semver`))
      expect(reason(wrapper, name)).toBeUndefined()

    await button(wrapper, 'Reject Memory: Name versions in full semver').trigger('click')
    await flushPromises()

    expect(spins(wrapper, 'Reject Memory: Name versions in full semver')).toBe(true)
    expect(spins(wrapper, 'Accept Memory: Name versions in full semver')).toBe(false)
    expect(reason(wrapper, 'Accept Memory: Name versions in full semver')).toBe('Wait for the rejection to be recorded')
    expect(reason(wrapper, 'Edit Memory: Name versions in full semver')).toBe('Wait for the rejection to be recorded')

    for (const action of ['Accept', 'Edit', 'Reject']) {
      const name = `${action} Memory: Run the focused test first`

      expect(spins(wrapper, name)).toBe(false)
      expect(reason(wrapper, name)).toBe('Wait for the other review to be recorded')
      expect(button(wrapper, name).classes()).toContain('disabled:text-dimmed')
    }

    answerHeld()
    await flushPromises()

    expect(reason(wrapper, 'Accept Memory: Run the focused test first')).toBeUndefined()
  })

  test('while one proposal is accepted, its Reject says it waits for the acceptance', async () => {
    const { wrapper, answerHeld } = await mountMemory('/v1/memories/m-1/approve')

    await button(wrapper, 'Accept Memory: Name versions in full semver').trigger('click')
    await flushPromises()

    expect(spins(wrapper, 'Accept Memory: Name versions in full semver')).toBe(true)
    expect(spins(wrapper, 'Reject Memory: Name versions in full semver')).toBe(false)
    expect(reason(wrapper, 'Reject Memory: Name versions in full semver')).toBe(
      'Wait for the acceptance to be recorded'
    )

    answerHeld()
    await flushPromises()
  })

  test('Save and accept asks for the Memory, then waits for another proposal’s review', async () => {
    const { wrapper, answerHeld } = await mountMemory('/v1/memories/m-1/reject')

    await button(wrapper, 'Edit Memory: Run the focused test first').trigger('click')

    const save = () => button(wrapper, 'Save and accept')

    expect(save().attributes('disabled')).toBeUndefined()

    await wrapper.get('textarea').setValue('  ')

    expect(save().attributes('title')).toBe('Write the memory first')

    await wrapper.get('textarea').setValue('Run the focused test before the suite')
    await button(wrapper, 'Reject Memory: Name versions in full semver').trigger('click')
    await flushPromises()

    expect(save().attributes('disabled')).toBeDefined()
    expect(save().find('.animate-spin').exists()).toBe(false)
    expect(save().attributes('title')).toBe('Wait for the other review to be recorded')

    answerHeld()
    await flushPromises()

    expect(save().attributes('disabled')).toBeUndefined()
  })
})

describe('Memory card meta', () => {
  test('names an agent author in words and keeps author, date and scope on the meta line', async () => {
    const remembered = {
      ...proposed('m-3', 'Prefer TestClock'),
      status: 'accepted',
      createdByActorType: 'agent',
      createdByActorId: '01a1d97e-e572-7544-b3cf-5fe53487c432'
    }

    const { wrapper } = await mountMemory('/none', [remembered])

    const meta = wrapper.get('.kitman-knowledge-meta')

    expect(meta.text()).toContain('Added by an agent')
    expect(meta.text()).not.toContain(remembered.createdByActorId)
    expect(meta.text()).toContain('The Workspace')
    expect(meta.find('time').exists()).toBe(true)
    expect(wrapper.find('.kitman-knowledge-row > .kitman-knowledge-when').exists()).toBe(false)
  })
})
