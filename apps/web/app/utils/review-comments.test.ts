import { describe, expect, test } from 'vitest'
import { diffView } from './change-request-diff'
import { anchorFor, awaitingAgent, commentStatusLabel, isOutdated } from './review-comments'

const head = '0123456789abcdef0123456789abcdef01234567'

const next = 'fedcba9876543210fedcba9876543210fedcba98'

const fileWith = (patch: string) => {
  const [file] = diffView({ files: [{ path: 'src/intake.ts', status: 'modified', patch, patchState: 'shown' }] }).files

  if (file === undefined) throw new Error('a file expected')

  return file
}

const before = fileWith('@@ -10,4 +10,4 @@\n keep\n-old\n+new\n+added\n tail')

describe('anchorFor', () => {
  test('anchors a selection to the file, the side it was made on, its lines in order and the head read', () => {
    const anchor = anchorFor(before, { start: 12, end: 11, side: 'additions' }, head)

    expect(anchor).toMatchObject({
      path: 'src/intake.ts',
      side: 'head',
      startLine: 11,
      endLine: 12,
      headCommitSha: head
    })
    expect(anchor?.linesDigest).toMatch(/^[a-z0-9]+$/u)
  })

  test('anchors a selection of deleted lines to the old version', () => {
    expect(anchorFor(before, { start: 11, end: 11, side: 'deletions' }, head)).toMatchObject({
      side: 'base',
      startLine: 11,
      endLine: 11
    })
  })

  test('anchors nothing across both sides', () => {
    expect(anchorFor(before, { start: 11, end: 12, side: 'deletions', endSide: 'additions' }, head)).toBeUndefined()
  })
})

describe('isOutdated', () => {
  const anchor = anchorFor(before, { start: 11, end: 12, side: 'additions' }, head)

  if (anchor === undefined) throw new Error('an anchor expected')

  test('is not outdated at the head it was written on', () => {
    expect(isOutdated(anchor, before, head)).toBe(false)
  })

  test('is not outdated at a new head that left its lines alone', () => {
    expect(isOutdated(anchor, fileWith('@@ -10,4 +10,4 @@\n keep\n-old\n+new\n+added\n changed tail'), next)).toBe(
      false
    )
  })

  test('is outdated once a new head changed its lines, or the file left the diff', () => {
    expect(isOutdated(anchor, fileWith('@@ -10,4 +10,4 @@\n keep\n-old\n+newer\n+added\n tail'), next)).toBe(true)
    expect(isOutdated(anchor, undefined, next)).toBe(true)
  })
})

describe('commentStatusLabel', () => {
  test('says Sent, Addressed in the commit or Resolved', () => {
    expect(commentStatusLabel({ state: 'sent', runId: 'run-1' }, false)).toBe('Sent')
    expect(commentStatusLabel({ state: 'sent', runId: 'run-1', pushed: next }, true)).toBe('Addressed in fedcba9')
    expect(commentStatusLabel({ state: 'resolved', pushed: next }, true)).toBe('Resolved')
    expect(commentStatusLabel({ state: 'queued' }, false)).toBe('Queued for the agent')
    expect(commentStatusLabel({ state: 'not_delivered', reason: 'No Run wrote it' }, false)).toBe('Not delivered')
    expect(commentStatusLabel({ state: 'not_sent' }, true)).toBe('Comment')
  })

  test('keeps a comment Sent when the Run’s push left its lines as they were, or before the Run pushed', () => {
    expect(commentStatusLabel({ state: 'sent', runId: 'run-1', pushed: next }, false)).toBe('Sent')
    expect(commentStatusLabel({ state: 'sent', runId: 'run-1' }, true)).toBe('Sent')
  })
})

describe('awaitingAgent', () => {
  test('waits on a queued note, and on a sent one until its Run pushes or settles', () => {
    expect(awaitingAgent({ state: 'queued' })).toBe(true)
    expect(awaitingAgent({ state: 'sent', runId: 'run-1' })).toBe(true)
    expect(awaitingAgent({ state: 'sent', runId: 'run-1', pushed: 'abcdef0' })).toBe(false)
    expect(awaitingAgent({ state: 'sent', runId: 'run-1', settled: true })).toBe(false)
    expect(awaitingAgent({ state: 'not_delivered' })).toBe(false)
  })
})
