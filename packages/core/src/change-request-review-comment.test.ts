import { describe, expect, test } from 'vitest'
import { isSteerText, reviewCommentStatus, reviewNote } from './index'

const head = '0123456789abcdef0123456789abcdef01234567'

describe('reviewNote', () => {
  test('names each comment by file, side, lines and head commit, with its words, in one note', () => {
    const note = reviewNote({
      changeRequest: {
        title: 'KIT-142 Show given-up deliveries',
        url: 'https://gitlab.com/acme/app/-/merge_requests/482'
      },
      summary: 'Two things before this merges.',
      comments: [
        {
          id: 'comment-1',
          path: 'src/delivery.ts',
          side: 'head',
          startLine: 12,
          endLine: 14,
          headCommitSha: head,
          body: 'Retry with backoff here.\nThree tries is enough.'
        },
        {
          id: 'comment-2',
          path: 'src/old.ts',
          side: 'base',
          startLine: 3,
          endLine: 3,
          headCommitSha: head,
          body: 'Keep this check.'
        }
      ]
    })

    expect(note).toEqual([
      [
        'A person requested changes on the ChangeRequest "KIT-142 Show given-up deliveries" (https://gitlab.com/acme/app/-/merge_requests/482), in 2 comments.',
        '',
        'Two things before this merges.',
        '',
        'Fix each comment you agree with, and say why for each you do not. Each names the file, the lines and the head commit it was written on; the code may have moved since.',
        '',
        '1. src/delivery.ts, lines 12-14 of the new version, at 0123456 (comment comment-1)',
        '   Retry with backoff here.',
        '   Three tries is enough.',
        '',
        '2. src/old.ts, line 3 of the old version, at 0123456 (comment comment-2)',
        '   Keep this check.'
      ].join('\n')
    ])
  })

  test('leaves the summary out when the reviewer wrote none', () => {
    const note = reviewNote({
      changeRequest: { title: '!7', url: 'https://github.com/acme/app/pull/7' },
      comments: [
        { id: 'c', path: 'a.ts', side: 'head', startLine: 1, endLine: 1, headCommitSha: head, body: 'Rename.' }
      ]
    })

    expect(note[0]?.split('\n').slice(0, 3)).toEqual([
      'A person requested changes on the ChangeRequest "!7" (https://github.com/acme/app/pull/7), in 1 comment.',
      '',
      'Fix each comment you agree with, and say why for each you do not. Each names the file, the lines and the head commit it was written on; the code may have moved since.'
    ])
  })

  test('sends a review too long for one steer as numbered parts that each fit one, losing no words', () => {
    const long = (n: number) =>
      Array.from({ length: 80 }, (_, line) => `Comment ${n} line ${line} says more.`).join('\n')

    const comments = [1, 2, 3].map(n => ({
      id: `comment-${n}`,
      path: `src/file-${n}.ts`,
      side: 'head' as const,
      startLine: n,
      endLine: n,
      headCommitSha: head,
      body: long(n).slice(0, 4000)
    }))

    const parts = reviewNote({
      changeRequest: { title: 'KIT-9 Long', url: 'https://github.com/acme/app/pull/9' },
      summary: 'S'.repeat(4000),
      comments
    })

    expect(parts.length).toBeGreaterThan(2)
    expect(parts.every(isSteerText)).toBe(true)
    expect(parts[0]?.startsWith(`(Part 1 of ${parts.length} of this request for changes.)`)).toBe(true)

    const joined = parts.join('\n')

    for (const comment of comments)
      for (const line of comment.body.split('\n')) expect(joined).toContain(line.slice(0, 20))
    expect(joined).toContain('src/file-3.ts, line 3 of the new version')
  })
})

describe('reviewNote, from what a steer refuses', () => {
  const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u

  const noted = (body: string) => ({
    id: 'comment-1',
    path: 'src/a.ts',
    side: 'head' as const,
    startLine: 1,
    endLine: 1,
    headCommitSha: head,
    body
  })

  test('leaves out a title holding a URL with a query, keeping the ChangeRequest’s URL', () => {
    const [note] = reviewNote({
      changeRequest: {
        title: 'Fix the login redirect https://app.example.com/login?next=/home',
        url: 'https://gitlab.com/acme/app/-/merge_requests/482'
      },
      comments: [noted('Rename.')]
    })

    expect(note?.split('\n')[0]).toBe(
      'A person requested changes on the ChangeRequest at https://gitlab.com/acme/app/-/merge_requests/482, in 1 comment.'
    )
    expect(isSteerText(note ?? '')).toBe(true)
  })

  test('cuts a long line between words, never inside a word or a character', () => {
    const body = Array.from({ length: 584 }, (_, n) => `q${n}😀`).join(' ')

    const parts = reviewNote({
      changeRequest: { title: 'KIT-9', url: 'https://github.com/acme/app/pull/9' },
      summary: 'S'.repeat(3000),
      comments: [noted(body), noted(body)]
    })

    expect(parts.length).toBeGreaterThan(1)
    expect(parts.every(isSteerText)).toBe(true)
    expect(parts.some(part => loneSurrogate.test(part))).toBe(false)

    const words = parts.flatMap(part => part.split(/\s+/u).filter(word => word.startsWith('q') || word.endsWith('😀')))

    expect(words.filter(word => !/^q\d+😀$/u.test(word))).toEqual([])
    expect(body.length).toBeGreaterThan(3950)
    expect(words).toHaveLength(1168)
  })

  test('never splits a character when a block has no whitespace to cut at', () => {
    const parts = reviewNote({
      changeRequest: { title: 'KIT-9', url: 'https://github.com/acme/app/pull/9' },
      comments: [noted(`a${'😀'.repeat(1999)}`), noted(`a${'😀'.repeat(1999)}`)]
    })

    expect(parts.length).toBeGreaterThan(1)
    expect(parts.some(part => loneSurrogate.test(part))).toBe(false)
  })
})

describe('reviewCommentStatus', () => {
  const next = 'fedcba9876543210fedcba9876543210fedcba98'
  const comment = { headCommitSha: head }
  const delivered = { state: 'delivered', runId: 'run-1', pushed: [] } as const

  test('is not sent when its review asked for no changes', () => {
    expect(reviewCommentStatus({ comment })).toEqual({ state: 'not_sent' })
  })

  test('is queued, then sent, as its note reaches the Run', () => {
    expect(reviewCommentStatus({ comment, delivery: { state: 'queued', runId: 'run-1' } })).toEqual({
      state: 'queued',
      runId: 'run-1'
    })
    expect(reviewCommentStatus({ comment, delivery: delivered })).toEqual({ state: 'sent', runId: 'run-1' })
  })

  test('says when the Run the note went to has settled, so nothing more will be pushed for it', () => {
    expect(reviewCommentStatus({ comment, delivery: { ...delivered, settled: true } })).toEqual({
      state: 'sent',
      runId: 'run-1',
      settled: true
    })
  })

  test('says why a note was not delivered', () => {
    expect(reviewCommentStatus({ comment, delivery: { state: 'failed', reason: 'KIT-141 blocks it' } })).toEqual({
      state: 'not_delivered',
      reason: 'KIT-141 blocks it'
    })
  })

  test('stays sent, naming the first commit the reading Run pushed other than the one commented on', () => {
    expect(
      reviewCommentStatus({ comment, delivery: { ...delivered, pushed: [head.toUpperCase(), next, 'bbbbbbb'] } })
    ).toEqual({ state: 'sent', runId: 'run-1', pushed: next })
  })

  test('is resolved once a person resolves it, whatever its delivery', () => {
    expect(
      reviewCommentStatus({
        comment: { ...comment, resolvedAt: '2026-11-20T13:00:00.000Z' },
        delivery: { ...delivered, pushed: [next] }
      })
    ).toEqual({ state: 'resolved', runId: 'run-1', pushed: next })
  })
})
