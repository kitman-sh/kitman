import type { TranscriptEntry, TranscriptPage } from '@kitman/core'
import { transcriptEnd } from '@kitman/core/browser'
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

const pagesFor = (reads: ReturnType<typeof server>, opened: Partial<TranscriptShown> = {}) => {
  const shown = ref<TranscriptShown>({ runId: 'run-1', stepAttemptId: 'attempt-a', ...opened })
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

describe('Reading a Transcript from its start', () => {
  test('opens on one page from the first entry, however long the Transcript is', async () => {
    const reads = server()
    const { pages, scope } = pagesFor(reads, { fromStart: true })

    const opening = pages.loadNewest()

    await reads.answer(0, { items: [entry('attempt-a', 1), entry('attempt-a', 2)], next: 2 })
    expect(await opening).toBe(true)

    expect(reads.asked.map(asked => asked.query)).toEqual([{ after: 0 }])
    expect(sequences(pages.model.value.entries)).toEqual(['attempt-a:1', 'attempt-a:2'])
    expect(pages.later.value).toBe(2)
    expect(pages.model.value.following).toBe(false)
    scope.stop()
  })

  test('follows the newest at once when the first page holds it all', async () => {
    const reads = server()
    const { pages, scope } = pagesFor(reads, { fromStart: true })

    const opening = pages.loadNewest()

    await reads.answer(0, { items: [] })
    await opening

    expect(pages.later.value).toBeUndefined()
    expect(pages.model.value.following).toBe(true)
    scope.stop()
  })

  test('reads the next page on request, and leaves announced entries for it until it reaches the newest', async () => {
    const reads = server()
    const { pages, scope } = pagesFor(reads, { fromStart: true })

    const opening = pages.loadNewest()

    await reads.answer(0, { items: [entry('attempt-a', 1)], next: 1 })
    await opening

    void pages.loadNewer()
    expect(reads.asked).toHaveLength(1)

    const later = pages.loadLater()

    expect(reads.asked[1]?.query).toEqual({ after: 1 })
    await reads.answer(1, { items: [entry('attempt-a', 2)] })
    expect(await later).toBe(true)

    expect(pages.later.value).toBeUndefined()
    expect(reads.asked[2]?.query).toEqual({ after: 2 })
    await reads.answer(2, { items: [entry('attempt-a', 3)] })

    expect(sequences(pages.model.value.entries)).toEqual(['attempt-a:1', 'attempt-a:2', 'attempt-a:3'])
    scope.stop()
  })

  test('jumps to the newest page without reading the pages between', async () => {
    const reads = server()
    const { pages, scope } = pagesFor(reads, { fromStart: true })

    const opening = pages.loadNewest()

    await reads.answer(0, { items: [entry('attempt-a', 1)], next: 1 })
    await opening

    const latest = pages.loadLatest()

    expect(reads.asked[1]?.query).toEqual({ before: transcriptEnd })
    await reads.answer(1, { items: [entry('attempt-a', 900)], previous: 900 })
    expect(await latest).toBe(true)

    expect(sequences(pages.model.value.entries)).toEqual(['attempt-a:900'])
    expect(pages.previous.value).toBe(900)
    expect(pages.later.value).toBeUndefined()
    expect(pages.model.value.following).toBe(true)
    scope.stop()
  })
  test('reads the next page after another attempt is shown while a page was being read', async () => {
    const reads = server()
    const { pages, shown, scope } = pagesFor(reads, { fromStart: true })

    const opening = pages.loadNewest()

    await reads.answer(0, { items: [entry('attempt-a', 1)], next: 1 })
    await opening

    void pages.loadLater()
    shown.value = { runId: 'run-1', stepAttemptId: 'attempt-b', fromStart: true }

    const reopening = pages.loadNewest()

    await reads.answer(2, { items: [entry('attempt-b', 1)], next: 1 })
    await reopening

    const later = pages.loadLater()

    expect(reads.asked[3]?.query).toEqual({ after: 1 })
    await reads.answer(3, { items: [entry('attempt-b', 2)] })
    expect(await later).toBe(true)
    expect(sequences(pages.model.value.entries)).toEqual(['attempt-b:1', 'attempt-b:2'])
    scope.stop()
  })

  test('reads entries announced while it jumps to the newest page', async () => {
    const reads = server()
    const { pages, scope } = pagesFor(reads, { fromStart: true })

    const opening = pages.loadNewest()

    await reads.answer(0, { items: [entry('attempt-a', 1)], next: 1 })
    await opening

    const latest = pages.loadLatest()

    void pages.loadNewer()
    await reads.answer(1, { items: [entry('attempt-a', 900)], previous: 900 })
    expect(await latest).toBe(true)

    expect(reads.asked[2]?.query).toEqual({ after: 900 })
    await reads.answer(2, { items: [entry('attempt-a', 901)] })
    expect(sequences(pages.model.value.entries)).toEqual(['attempt-a:900', 'attempt-a:901'])
    scope.stop()
  })
})
