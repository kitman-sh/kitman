import { describe, expect, it } from 'vitest'
import { jobLogTail } from './job-log'

const at = '2026-12-30T02:19:26.8506826Z'

describe('the end of a failed job log', () => {
  it('ends where the failed step did, without colours and line times', () => {
    const log = [
      `${at} \u001B[31m FAIL \u001B[39m src/a.test.ts > adds`,
      `${at} ##[error]Process completed with exit code 1.`,
      `${at} Post job cleanup.`,
      `${at} [command]/usr/bin/git version`.repeat(200)
    ].join('\n')

    expect(jobLogTail(log)).toBe(' FAIL  src/a.test.ts > adds\n##[error]Process completed with exit code 1.')
  })

  it('is the end of any other log, at most as long as asked, with no credential', () => {
    const log = `${'x'.repeat(9_000)}\ntoken glpat-abcdefghijklmnopqrst\nFAIL src/a.test.ts`

    expect(jobLogTail(log)).toHaveLength(4_000)
    expect(jobLogTail(log, 6_000)).toHaveLength(6_000)
    expect(jobLogTail(log).endsWith('FAIL src/a.test.ts')).toBe(true)
    expect(jobLogTail(log)).not.toContain('glpat-abcdefghijklmnopqrst')
  })
})
