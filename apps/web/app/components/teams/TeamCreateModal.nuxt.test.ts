import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import TeamCreateModal from './TeamCreateModal.vue'

const respond = async () => Response.json({ items: [] })

const mountModal = async () => {
  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', respond))]]
  })

  await mountSuspended(TeamCreateModal, {
    props: { workspaceId: 'ws-1', open: true },
    attachTo: document.body,
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  await flushPromises()
}

const input = (name: 'team-name' | 'team-key') => {
  const found = document.querySelector<HTMLInputElement>(`input[name="${name}"]`)

  if (!found) throw new Error(`no ${name} input`)

  return found
}

/** Types as a browser would: an input never holds more than its maxlength. */
const type = async (field: HTMLInputElement, text: string) => {
  const limit = field.maxLength >= 0 ? field.maxLength : Number.POSITIVE_INFINITY

  field.value = text.slice(0, limit)
  field.dispatchEvent(new Event('input', { bubbles: true }))
  await flushPromises()
}

const keyField = () => input('team-key').closest('[data-orientation]')?.textContent ?? ''

afterEach(() => {
  document.body.innerHTML = ''
})

describe('the Key of Create Team', () => {
  test('previews the key made from the name while Key is empty, and uses it in the example', async () => {
    await mountModal()
    await type(input('team-name'), 'Mobile Apps')

    expect(input('team-key').value).toBe('')
    expect(input('team-key').placeholder).toBe('MA')
    expect(keyField()).toMatch(/\bMA-\d+/)
    expect(document.body.textContent).not.toContain('PLA-12')
  })

  test('says the server may change the generated key, since private Teams are not listed', async () => {
    await mountModal()
    await type(input('team-name'), 'Mobile Apps')

    expect(keyField()).toContain('The server may change it if the key is already used.')
  })

  test('keeps what was typed and says why it is not a key, instead of cutting it short', async () => {
    await mountModal()
    await type(input('team-name'), 'Mobile Apps')
    await type(input('team-key'), 'toolongkey!!')

    expect(input('team-key').value.toUpperCase()).toBe('TOOLONGKEY!!')
    expect(keyField()).toMatch(/2 to 7|letters or digits/i)
  })

  test('uses the typed key in the example', async () => {
    await mountModal()
    await type(input('team-name'), 'Mobile Apps')
    await type(input('team-key'), 'ops')

    expect(keyField()).toMatch(/\bOPS-\d+/)
    expect(keyField()).not.toContain('The server may change it')
    expect(document.body.textContent).not.toContain('PLA-12')
  })
})
