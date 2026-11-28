import type { FileDiffMetadata } from '@pierre/diffs'
import { parseDiffFromFile, processFile } from '@pierre/diffs'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { diffView } from '~/utils/change-request-diff'
import { diffRendererKey, type DiffRenderer } from '~/utils/diff-renderer'
import ChangeRequestDiffFile from './ChangeRequestDiffFile.vue'

/** Writes the new side's lines into its host, which is all these tests read. */
class TextFileDiff {
  private host: HTMLElement | undefined

  render({
    fileDiff,
    containerWrapper
  }: {
    readonly fileDiff: FileDiffMetadata
    readonly containerWrapper: HTMLElement
  }) {
    this.host = containerWrapper
    containerWrapper.textContent = fileDiff.additionLines.join('')
  }

  setOptions() {}

  setLineAnnotations() {}

  setSelectedLines() {}

  rerender() {}

  cleanUp() {
    if (this.host !== undefined) this.host.textContent = ''
  }
}

/** A renderer that loads only when the test lets it, as the lazy import of @pierre/diffs does over a slow network. */
const heldRenderer = () => {
  let release = () => {}

  const loaded = new Promise<void>(resolve => {
    release = resolve
  })

  const load = async (): Promise<DiffRenderer> => {
    await loaded

    return { processFile, parseDiffFromFile, FileDiff: TextFileDiff }
  }

  return { load, release }
}

const fileWith = (patch: string) => {
  const [file] = diffView({ files: [{ path: 'src/intake.ts', status: 'modified', patch, patchState: 'shown' }] }).files

  if (file === undefined) throw new Error('a file expected')

  return file
}

const valid = (line: string) => fileWith(`@@ -1,1 +1,1 @@\n-a\n+${line}`)

const broken = fileWith('@@ -1,3 +1,3 @@\n-a\n+broken')

/** Reports every observed element on screen, as happy-dom has no layout to intersect. */
class OnScreenObserver implements IntersectionObserver {
  readonly root = null

  readonly rootMargin = '0px'

  readonly scrollMargin = '0px'

  readonly thresholds = [0]

  constructor(private readonly callback: IntersectionObserverCallback) {}

  observe(target: Element) {
    const bounds = target.getBoundingClientRect()

    this.callback(
      [
        {
          boundingClientRect: bounds,
          intersectionRatio: 1,
          intersectionRect: bounds,
          isIntersecting: true,
          rootBounds: null,
          target,
          time: 0
        }
      ],
      this
    )
  }

  unobserve() {}

  disconnect() {}

  takeRecords(): IntersectionObserverEntry[] {
    return []
  }
}

beforeEach(() => vi.stubGlobal('IntersectionObserver', OnScreenObserver))

afterEach(() => vi.unstubAllGlobals())

const mountFile = (file: ReturnType<typeof fileWith>, load: () => Promise<DiffRenderer>) =>
  mountSuspended(ChangeRequestDiffFile, {
    props: { file, anchor: 'diff-test', layout: 'unified', collapsed: false, reviewed: false },
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [diffRendererKey as symbol]: load } }
  })

const body = (wrapper: Awaited<ReturnType<typeof mountFile>>) => wrapper.get('.kitman-diff-file-body').text()

describe('ChangeRequestDiffFile', () => {
  test('renders the newest patch when it changes while the renderer is still loading', async () => {
    const renderer = heldRenderer()
    const wrapper = await mountFile(valid('first'), renderer.load)

    await wrapper.setProps({ file: valid('second') })
    renderer.release()
    await flushPromises()

    expect(body(wrapper)).toBe('second')
  })

  test('renders nothing when the file is collapsed while the renderer is loading', async () => {
    const renderer = heldRenderer()
    const wrapper = await mountFile(valid('first'), renderer.load)

    await wrapper.setProps({ collapsed: true })
    renderer.release()
    await flushPromises()

    expect(body(wrapper)).toBe('')
  })

  test('clears the old code when the new patch fails to render, and the error once a later one renders', async () => {
    const renderer = heldRenderer()

    renderer.release()

    const wrapper = await mountFile(valid('first'), renderer.load)

    await flushPromises()
    expect(body(wrapper)).toBe('first')

    await wrapper.setProps({ file: broken })
    await flushPromises()
    expect(body(wrapper)).toBe('')
    expect(wrapper.text()).toContain('Kitman couldn’t render this diff')

    await wrapper.setProps({ file: valid('third') })
    await flushPromises()
    expect(body(wrapper)).toBe('third')
    expect(wrapper.text()).not.toContain('Kitman couldn’t render this diff')
  })
})
