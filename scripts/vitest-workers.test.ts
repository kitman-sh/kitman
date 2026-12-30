import { describe, expect, it } from 'vitest'
import { workersToStart } from './vitest-workers'

describe('the workers a Vitest run starts', () => {
  const vitest = ['bun', 'vitest', 'run', '--shard=2/14']

  it('are more than the processors, as tests wait, and at most 8', () => {
    expect([1, 2, 4, 24].map(processors => workersToStart(vitest, undefined, processors))).toEqual([2, 3, 6, 8])
  })

  it('are as many as VITEST_MAX_WORKERS says, when that is a number', () => {
    expect(['2', '12', '', 'many'].map(asked => workersToStart(vitest, asked, 4))).toEqual([2, 12, 6, 6])
  })

  it('are left to a command that says how many, as the variable would win over it', () => {
    for (const flag of [['--maxWorkers=1'], ['--maxWorkers', '1'], ['--max-workers=1'], ['--max-workers', '1']])
      expect(workersToStart([...vitest, ...flag], undefined, 4)).toBeUndefined()
  })
})
