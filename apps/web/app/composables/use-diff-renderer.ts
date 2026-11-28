import type { FileDiffMetadata, FileDiffOptions } from '@pierre/diffs'
import type { Ref } from 'vue'
import { diffRendererKey, loadDiffRenderer, type CommentAnnotation, type DiffRenderer } from '~/utils/diff-renderer'

/**
 * Renders a diff into `host` with @pierre/diffs. A render a newer one or `clear` overtook is dropped, and the diff
 * is cleaned up on unmount.
 */
export function useDiffRenderer(
  host: Readonly<Ref<HTMLElement | null>>,
  options: () => FileDiffOptions<string, undefined>,
  annotations: () => CommentAnnotation[] = () => []
) {
  const failed = ref('')

  const loadRenderer = inject(diffRendererKey, loadDiffRenderer)

  let rendered: InstanceType<DiffRenderer['FileDiff']> | undefined

  let generation = 0

  function discard() {
    rendered?.cleanUp()
    rendered = undefined
  }

  function clear() {
    generation++
    discard()
  }

  async function render(parse: (renderer: DiffRenderer) => FileDiffMetadata) {
    const current = ++generation

    try {
      const renderer = await loadRenderer()

      if (current !== generation || host.value === null) return

      discard()

      const parsed = parse(renderer)

      rendered = new renderer.FileDiff(options())
      rendered.render({ fileDiff: parsed, containerWrapper: host.value, lineAnnotations: annotations() })
      failed.value = ''
    } catch (error) {
      if (current !== generation) return

      discard()
      failed.value = error instanceof Error ? error.message : String(error)
    }
  }

  /** Renders the diff shown again with the options as they are now. */
  function restyle() {
    if (rendered === undefined) return
    rendered.setOptions(options())
    rendered.rerender()
  }

  // setLineAnnotations only stores them; rerender draws them.
  function reannotate() {
    if (rendered === undefined) return
    rendered.setLineAnnotations(annotations())
    rendered.rerender()
  }

  function deselect() {
    rendered?.setSelectedLines(null)
  }

  onBeforeUnmount(clear)

  return { failed, render, clear, restyle, reannotate, deselect }
}
