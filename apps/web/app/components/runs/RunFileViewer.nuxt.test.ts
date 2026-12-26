import type { RunFileView } from '@kitman/core'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { defineComponent, h, ref } from 'vue'
import type { RunFileLinks } from '~/utils/run-file-links'
import { stepFilesView, type ShownFile } from '~/utils/run-files'
import RunFileViewer from './RunFileViewer.vue'

const file = (name: string, fields: Partial<RunFileView> = {}): RunFileView => ({
  id: `rf_${name}`,
  runId: 'run_142',
  step: 'implement:1',
  madeBy: 'agent',
  name,
  caption: `${name} as the agent saw it`,
  kind: 'image',
  contentType: 'image/png',
  byteSize: 2048,
  sha256: 'b'.repeat(64),
  status: 'available',
  createdAt: '2026-10-25T14:31:00.000Z',
  ...fields
})

const shown = (files: readonly RunFileView[]): readonly ShownFile[] => {
  const view = stepFilesView({ files }, { step: 'implement:1' })

  return view.state === 'files' ? view.files : []
}

const before = file('timeline-before.png')

const after = file('timeline-after.png', { createdAt: '2026-10-25T14:33:00.000Z' })

const preview = file('timeline-preview.html', {
  kind: 'html',
  contentType: 'text/html',
  createdAt: '2026-10-25T14:38:00.000Z'
})

const page = '<button id="retry">Retry now</button><script>document.title = "ran"</script>'

/** Links that storage refuses until renewed once. */
const linksFor = () => {
  const view = vi.fn<(id: string, options?: { readonly renew?: boolean }) => Promise<string>>(
    async (id: string, options: { readonly renew?: boolean } = {}) =>
      `https://storage.test/${id}${options.renew ? '?renewed' : ''}`
  )

  return {
    view,
    download: vi.fn<(id: string) => Promise<string>>(async (id: string) => `https://storage.test/${id}?download`),
    text: vi.fn<RunFileLinks['text']>(async () => Promise.reject(new Error('no text read expected'))),
    content: vi.fn<(id: string) => string>((id: string) => `https://api.test/v1/runs/run_142/files/${id}/content`)
  }
}

const mountViewer = async (
  files: readonly RunFileView[],
  startId: string,
  links = linksFor(),
  extra: { readonly startOffset?: number; readonly startLine?: number } = {}
) => {
  const Harness = defineComponent({
    setup() {
      const open = ref(false)

      return () => [
        h('button', { id: 'opener', type: 'button', onClick: () => (open.value = true) }, 'Open'),
        h(RunFileViewer, {
          open: open.value,
          'onUpdate:open': (value: boolean) => (open.value = value),
          files: shown(files),
          startId,
          startOffset: extra.startOffset,
          startLine: extra.startLine,
          runId: 'run_142',
          links,
          remove: async () => undefined
        })
      ]
    }
  })

  const wrapper = await mountSuspended(Harness, { attachTo: document.body })
  const opener = document.querySelector<HTMLButtonElement>('#opener')

  opener?.focus()
  opener?.click()
  await vi.waitFor(() => expect(dialog()).not.toBeNull())

  return { wrapper, opener, links }
}

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')

const title = () => dialog()?.querySelector('.kitman-viewer-title')?.textContent

const press = (target: Element | null | undefined, key: string, init: KeyboardEventInit = {}) =>
  target?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }))

const tabbable = () =>
  [...(dialog()?.querySelectorAll<HTMLElement>('button, input, iframe, [tabindex="0"]') ?? [])].filter(
    element => !element.hasAttribute('disabled')
  )

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('the Run File viewer', () => {
  test('renders an HTML preview from its fetched text in a sandbox that allows scripts and never the same origin', async () => {
    const fetched = vi.fn<() => Promise<Response>>(
      async () => new Response(page, { status: 200, headers: { 'content-type': 'text/html' } })
    )

    vi.stubGlobal('fetch', fetched)

    await mountViewer([preview], preview.id)

    await vi.waitFor(() => expect(dialog()?.querySelector('iframe')).toBeTruthy())

    const frame = dialog()?.querySelector('iframe')
    const sent = vi.fn<(message: string, target: string) => void>()

    Object.defineProperty(frame, 'contentWindow', { value: { postMessage: sent } })
    frame?.dispatchEvent(new Event('load'))
    // The file's own page loads in the frame next, and is not sent again.
    frame?.dispatchEvent(new Event('load'))

    expect(sent.mock.calls).toEqual([[page, '*']])
    expect(frame?.getAttribute('sandbox')).toBe('allow-scripts')
    expect(frame?.getAttribute('src')).toBe('/html-preview')
    expect(fetched).toHaveBeenCalledWith('https://storage.test/rf_timeline-preview.html', expect.anything())
  })

  test("offers the trace command with the file's name as one shell argument", async () => {
    const trace = file("trace;printf INJECTED;#it's.zip", { kind: 'other', contentType: 'application/zip' })

    await mountViewer([trace], trace.id)

    await vi.waitFor(() =>
      expect(dialog()?.querySelector('pre code')?.textContent).toBe(
        "npx playwright show-trace 'trace;printf INJECTED;#it'\\''s.zip'"
      )
    )
  })

  test('shows the second page of a log once when storage answers the whole body instead of a range', async () => {
    const lines = Array.from({ length: 3000 }, (_, at) => `line ${at + 1} ${'x'.repeat(90)}`)
    const body = `${lines.join('\n')}\n`
    const log = file('build.log', { kind: 'text', contentType: 'text/plain', byteSize: body.length })

    vi.stubGlobal(
      'fetch',
      vi.fn<() => Promise<Response>>(async () => new Response(body, { status: 200 }))
    )

    await mountViewer([log], log.id)

    const shownLines = () => dialog()?.querySelectorAll('.kitman-viewer-log-line').length ?? 0

    const loadMore = () =>
      [...(dialog()?.querySelectorAll('button') ?? [])].find(button => button.textContent?.includes('Load the next'))

    await vi.waitFor(() => expect(loadMore()).toBeDefined())
    const firstPage = shownLines()

    loadMore()?.click()

    await vi.waitFor(() => expect(shownLines()).toBe(lines.length))
    expect(firstPage).toBeLessThan(lines.length)
    expect(dialog()?.querySelector('.kitman-viewer-log-line:last-child')?.textContent).toBe(
      `${lines.length}${lines.at(-1)}`
    )
  })

  test('reads a compressed log through Kitman page by page, never from storage', async () => {
    const lines = Array.from({ length: 3000 }, (_, at) => `line ${at + 1} ${'x'.repeat(90)}`)
    const body = new TextEncoder().encode(`${lines.join('\n')}\n`)

    const log = file('platform-quality.log', {
      kind: 'text',
      contentType: 'text/x-log',
      byteSize: 4096,
      encoding: 'zstd',
      contentBytes: body.byteLength
    })

    const fetched = vi.fn<() => Promise<Response>>(async () => new Response('compressed', { status: 200 }))
    vi.stubGlobal('fetch', fetched)
    const links = linksFor()

    links.text.mockImplementation(async (_id, { offset, length }) => {
      const end = Math.min(body.byteLength, offset + length)

      return { file: log, offset, end, text: new TextDecoder().decode(body.subarray(offset, end)) }
    })

    await mountViewer([log], log.id, links)

    const loadMore = () =>
      [...(dialog()?.querySelectorAll('button') ?? [])].find(button => button.textContent?.includes('Load the next'))

    await vi.waitFor(() => expect(loadMore()).toBeDefined())
    loadMore()?.click()

    await vi.waitFor(() => expect(dialog()?.querySelectorAll('.kitman-viewer-log-line').length ?? 0).toBe(lines.length))
    expect(links.text.mock.calls.map(([, range]) => range.offset)).toEqual([0, expect.any(Number)])
    expect(links.text.mock.calls[1]?.[1].offset).toBeGreaterThan(0)
    expect(fetched).not.toHaveBeenCalled()
  })

  test('goes on from the content offset Kitman read to when redaction shortened the text it answered', async () => {
    const lines = Array.from({ length: 3000 }, (_, at) => `line ${at + 1} token=${'s'.repeat(90)}`)
    const body = new TextEncoder().encode(`${lines.join('\n')}\n`)

    const log = file('agent.log', {
      kind: 'text',
      contentType: 'text/plain',
      byteSize: 4096,
      encoding: 'zstd',
      contentBytes: body.byteLength
    })

    vi.stubGlobal(
      'fetch',
      vi.fn<() => Promise<Response>>(async () => new Response('compressed', { status: 200 }))
    )
    const links = linksFor()

    links.text.mockImplementation(async (_id, { offset, length }) => {
      const end = Math.min(body.byteLength, offset + length)
      const text = new TextDecoder().decode(body.subarray(offset, end)).replaceAll(/s{2,}/gu, '[redacted]')

      return { file: log, offset, end, text }
    })

    await mountViewer([log], log.id, links)

    const loadMore = () =>
      [...(dialog()?.querySelectorAll('button') ?? [])].find(button => button.textContent?.includes('Load the next'))

    await vi.waitFor(() => expect(loadMore()).toBeDefined())
    loadMore()?.click()

    await vi.waitFor(() => expect(links.text).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(loadMore()).toBeUndefined())
    expect(links.text.mock.calls.map(([, range]) => range.offset)).toEqual([0, 256 * 1024])
  })

  test('closes on Esc and returns focus to the file that opened it', async () => {
    const { opener } = await mountViewer([before, after], before.id)

    press(document.activeElement, 'Escape')

    await vi.waitFor(() => expect(dialog()).toBeNull())
    expect(document.activeElement).toBe(opener)
  })

  test('keeps Tab inside the viewer', async () => {
    await mountViewer([before, after], before.id)

    const inside = tabbable()
    const first = inside.at(0)
    const last = inside.at(-1)

    last?.focus()
    press(last, 'Tab')

    expect(document.activeElement).toBe(first)

    first?.focus()
    press(first, 'Tab', { shiftKey: true })

    expect(document.activeElement).toBe(last)
  })

  test('moves to the next and the previous file with the arrow keys', async () => {
    await mountViewer([before, after], before.id)

    expect(title()).toBe('timeline-before.png')

    press(document.activeElement, 'ArrowRight')
    await vi.waitFor(() => expect(title()).toBe('timeline-after.png'))

    press(document.activeElement, 'ArrowLeft')
    await vi.waitFor(() => expect(title()).toBe('timeline-before.png'))

    press(document.activeElement, 'ArrowLeft')
    await vi.waitFor(() => expect(title()).toBe('timeline-after.png'))
  })

  test('replaces a link storage refused through urls, without an error state', async () => {
    const { links } = await mountViewer([before], before.id)

    await vi.waitFor(() =>
      expect(dialog()?.querySelector('img')?.getAttribute('src')).toBe('https://storage.test/rf_timeline-before.png')
    )

    dialog()?.querySelector('img')?.dispatchEvent(new Event('error'))

    await vi.waitFor(() =>
      expect(dialog()?.querySelector('img')?.getAttribute('src')).toBe(
        'https://storage.test/rf_timeline-before.png?renewed'
      )
    )
    expect(links.view).toHaveBeenLastCalledWith(before.id, { renew: true })
    expect(dialog()?.querySelector('[role="alert"]')).toBeNull()
  })

  test('says it could not load a file whose renewed link storage also refused, and offers Retry', async () => {
    await mountViewer([before], before.id)

    for (const src of [
      'https://storage.test/rf_timeline-before.png',
      'https://storage.test/rf_timeline-before.png?renewed'
    ]) {
      await vi.waitFor(() => expect(dialog()?.querySelector('img')?.getAttribute('src')).toBe(src))
      dialog()?.querySelector('img')?.dispatchEvent(new Event('error'))
    }

    await vi.waitFor(() =>
      expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain('Couldn’t load timeline-before.png')
    )
  })

  test('opens a compressed log at a linked offset and line, highlights it, and downloads decompressed content', async () => {
    const log = file('platform-quality.log', {
      kind: 'text',
      contentType: 'text/x-log',
      byteSize: 512,
      encoding: 'zstd',
      contentBytes: 100_000
    })

    const links = linksFor()

    links.text.mockImplementation(async (_id, { offset }) => ({
      file: log,
      offset,
      end: offset + 80,
      text:
        offset === 0
          ? 'bun run a      | first\nbun run test:b | second\nbun run a | third\nbun run test:b | fourth\n'
          : 'bun run a | boom on line 420\nbun run test:b | next\nbun run a | after\nbun run test:b | last\n'
    }))

    await mountViewer([log], log.id, links, { startOffset: 50_000, startLine: 420 })

    await vi.waitFor(() =>
      expect(dialog()?.querySelector('.kitman-viewer-log-line.is-target')?.textContent).toContain('420')
    )
    expect(links.text).toHaveBeenCalledWith(log.id, { offset: 50_000, length: 256 * 1024 })

    const alignBtn = [...(dialog()?.querySelectorAll('button') ?? [])].find(
      button => button.textContent?.trim() === 'Align'
    )

    alignBtn?.click()
    await vi.waitFor(() =>
      expect(dialog()?.querySelector('.kitman-viewer-log-line.is-target')?.textContent).toContain(
        'bun run a      | boom on line 420'
      )
    )

    const clickedHrefs: string[] = []

    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement
    ) {
      clickedHrefs.push(this.href)
    })

    try {
      const downloadBtn = dialog()?.querySelector<HTMLButtonElement>(`button[aria-label="Download ${log.name}"]`)

      downloadBtn?.click()
      await vi.waitFor(() => expect(clickedHrefs).toEqual([`https://api.test/v1/runs/run_142/files/${log.id}/content`]))
      expect(links.download).not.toHaveBeenCalled()
    } finally {
      clickSpy.mockRestore()
    }
  })
})
