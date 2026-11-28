import type { RunFileView } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import { reviewFilesView } from './run-file-review'

let made = 0

const file = (fields: Partial<RunFileView> & Pick<RunFileView, 'name'>): RunFileView => {
  made += 1

  return {
    id: `rf_${fields.name}`,
    runId: 'run_142',
    step: 'implement:1',
    madeBy: 'agent',
    kind: 'image',
    contentType: 'image/png',
    byteSize: 1024,
    sha256: 'a'.repeat(64),
    status: 'available',
    createdAt: new Date(Date.UTC(2026, 9, 26, 10, made)).toISOString(),
    ...fields
  }
}

const filesOf = (view: ReturnType<typeof reviewFilesView>) => {
  if (view.state !== 'files') throw new Error(`expected files, got ${view.state}`)

  return view
}

describe('reviewFilesView', () => {
  test('pairs the before and after screenshots of one Step, by name or caption', () => {
    const before = file({ name: 'timeline-before.png' })
    const settings = file({ name: 'retry-settings.png' })
    const after = file({ name: 'timeline.png', caption: 'After: a delivery that gives up shows on the timeline.' })
    const later = file({ name: 'timeline-after-390.png' })

    const view = filesOf(reviewFilesView({ files: [later, settings, after, before] }, { checks: [] }))

    expect(view.compare?.pair).toEqual({ before: before.id, after: after.id, step: 'implement:1' })
    expect(view.compare?.images.map(image => image.id)).toEqual([before.id, settings.id, after.id, later.id])
  })

  test('offers no default comparison when no Step has both a before and an after', () => {
    const view = filesOf(
      reviewFilesView(
        {
          files: [
            file({ name: 'before.png', step: 'implement:1' }),
            file({ name: 'after.png', step: 'implement:2' }),
            file({ name: 'beforehand.png', step: 'implement:2' })
          ]
        },
        { checks: [] }
      )
    )

    expect(view.compare?.pair).toBeUndefined()
    expect(view.compare?.images).toHaveLength(3)
  })

  test('pairs only kept screenshots', () => {
    const view = filesOf(
      reviewFilesView(
        {
          files: [
            file({ name: 'before.png', status: 'refused', reason: 'quota' }),
            file({ name: 'after.png' }),
            file({ name: 'before.mp4', kind: 'video', contentType: 'video/mp4' })
          ]
        },
        { checks: [] }
      )
    )

    expect(view.compare).toBeUndefined()
  })

  test('says only how many files the Run kept without access to its repository', () => {
    expect(reviewFilesView({ count: 6 }, { checks: [] })).toMatchObject({
      state: 'locked',
      title: 'This Run kept 6 files'
    })
  })
})
