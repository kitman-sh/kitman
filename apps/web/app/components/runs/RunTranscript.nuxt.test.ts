import type { TranscriptEntry, TranscriptPage } from '@kitman/core'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { enableAutoUnmount, flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import RunTranscript from './RunTranscript.vue'

enableAutoUnmount(afterEach)

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('RunTranscript markdown', () => {
  test("renders the agent's messages as markdown instead of raw text", async () => {
    const text = '## Plan\n\nFix **only** the retry in `intake.ts`.\n\n- Add a test\n- Fix it'

    const page: TranscriptPage = {
      items: [
        {
          stepAttemptId: 'attempt-1',
          sequence: 1,
          event: { kind: 'message', role: 'assistant', text },
          createdAt: '2026-11-20T12:00:00.000Z'
        }
      ]
    }

    vi.stubGlobal('fetch', async (input: RequestInfo | URL) =>
      (input instanceof Request ? input.url : input.toString()).includes('/transcript')
        ? Response.json(page)
        : Response.json({ items: [] })
    )

    const wrapper = await mountSuspended(RunTranscript, {
      props: { runId: 'run-1', stepAttemptId: 'attempt-1', stepName: 'build', workspaceId: 'ws-1', live: false }
    })

    await flushPromises()

    expect(wrapper.text()).toContain('Plan')
    expect(wrapper.text()).not.toContain('## ')
    expect(wrapper.text()).not.toContain('**')
    expect(wrapper.findAll('h1, h2, h3, h4, h5, h6').map(heading => heading.text())).toContain('Plan')
    expect(wrapper.find('strong').text()).toBe('only')
    expect(wrapper.find('code').text()).toBe('intake.ts')
    expect(wrapper.findAll('li').map(item => item.text())).toEqual(['Add a test', 'Fix it'])
  })
})

describe('RunTranscript scrolling over markdown', () => {
  const message = (sequence: number): TranscriptEntry => ({
    stepAttemptId: 'attempt-1',
    sequence,
    event: { kind: 'message', role: 'assistant', text: `## Entry ${sequence}` },
    createdAt: '2026-11-20T12:00:00.000Z'
  })

  /** happy-dom lays nothing out, so each rendered markdown heading adds 100px to the log's height. */
  const headingsAddHeight = () =>
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.querySelectorAll('h2').length * 100
    })

  const serve = (pageFor: (query: URLSearchParams) => TranscriptPage) =>
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : input.toString(), 'http://kitman.test')

      return url.pathname.endsWith('/transcript')
        ? Response.json(pageFor(url.searchParams))
        : Response.json({ items: [] })
    })

  const mountTranscript = async (at?: number) => {
    const wrapper = await mountSuspended(RunTranscript, {
      props: { runId: 'run-1', stepAttemptId: 'attempt-1', stepName: 'build', workspaceId: 'ws-1', live: false, at },
      attachTo: document.body
    })

    await flushPromises()

    return wrapper
  }

  test('opens at the newest entry once its markdown has rendered', async () => {
    headingsAddHeight()
    serve(() => ({ items: [message(1), message(2)] }))
    const wrapper = await mountTranscript()

    expect(wrapper.get<HTMLElement>('[role="log"]').element.scrollTop).toBe(200)
  })

  test('keeps the shown entries in place when older markdown renders above them', async () => {
    headingsAddHeight()
    serve(query =>
      Number(query.get('before')) > 2 ? { items: [message(2), message(3)], previous: 2 } : { items: [message(1)] }
    )
    const wrapper = await mountTranscript()
    const log = wrapper.get<HTMLElement>('[role="log"]')

    log.element.scrollTop = 0
    await log.trigger('scroll')
    await flushPromises()

    expect(wrapper.findAll('h2').map(heading => heading.text())).toEqual(['Entry 1', 'Entry 2', 'Entry 3'])
    expect(log.element.scrollTop).toBe(100)
  })

  test('scrolls a linked entry into view once its markdown has rendered', async () => {
    const headingsWhenScrolled: number[] = []

    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) {
      headingsWhenScrolled.push(this.querySelectorAll('h2').length)
    })
    serve(() => ({ items: [message(2), message(3)] }))
    await mountTranscript(2)

    expect(headingsWhenScrolled).toEqual([1])
  })
})
