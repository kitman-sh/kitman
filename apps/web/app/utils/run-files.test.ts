import type { RunFileView } from '@kitman/core'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { LiveEventTypes } from '@kitman/core/browser'
import { fileAnnouncements, fileState, isRunFileChange, runFilesView, stepFilesView } from './run-files'

const gib = 1024 ** 3

const storage = {
  usedBytes: 10 * gib,
  quotaBytes: 10 * gib,
  byPurpose: { runFile: 7 * gib, taskAsset: 2 * gib, checkpoint: gib },
  limits: { fileBytes: 2 * gib, filesPerRun: 200 },
  runFileRetentionDays: null
}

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
    createdAt: new Date(Date.UTC(2026, 9, 25, 15, made)).toISOString(),
    ...fields
  }
}

const before = file({ name: 'timeline-before.png', caption: 'Before', createdAt: '2026-10-25T14:31:00.000Z' })

const after = file({ name: 'timeline-after.png', caption: 'After', createdAt: '2026-10-25T14:33:00.000Z' })

const narrow = file({ name: 'timeline-after-390.png', caption: 'At 390px', createdAt: '2026-10-25T14:34:00.000Z' })

const preview = file({ name: 'timeline-preview.html', kind: 'html', contentType: 'text/html' })

const video = file({
  name: 'test-run.webm',
  step: 'verify:2',
  madeBy: 'check',
  kind: 'video',
  contentType: 'video/webm'
})

const log = file({
  name: 'test-output.log',
  step: 'verify:2',
  madeBy: 'check',
  kind: 'text',
  contentType: 'text/x-log'
})

const deploy = file({
  name: 'preview-deploy.log',
  step: 'ship',
  madeBy: 'program',
  kind: 'text',
  contentType: 'text/x-log'
})

describe('Run Files on the Run page', () => {
  test('groups files by Step, in the order each Step first kept one', () => {
    const view = runFilesView({ files: [deploy, before, video, after, log] }, { filter: 'all' })

    expect(
      view.state === 'files' && view.groups.map(group => [group.step, group.files.map(shown => shown.name)])
    ).toEqual([
      ['implement:1', ['timeline-before.png', 'timeline-after.png']],
      ['verify:2', ['test-run.webm', 'test-output.log']],
      ['ship', ['preview-deploy.log']]
    ])
  })

  test('tells the logs two tries of a check kept apart', () => {
    const tried = { name: 'test.log', step: 'verify:2', kind: 'text', madeBy: 'check' } as const

    const view = runFilesView(
      {
        files: [file({ ...tried, verificationAttempt: 1 }), file({ ...tried, id: 'rf_second', verificationAttempt: 2 })]
      },
      { filter: 'all' }
    )

    expect(view.state === 'files' && view.groups[0]?.files.map(shown => shown.label)).toEqual([
      'test.log, log, recorded by kitman, 1 KiB',
      'test.log, log, recorded by kitman, 1 KiB, try 2'
    ])
  })

  test("orders a Step's walkthrough by the order its captioned screenshots were kept", () => {
    const uncaptioned = file({ name: 'raw.png', createdAt: '2026-10-25T14:32:00.000Z' })
    const view = runFilesView({ files: [narrow, preview, after, uncaptioned, before] }, { filter: 'all' })

    expect(view.state === 'files' && view.groups[0]?.walkthrough.map(shown => shown.name)).toEqual([
      'timeline-before.png',
      'timeline-after.png',
      'timeline-after-390.png'
    ])
  })

  test('offers no walkthrough for a single captioned screenshot', () => {
    const view = runFilesView({ files: [before, preview] }, { filter: 'all' })

    expect(view.state === 'files' && view.groups[0]?.walkthrough).toEqual([])
  })

  test('counts each kind from the files it kept, leaving out refused and removed files, and still lists them', () => {
    const refused = file({ name: 'retry-flow.mp4', kind: 'video', status: 'refused', reason: 'quota', byteSize: 0 })

    const removed = file({
      name: 'env-check.png',
      status: 'removed',
      removedBy: 'Ana Ruiz',
      removedAt: '2026-10-25T14:58:00.000Z'
    })

    const view = runFilesView({ files: [before, after, preview, video, log, refused, removed] }, { filter: 'all' })

    expect(view.state === 'files' && view.chips.map(chip => [chip.label, chip.count])).toEqual([
      ['All', 5],
      ['Images', 2],
      ['Videos', 1],
      ['Previews', 1],
      ['Logs', 1],
      ['Other', 0]
    ])
    expect(view.state === 'files' && view.groups.flatMap(group => group.files.map(shown => shown.name))).toContain(
      'retry-flow.mp4'
    )
    expect(view.state === 'files' && view.removed.map(shown => shown.name)).toEqual(['env-check.png'])
  })

  test('shows only the files of the chosen kind', () => {
    const view = runFilesView({ files: [before, video, log, deploy] }, { filter: 'text' })

    expect(
      view.state === 'files' && view.groups.map(group => [group.step, group.files.map(shown => shown.name)])
    ).toEqual([
      ['verify:2', ['test-output.log']],
      ['ship', ['preview-deploy.log']]
    ])
  })

  test('shows only the files the chosen maker made', () => {
    const view = runFilesView({ files: [before, video, deploy] }, { filter: 'all', maker: 'check' })

    expect(view.state === 'files' && view.groups.map(group => group.files.map(shown => shown.name))).toEqual([
      ['test-run.webm']
    ])
  })

  test('sums what it kept, and says how many are still uploading', () => {
    const uploading = file({ name: 'retry-flow.mp4', kind: 'video', status: 'uploading', byteSize: 46 * 1024 * 1024 })

    expect(runFilesView({ files: [before, video, uploading] }, { filter: 'all' })).toMatchObject({
      summary: '2 files from 2 Steps · 2 KiB · 1 uploading'
    })
  })

  test('without access to the Run’s repositories, it shows only the count', () => {
    expect(runFilesView({ count: 9 }, { filter: 'all' })).toEqual({
      state: 'locked',
      title: 'This Run kept 9 files',
      detail:
        'Seeing them takes read access to the Run’s repository, the same access diffs and Transcripts take, because screenshots and logs can show source.'
    })
  })

  test('says what makes files and who can add them when there are none', () => {
    expect(runFilesView({ files: [] }, { filter: 'all' })).toMatchObject({
      state: 'empty',
      title: 'No files yet',
      detail:
        'Agents attach screenshots, recordings and previews as they work, and Kitman’s checks keep what they record. Files appear here as each Step adds them.'
    })
  })

  test("raises the Workspace's full storage once, with its numbers", () => {
    const refused = file({ name: 'retry-flow.mp4', kind: 'video', status: 'refused', reason: 'quota', byteSize: 0 })

    expect(runFilesView({ files: [before, refused] }, { filter: 'all', storage })).toMatchObject({
      quota: {
        title: '1 file wasn’t kept: Workspace storage is full',
        detail:
          'The Workspace uses 10 GiB of 10 GiB. Free space by shortening how long Run files are kept, or ask your Workspace admin.'
      }
    })
  })
})

describe('Run Files in the Step view', () => {
  const files = { files: [before, after, preview, video] }

  test("lists the Step's files and heads the section with their count", () => {
    const view = stepFilesView(files, { step: 'implement:1' })

    expect(view.aside).toBe('3')
    expect(view.state === 'files' && view.files.map(shown => shown.name)).toEqual([
      'timeline-before.png',
      'timeline-after.png',
      'timeline-preview.html'
    ])
  })

  test('heads the section with "1 uploading" while a file uploads', () => {
    const uploading = file({ name: 'retry-flow.mp4', kind: 'video', status: 'uploading' })

    expect(stepFilesView({ files: [uploading] }, { step: 'implement:1' }).aside).toBe('1 uploading')
    expect(stepFilesView({ files: [before, uploading] }, { step: 'implement:1' }).aside).toBe('1 · 1 uploading')
  })

  test("shows the attempt's own files, and the Step's files no attempt made", () => {
    const first = file({ name: 'attempt-1.png', stepAttemptId: 'sa_1' })
    const second = file({ name: 'attempt-2.png', stepAttemptId: 'sa_2' })
    const program = file({ name: 'program.log', madeBy: 'program', kind: 'text' })
    const view = stepFilesView({ files: [first, second, program] }, { step: 'implement:1', attemptId: 'sa_2' })

    expect(view.state === 'files' && view.files.map(shown => shown.name)).toEqual(['attempt-2.png', 'program.log'])
    expect(view.state === 'files' && view.otherAttempts).toBe(1)
  })

  test('without access, shows only the count and what access would show', () => {
    expect(stepFilesView({ count: 3 }, { step: 'implement:1' })).toEqual({
      state: 'locked',
      aside: 'Needs repository access',
      title: '3 files. Seeing them takes read access to the Run’s repository.'
    })
  })

  test('says when the Step kept no files', () => {
    expect(stepFilesView({ files: [video] }, { step: 'implement:1' })).toMatchObject({
      state: 'empty',
      aside: '0',
      title: 'This Step kept no files.'
    })
  })
})

describe('the state a file is in', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date(2026, 10, 14), toFake: ['Date'] })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  test('a kept file has no state line', () => {
    expect(fileState(before, {})).toEqual({ tone: 'kept' })
  })

  test('an uploading file shows no percentage', () => {
    expect(fileState(file({ name: 'retry-flow.mp4', status: 'uploading', byteSize: 46 * 1024 * 1024 }), {})).toEqual({
      tone: 'uploading',
      line: 'Uploading · 46 MiB',
      why: 'The agent is uploading it. It appears here once Kitman has checked it.'
    })
  })

  test('a file refused over quota shows its reason and the numbers', () => {
    expect(fileState(file({ name: 'retry-flow.mp4', status: 'refused', reason: 'quota' }), { storage })).toEqual({
      tone: 'not-kept',
      line: 'Not kept',
      why: 'Workspace storage is full: 10 GiB of 10 GiB used. Workspace admins can free space in Settings › Storage.'
    })
  })

  test('a file refused for another limit names the limit in the words Settings uses', () => {
    const refused = (reason: string, byteSize = 0) =>
      fileState(file({ name: 'big.webm', status: 'refused', reason, byteSize }), { storage }).why

    expect(refused('too_large', Math.round(2.4 * gib))).toBe('Over 2 GiB per file: 2.4 GiB.')
    expect(refused('too_many')).toBe('Over 200 files per Run.')
    expect(refused('type')).toBe(
      'Kitman keeps images, videos, HTML, text, logs, PDFs and archives as Run Files; structured data belongs in an Output or an artifact.'
    )
    expect(refused('name_taken')).toBe('The Step already kept a different file under this name.')
  })

  test('a refused file reads the numbers it was refused on, without the Workspace storage', () => {
    const refused = (reason: string, limit: number, actual: number) =>
      fileState(file({ name: 'big.webm', status: 'refused', reason, byteSize: actual, limit, actual }), {}).why

    expect(refused('too_large', 2 * gib, Math.round(2.4 * gib))).toBe('Over 2 GiB per file: 2.4 GiB.')
    expect(refused('too_many', 200, 201)).toBe('Over 200 files per Run: this would be file 201.')
    expect(refused('quota', 10 * gib, 10 * gib + 1024)).toBe(
      "Over the Workspace's 10 GiB in all: it would hold 10 GiB. Workspace admins can free space in Settings › Storage."
    )
  })

  test("a rejected file says Kitman deleted bytes that didn't match, or discarded an upload the Run outlived", () => {
    expect(fileState(file({ name: 'timeline-dark.png', status: 'rejected', reason: 'mismatch' }), {})).toEqual({
      tone: 'not-kept',
      line: 'Not kept',
      why: 'Its bytes didn’t match the size and digest the agent declared, so Kitman deleted them.'
    })
    expect(fileState(file({ name: 'late.png', status: 'rejected', reason: 'discarded' }), {}).why).toBe(
      'The Run settled before its upload finished, so Kitman discarded it.'
    )
  })

  test('a removed file says who removed it, when, and why', () => {
    const removed = file({
      name: 'env-check.png',
      status: 'removed',
      removedBy: 'Ana Ruiz',
      removedAt: new Date(2026, 9, 25, 14, 58).toISOString(),
      reason: 'Shows an API token.'
    })

    expect(fileState(removed, {})).toEqual({
      tone: 'gone',
      line: 'Removed by Ana Ruiz, Oct 25, 2:58 PM',
      exact: 'Oct 25, 2026, 2:58:00 PM',
      why: '“Shows an API token.”'
    })
    expect(fileState({ ...removed, status: 'removing' }, {}).line).toMatch(/^Removed by Ana Ruiz, /u)
  })

  test('a file removed in the last 7 days says how long ago', () => {
    const removed = file({
      name: 'env-check.png',
      status: 'removed',
      removedAt: new Date(2026, 10, 13, 21).toISOString()
    })

    expect(fileState(removed, {}).line).toBe('Removed by someone, 3h ago')
  })

  test('an expired file shows when it expired', () => {
    expect(
      fileState(
        file({
          name: 'session-1.log',
          status: 'expired',
          reason: 'retention',
          removedAt: new Date(2026, 9, 24, 9).toISOString()
        }),
        {}
      )
    ).toEqual({
      tone: 'gone',
      line: 'Expired Oct 24',
      exact: 'Oct 24, 2026, 9:00:00 AM',
      why: 'Removed with the Workspace’s retention for Run files.'
    })
  })

  test('a file expired to make room says so, while expiring and once expired', () => {
    const pruned = file({
      name: 'test.log',
      status: 'removing',
      reason: 'pruned',
      removedAt: new Date(2026, 9, 24, 9).toISOString()
    })

    const why =
      'Removed to make room for a newer file once the Workspace’s storage was full. The oldest files of settled Runs go first.'

    expect(fileState(pruned, {})).toEqual({ tone: 'gone', line: 'Expiring', why })
    expect(fileState({ ...pruned, status: 'expired' }, {})).toMatchObject({ line: 'Expired Oct 24', why })
  })
})

describe('what a live update announces', () => {
  test('names each file that started uploading, was kept, was not kept or was removed', () => {
    const uploading = file({ name: 'retry-flow.mp4', kind: 'video', status: 'uploading' })

    expect(
      fileAnnouncements(
        [uploading, before, after],
        [
          { ...uploading, status: 'available' },
          { ...before, status: 'removed', removedBy: 'Ana Ruiz' },
          after,
          { ...narrow, status: 'uploading' },
          { ...preview, status: 'refused', reason: 'quota' }
        ]
      )
    ).toEqual([
      'retry-flow.mp4 is kept.',
      'timeline-before.png was removed.',
      'timeline-after-390.png is uploading.',
      'timeline-preview.html wasn’t kept.'
    ])
  })
})

describe('which live events refresh the files', () => {
  test("a file's status change on the shown Run, and nothing else", () => {
    const changed = (type: string, data: Parameters<typeof isRunFileChange>[0]['data']) =>
      isRunFileChange({ type, data }, 'run_142')

    expect(
      changed(LiveEventTypes.RunFileChanged, {
        kind: 'run_file',
        runId: 'run_142',
        runFileId: 'rf_1',
        status: 'available'
      })
    ).toBe(true)
    expect(
      changed(LiveEventTypes.RunFileChanged, {
        kind: 'run_file',
        runId: 'run_9',
        runFileId: 'rf_1',
        status: 'available'
      })
    ).toBe(false)
    expect(changed(LiveEventTypes.RunStatusChanged, { runId: 'run_142' })).toBe(false)
  })
})

describe('KIT-355 Run Files filter chips', () => {
  test('hides or disables a kind it kept no file of', () => {
    const view = runFilesView({ files: [log, deploy] }, { filter: 'all' })

    expect(
      view.state === 'files' &&
        view.chips
          .filter(chip => chip.count === 0 && !('disabled' in chip && chip.disabled === true))
          .map(chip => chip.label)
    ).toEqual([])
  })
})
