import { describe, expect, it } from '@effect/vitest'
import type { CommitHistory, ComparedChange } from '@kitman/core'
import { journalEntryBytes } from '@kitman/core'
import { comparisonOf } from './comparison'

const sha = (n: number) => n.toString(16).padStart(40, '0')

const change = (n: number, title = `Change ${n}`): ComparedChange => ({
  id: `cr-${n}`,
  number: String(n),
  title,
  url: `https://forge.example/mr/${n}`,
  mergedAt: '2026-11-23T00:00:00.000Z',
  tasks: [{ id: `task-${n}`, key: `KIT-${n}`, title: `Task ${n}`, outcome: 'feature' }]
})

/** Two commits off `ahead`'s first-parent line, as a merge commit's branch brings. */
const branchCommits = [sha(3000), sha(3001)]

const history = (ahead: readonly string[], behind: readonly string[] = []): CommitHistory => ({
  base: sha(1000),
  head: sha(2000),
  mergeBase: sha(1000),
  ahead: { commits: [...ahead, ...branchCommits], firstParent: ahead },
  behind: { commits: behind, firstParent: behind }
})

describe('a comparison from two revisions’ histories', () => {
  it('lists the ChangeRequests its first-parent commits merged as, newest first, and counts the rest unlinked', () => {
    const comparison = comparisonOf(
      history([sha(5), sha(4), sha(3), sha(2)], [sha(9)]),
      new Map([
        [sha(5), [change(5)]],
        [sha(3), [change(3)]],
        [sha(9), [change(9)]]
      ])
    )

    expect(comparison).toEqual({
      base: sha(1000),
      head: sha(2000),
      mergeBase: sha(1000),
      ahead: { commits: 6, changeRequests: [change(5), change(3)], unlinked: 2 },
      behind: { commits: 1, changeRequests: [change(9)], unlinked: 0 }
    })
  })

  it('lists nothing and counts it unlinked for a push no ChangeRequest merged as', () => {
    expect(comparisonOf(history([sha(7)]), new Map()).ahead).toEqual({ commits: 3, changeRequests: [], unlinked: 1 })
  })

  it('leaves out a commit Kitman knows but the Run may not show, without counting it unlinked', () => {
    expect(comparisonOf(history([sha(7), sha(6)]), new Map([[sha(7), ['hidden' as const]]])).ahead).toEqual({
      commits: 4,
      changeRequests: [],
      unlinked: 1
    })
  })

  it('stops both lists at the bound, shares it between them, and keeps every count whole', () => {
    const ahead = Array.from({ length: 50 }, (_, index) => sha(index + 1))
    const behind = Array.from({ length: 50 }, (_, index) => sha(index + 101))
    const long = 'x'.repeat(400)
    const mergedAs = new Map([...ahead, ...behind].map((commit, index) => [commit, [change(index, long)]] as const))

    const comparison = comparisonOf(history(ahead, behind), mergedAs, 8_000)

    expect(comparison.truncated).toBe(true)
    expect(journalEntryBytes(comparison)).toBeLessThanOrEqual(8_000)
    expect(comparison.ahead.changeRequests.length).toBeGreaterThan(0)
    expect(comparison.behind.changeRequests.length).toBeGreaterThan(0)
    expect(comparison.ahead.changeRequests).toEqual(
      ahead.slice(0, comparison.ahead.changeRequests.length).map((_, index) => change(index, long))
    )
    expect(comparison.ahead).toMatchObject({ commits: 52, unlinked: 0 })
    expect(comparison.behind).toMatchObject({ commits: 50, unlinked: 0 })
  })

  it('lists the commit messages the Runner read, after the ChangeRequests, truncating no ChangeRequest list for fewer', () => {
    const read = history([sha(7)])
    const messages = ['feat: one', 'fix: two', 'chore: three']
    const comparison = comparisonOf({ ...read, ahead: { ...read.ahead, messages } }, new Map())

    expect(comparison.ahead.messages).toEqual(messages)
    expect(comparison.behind.messages).toBeUndefined()
    expect(comparison.truncated).toBeUndefined()

    const fewer = comparisonOf({ ...read, ahead: { ...read.ahead, messages: messages.slice(0, 2) } }, new Map())

    expect(fewer.ahead.messages).toHaveLength(2)
    expect(fewer.truncated).toBeUndefined()
  })

  it('stops the commit messages at the bound before the ChangeRequests', () => {
    const read = history([sha(7)])
    const messages = Array.from({ length: 3 }, (_, index) => `${index}`.repeat(300))

    const comparison = comparisonOf(
      { ...read, ahead: { ...read.ahead, messages } },
      new Map([[sha(7), [change(7)]]]),
      1_000
    )

    expect(comparison.ahead.changeRequests).toEqual([change(7)])
    expect(comparison.ahead.messages?.length).toBeLessThan(3)
    expect(comparison.truncated).toBeUndefined()
    expect(journalEntryBytes(comparison)).toBeLessThanOrEqual(1_000)
  })

  it('lists each ChangeRequest that merged as one commit, as one fast-forwarded onto another merges', () => {
    const comparison = comparisonOf(history([sha(7), sha(6)]), new Map([[sha(7), [change(8), 'hidden', change(7)]]]))

    expect(comparison.ahead).toEqual({ commits: 4, changeRequests: [change(8), change(7)], unlinked: 1 })
  })

  it('lists a ChangeRequest that merged as a commit off the first-parent line, as one a merge brought in', () => {
    const comparison = comparisonOf(history([sha(7)]), new Map([[branchCommits[1] ?? '', [change(3001)]]]))

    expect(comparison.ahead).toEqual({ commits: 3, changeRequests: [change(3001)], unlinked: 1 })
  })
})
