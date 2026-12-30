import { describe, expect, test } from '@effect/vitest'
import { environmentBudget, mostEnvironmentMemoryMib } from './environment-memory'
import { verificationBudget } from './resource-budget'

const gib = 1024 ** 3

const machineMemoryBytes = 32 * gib

/** 0.8 of the machine's memory over two Verifications: 12.8 GiB each. */
const budget = verificationBudget({ cores: 8, totalMemoryBytes: machineMemoryBytes, computeConcurrency: 2 })

const memoryGib = (expectedMemoryMib: number | undefined, machine = machineMemoryBytes, given = budget) =>
  Math.ceil(environmentBudget(given, { expectedMemoryMib, machineMemoryBytes: machine }).memoryMaxBytes / gib)

describe('the memory of an Environment', () => {
  test('is its budget when that is larger than the expected memory, or none is known', () => {
    expect(environmentBudget(budget, { expectedMemoryMib: 4 * 1024, machineMemoryBytes })).toEqual(budget)
    expect(environmentBudget(budget, { expectedMemoryMib: undefined, machineMemoryBytes })).toEqual(budget)
    expect(memoryGib(4 * 1024)).toBe(13)
  })

  test('is the expected memory when that is larger, in whole GiB, with limits inside it to match', () => {
    expect(environmentBudget(budget, { expectedMemoryMib: 19.2 * 1024, machineMemoryBytes })).toEqual({
      ...budget,
      memoryMaxBytes: 20 * gib,
      memoryHighBytes: 17 * gib,
      nodeMaxOldSpaceMb: 13_056,
      containerMemoryBytes: 20 * gib
    })
  })

  test("is never more than the machine's memory less what is kept free of it", () => {
    expect(memoryGib(64 * 1024)).toBe(28)
    expect(mostEnvironmentMemoryMib(machineMemoryBytes)).toBe(28 * 1024)

    const alone = verificationBudget({ cores: 4, totalMemoryBytes: 8 * gib, computeConcurrency: 1 })
    expect(memoryGib(undefined, 8 * gib, alone)).toBe(6)
  })
})
