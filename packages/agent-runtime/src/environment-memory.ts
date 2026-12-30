import { budgetWithMemory, type VerificationBudget } from './resource-budget'
import { memoryKeptFree } from './runner-room'

const gib = 1024 ** 3

const leastGib = 2

const mostGib = (machineMemoryBytes: number) =>
  Math.max(leastGib, Math.floor((machineMemoryBytes - memoryKeptFree(machineMemoryBytes)) / gib))

/** The most memory a machine gives one Environment. */
export const mostEnvironmentMemoryMib = (machineMemoryBytes: number) => mostGib(machineMemoryBytes) * 1024

/**
 * `budget` for work in an Environment: with the memory the work is expected to need when that is more, in whole GiB, and
 * no more than its machine gives one.
 */
export const environmentBudget = (
  budget: VerificationBudget,
  {
    expectedMemoryMib = 0,
    machineMemoryBytes
  }: { readonly expectedMemoryMib?: number | undefined; readonly machineMemoryBytes: number }
): VerificationBudget => {
  const ofBudget = Math.ceil(budget.memoryMaxBytes / gib)
  const given = Math.min(mostGib(machineMemoryBytes), Math.max(ofBudget, Math.ceil(expectedMemoryMib / 1024)))

  return given === ofBudget ? budget : budgetWithMemory(budget, given * gib)
}
