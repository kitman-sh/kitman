import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { defineComponent, h } from 'vue'
import ChangeRequestDiff from './ChangeRequestDiff.vue'

const head = '562e173be03b8ff2efb05345d12df18815438a4b'

const hunk = '@@ -1,3 +1,3 @@\n a\n-b\n+c\n d'

const listed = (headSha?: string) => ({
  forge: 'GitLab',
  url: 'https://gitlab.com/acme/kitman/platform/-/merge_requests/591',
  ...(headSha === undefined ? undefined : { headSha }),
  files: [
    { path: 'src/intake.ts', status: 'modified', additions: 1, deletions: 1, patch: hunk, patchState: 'shown' },
    { path: 'bun.lock', status: 'modified', additions: 1, deletions: 1, patch: hunk, patchState: 'shown' }
  ]
})

// Each test reads its own ChangeRequest, so none answers from another's cached queries.
const mountDiff = async (changeRequestId: string, body: ReturnType<typeof listed>, props: { head?: string } = {}) => {
  window.localStorage.clear()
  vi.stubGlobal('fetch', async () => Response.json(body))

  const wrapper = await mountSuspended(ChangeRequestDiff, { props: { changeRequestId, ...props } })

  await flushPromises()

  return wrapper
}

const fileOf = (wrapper: Awaited<ReturnType<typeof mountDiff>>, path: string) =>
  wrapper.get(`article[aria-label="${path}"]`)

const expanded = (wrapper: Awaited<ReturnType<typeof mountDiff>>, path: string) =>
  fileOf(wrapper, path).get('button[aria-expanded]').attributes('aria-expanded')

afterEach(() => vi.unstubAllGlobals())

describe('ChangeRequestDiff', () => {
  test('names the head commit it was rendered from, or says it is unknown', async () => {
    expect((await mountDiff('cr-head', listed(head))).text()).toContain('Rendered from 562e173')
    expect((await mountDiff('cr-moved', listed())).text()).toContain(
      'Kitman couldn’t tell which head commit this diff is of'
    )
  })

  test('warns when the diff is of another head than the one a person acts on', async () => {
    const wrapper = await mountDiff('cr-other', listed(head), { head: 'abcdef0123456789' })

    expect(wrapper.text()).toContain('This diff is of 562e173, not abcdef0')
  })

  test('lists the files, opens the small one and folds away the generated one', async () => {
    const wrapper = await mountDiff('cr-list', listed(head))

    expect(wrapper.get('nav[aria-label="Changed files"]').text()).toContain('src/intake.ts')
    expect(expanded(wrapper, 'src/intake.ts')).toBe('true')
    expect(expanded(wrapper, 'bun.lock')).toBe('false')
    expect(fileOf(wrapper, 'bun.lock').text()).toContain('Generated file, folded away.')
  })

  test('jumping to a folded file from the list opens it', async () => {
    const wrapper = await mountDiff('cr-jump', listed(head))

    const lock = wrapper
      .get('nav[aria-label="Changed files"]')
      .findAll('button')
      .find(button => button.text().includes('bun.lock'))

    await lock?.trigger('click')

    expect(expanded(wrapper, 'bun.lock')).toBe('true')
  })

  test('marking a file reviewed folds it and counts it', async () => {
    const wrapper = await mountDiff('cr-review', listed(head))

    await fileOf(wrapper, 'src/intake.ts').get('button[role="checkbox"]').trigger('click')

    expect(expanded(wrapper, 'src/intake.ts')).toBe('false')
    expect(wrapper.text()).toContain('1 of 2 reviewed')
  })

  test('jumps to the file in its own viewer when two show the same ChangeRequest', async () => {
    window.localStorage.clear()
    vi.stubGlobal('fetch', async () => Response.json(listed(head)))

    const scrolled: Element[] = []

    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) {
      scrolled.push(this)
    })

    const Both = defineComponent(
      () => () =>
        h('div', [
          h('section', { class: 'first' }, [h(ChangeRequestDiff, { changeRequestId: 'cr-twice' })]),
          h('section', { class: 'second' }, [h(ChangeRequestDiff, { changeRequestId: 'cr-twice' })])
        ])
    )

    const wrapper = await mountSuspended(Both, { attachTo: document.body })

    await flushPromises()

    const intake = wrapper
      .get('.second nav[aria-label="Changed files"]')
      .findAll('button')
      .find(button => button.text().includes('src/intake.ts'))

    await intake?.trigger('click')
    await flushPromises()

    expect(scrolled).toEqual([wrapper.get('.second article[aria-label="src/intake.ts"]').element])

    wrapper.unmount()
    vi.restoreAllMocks()
  })
})
