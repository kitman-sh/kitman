import type { TranscriptEntry, TranscriptPage } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import { effectScope, ref } from 'vue'
import { useTranscriptPages, type TranscriptShown } from './use-transcript-pages'

const entry = (stepAttemptId: string, sequence: number): TranscriptEntry => ({
  stepAttemptId,
  sequence,
  event: { kind: 'message', role: 'assistant', text: `${stepAttemptId} said ${sequence}` },
  createdAt: '2026-10-26T10:00:00.000Z'
})

/** A server whose every read waits until the test answers it. */
const server = () => {
  const asked: {
    shown: TranscriptShown
    query: { after?: number; before?: number }
    answer: (page: TranscriptPage) => void
  }[] = []

  return {
    asked,
    read: (shown: TranscriptShown, query: { after?: number; before?: number }) =>
      new Promise<TranscriptPage>(resolve => asked.push({ shown, query, answer: resolve })),
    answer: async (index: number, page: TranscriptPage) => {
      asked[index]?.answer(page)
      await new Promise(resolve => setTimeout(resolve))
    }
  }
}

const pagesFor = (reads: ReturnType<typeof server>) => {
  const shown = ref<TranscriptShown>({ runId: 'run-1', stepAttemptId: 'attempt-a' })
  const scope = effectScope()

  const pages = scope.run(() =>
    useTranscriptPages({ shown: () => shown.value, read: reads.read, appended: () => undefined })
  )

  if (pages === undefined) throw new Error('The scope stopped before it ran.')

  return { pages, shown, scope }
}

const sequences = (entries: readonly TranscriptEntry[]) => entries.map(held => `${held.stepAttemptId}:${held.sequence}`)

describe('Reading a live Transcript', () => {
  test('reads on from the newest page once it arrives, when an entry is announced while it is read', async () => {
    const reads = server()
    const { pages, scope } = pagesFor(reads)

    const opening = pages.loadNewest()

    void pages.loadNewer()
    await reads.answer(0, { items: [entry('attempt-a', 1)] })
    expect(reads.asked[1]?.query).toEqual({ after: 1 })
    await reads.answer(1, { items: [entry('attempt-a', 2)] })
    await opening

    expect(sequences(pages.model.value.entries)).toEqual(['attempt-a:1', 'attempt-a:2'])
    scope.stop()
  })

  test("drops pages read for an attempt no longer shown, so the one shown never holds another's entries", async () => {
    const reads = server()
    const { pages, shown, scope } = pagesFor(reads)

    void pages.loadNewest()
    shown.value = { runId: 'run-1', stepAttemptId: 'attempt-b' }
    void pages.loadNewest()
    await reads.answer(1, { items: [entry('attempt-b', 1)], previous: 1 })
    await reads.answer(0, { items: [entry('attempt-a', 7)], previous: 7 })

    expect(sequences(pages.model.value.entries)).toEqual(['attempt-b:1'])
    expect(pages.previous.value).toBe(1)
    expect(pages.loading.value).toBe(false)

    void pages.loadNewer()
    shown.value = { runId: 'run-1', stepAttemptId: 'attempt-a' }
    void pages.loadNewest()
    await reads.answer(2, { items: [entry('attempt-b', 2)] })
    await reads.answer(3, { items: [entry('attempt-a', 1)] })

    expect(reads.asked.map(asked => asked.shown.stepAttemptId)).toEqual([
      'attempt-a',
      'attempt-b',
      'attempt-b',
      'attempt-a'
    ])
    expect(sequences(pages.model.value.entries)).toEqual(['attempt-a:1'])
    scope.stop()
  })
})
