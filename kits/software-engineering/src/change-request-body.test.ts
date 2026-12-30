import { describe, expect, it } from 'bun:test'
import { notVerifiedSection } from './change-request-body'

describe('notVerifiedSection', () => {
  it('lists a new test its rerun failed once, as failed (KIT-1659)', () => {
    const section = notVerifiedSection({
      revision: 'head',
      tree: 'tree-head',
      passed: true,
      checks: [
        {
          name: 'repro',
          command: 'bun run repro',
          status: 'passed',
          preExisting: false,
          durationMs: 10,
          evidenceId: 'evidence-repro',
          newNotRun: ['totals.test.ts > counts later', 'totals.test.ts > counts tax'],
          skippedRerun: { failedTests: ['totals.test.ts > counts tax'] }
        }
      ]
    })

    expect(section?.split('\n').filter(line => line.startsWith('- '))).toEqual([
      '- repro: `totals.test.ts > counts later` is new and was skipped',
      '- repro: `totals.test.ts > counts tax` was skipped on the first run and failed on the rerun'
    ])
  })
})
