import { describe, expect, it } from '@effect/vitest'

import { threadBudget, threadBudgetEnvironment } from './thread-budget'

describe('threadBudget', () => {
  it('splits the cores evenly between the Runner’s slots', () => {
    expect(threadBudget(24, 8)).toBe(3)
    expect(threadBudget(25, 8)).toBe(3)
  })

  it('never gives an attempt fewer than two threads', () => {
    expect(threadBudget(4, 8)).toBe(2)
    expect(threadBudget(1, 1)).toBe(2)
  })

  it('sets each thread pool variable to the budget', () => {
    expect(threadBudgetEnvironment(3)).toEqual({
      GOMAXPROCS: '3',
      RAYON_NUM_THREADS: '3',
      UV_THREADPOOL_SIZE: '3',
      VITEST_MAX_WORKERS: '3'
    })
  })
})
