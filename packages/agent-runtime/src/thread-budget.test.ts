import { describe, expect, it } from '@effect/vitest'

import {
  checkThreadBudget,
  cpuQuota,
  effectiveCores,
  runnerVerificationCap,
  threadBudget,
  threadBudgetEnvironment
} from './thread-budget'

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

  it('sets no variable without a budget, so tools size their own pools', () => {
    expect(threadBudgetEnvironment(undefined)).toEqual({})
  })

  it('caps Verifications at one per 3 cores at the default, and gives each check the cores split by that cap', () => {
    const unset = { concurrency: 16, verificationConcurrency: 32 }

    expect(runnerVerificationCap(unset, 24)).toBe(8)
    expect(checkThreadBudget(unset, 24)).toBe(3)
    expect(runnerVerificationCap(unset, 8)).toBe(3)
    expect(runnerVerificationCap(unset, 4)).toBe(2)
    expect(runnerVerificationCap(unset, 1)).toBe(1)
  })

  it('keeps a verification concurrency a person set, and gives no budget when nothing is capped below the concurrency', () => {
    expect(runnerVerificationCap({ concurrency: 16, verificationConcurrency: 12 }, 24)).toBe(12)
    expect(checkThreadBudget({ concurrency: 16, verificationConcurrency: 2 }, 24)).toBe(12)
    expect(checkThreadBudget({ concurrency: 16, verificationConcurrency: 16 }, 24)).toBeUndefined()
    expect(checkThreadBudget({ concurrency: 4, verificationConcurrency: 32 }, 64)).toBeUndefined()
  })
})

describe('effectiveCores', () => {
  it('reads a cgroup CPU quota, and none for max or no file', () => {
    expect(cpuQuota('400000 100000\n')).toBe(4)
    expect(cpuQuota('150000 100000')).toBe(1.5)
    expect(cpuQuota('max 100000')).toBeUndefined()
    expect(cpuQuota(undefined)).toBeUndefined()
  })

  it('lowers the cores the affinity allows to a container’s CPU limit, rounded up', () => {
    expect(effectiveCores(64, '400000 100000')).toBe(4)
    expect(effectiveCores(64, '150000 100000')).toBe(2)
    expect(effectiveCores(8, '1600000 100000')).toBe(8)
    expect(effectiveCores(24, 'max 100000')).toBe(24)
    expect(effectiveCores(24, undefined)).toBe(24)
  })
})
