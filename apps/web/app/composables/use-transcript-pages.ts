import type { TranscriptPage } from '@kitman/core'
import { transcriptEnd } from '@kitman/core/browser'
import { ref, shallowRef } from 'vue'
import { emptyTranscript, newestSequence, scrolled, withEntries } from '../utils/transcript'

export type TranscriptShown = { readonly runId: string; readonly stepAttemptId: string; readonly at?: number }

type TranscriptQuery = { readonly after?: number; readonly before?: number }

/** The pages of the shown StepAttempt's Transcript; a page read for an attempt no longer shown is dropped. */
export function useTranscriptPages(input: {
  readonly shown: () => TranscriptShown
  readonly read: (shown: TranscriptShown, query: TranscriptQuery) => Promise<TranscriptPage>
  /** Called after newer entries arrive. */
  readonly appended: () => void
}) {
  const model = shallowRef(emptyTranscript)

  const previous = ref<number>()

  const loading = ref(true)

  const loadingOlder = ref(false)

  const failure = ref<Error | null>(null)

  let generation = 0

  let reading: Promise<void> | undefined

  let readAgain = false

  /** Reads every page from `after` on, unless the shown attempt changes first. */
  async function readOn(started: number, shown: TranscriptShown, after: number | undefined) {
    while (after !== undefined) {
      const page = await input.read(shown, { after })

      if (started !== generation) return false
      model.value = withEntries(model.value, page.items)
      after = page.next
    }

    return true
  }

  /** Reads every entry after the newest held; an announcement that arrives meanwhile reads again once it is done. */
  function loadNewer(): Promise<void> {
    if (loading.value || reading !== undefined) {
      readAgain = true

      return reading ?? Promise.resolve()
    }

    const started = generation

    const shown = input.shown()

    reading = (async () => {
      try {
        if (await readOn(started, shown, newestSequence(model.value))) input.appended()
      } catch (error) {
        if (started === generation)
          failure.value = error instanceof Error ? error : new Error('The Transcript could not be read.')
      }

      if (started !== generation) return
      reading = undefined

      if (readAgain) {
        readAgain = false
        await loadNewer()
      }
    })()

    return reading
  }

  /** Reads the newest page, or every page from `at`; false when another attempt was shown before it finished. */
  async function loadNewest() {
    const started = ++generation

    const shown = input.shown()

    reading = undefined
    readAgain = false
    loading.value = true
    loadingOlder.value = false
    failure.value = null
    model.value = emptyTranscript
    previous.value = undefined

    try {
      if (shown.at === undefined) {
        const page = await input.read(shown, { before: transcriptEnd })

        if (started !== generation) return false
        model.value = withEntries(model.value, page.items)
        previous.value = page.previous
      } else {
        model.value = scrolled(model.value, false)
        previous.value = shown.at > 1 ? shown.at : undefined

        if (!(await readOn(started, shown, shown.at - 1))) return false
      }
    } catch (error) {
      if (started !== generation) return false
      failure.value = error instanceof Error ? error : new Error('The Transcript could not be read.')
    }

    loading.value = false

    if (readAgain && failure.value === null) {
      readAgain = false
      await loadNewer()
    }

    return started === generation
  }

  /** Reads the page before the oldest held; true when it arrived for the attempt still shown. */
  async function loadOlder() {
    const before = previous.value

    if (before === undefined || loading.value || loadingOlder.value) return false

    const started = generation

    loadingOlder.value = true

    try {
      const page = await input.read(input.shown(), { before })

      if (started !== generation) return false
      model.value = withEntries(model.value, page.items)
      previous.value = page.previous

      return true
    } catch (error) {
      if (started === generation)
        failure.value = error instanceof Error ? error : new Error('The Transcript could not be read.')

      return false
    } finally {
      if (started === generation) loadingOlder.value = false
    }
  }

  return { model, previous, loading, loadingOlder, failure, loadNewest, loadOlder, loadNewer }
}
