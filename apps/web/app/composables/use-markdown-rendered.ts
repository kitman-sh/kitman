import { nextTick, provide, type InjectionKey } from 'vue'

/** Starts one MarkdownText's render and returns the call that marks it rendered. */
type MarkdownRendering = () => () => void

export const markdownRenderingKey: InjectionKey<MarkdownRendering> = Symbol('markdown rendering')

/**
 * Lets a component wait for the MarkdownText below it to render, on mount and whenever its text changes:
 * comark parses asynchronously, so a row is still empty on the tick it mounts and its height arrives later.
 */
export function useMarkdownRendered() {
  const pending = new Set<Promise<void>>()

  provide(markdownRenderingKey, () => {
    let done = () => {}

    const rendering = new Promise<void>(resolve => (done = resolve))

    pending.add(rendering)
    void rendering.then(() => pending.delete(rendering))

    return done
  })

  return async () => {
    await nextTick()

    while (pending.size > 0) {
      await Promise.all(pending)
      await nextTick()
    }
  }
}
