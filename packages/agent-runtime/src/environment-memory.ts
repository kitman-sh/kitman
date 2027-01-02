import { budgetWithMemory, type ContainerResourceBudget, type VerificationBudget } from './resource-budget'
import { memoryKeptFree } from './runner-room'

const gib = 1024 ** 3

const leastGib = 2

const mostGib = (machineMemoryBytes: number) =>
  Math.max(leastGib, Math.floor((machineMemoryBytes - memoryKeptFree(machineMemoryBytes)) / gib))

/** The most memory a machine gives one Environment. */
export const mostEnvironmentMemoryMib = (machineMemoryBytes: number) => mostGib(machineMemoryBytes) * 1024

type MemoryToGive = { readonly expectedMemoryMib?: number | undefined; readonly machineMemoryBytes: number }

/** The whole GiB to give for a budget: undefined for what the budget says itself. */
const givenGib = (budgetBytes: number, { expectedMemoryMib = 0, machineMemoryBytes }: MemoryToGive) => {
  const ofBudget = Math.ceil(budgetBytes / gib)
  const given = Math.min(mostGib(machineMemoryBytes), Math.max(ofBudget, Math.ceil(expectedMemoryMib / 1024)))

  return given === ofBudget ? undefined : given
}

/**
 * `budget` for work in an Environment: with the memory the work is expected to need when that is more, in whole GiB, and
 * no more than its machine gives one.
 */
export const environmentBudget = (budget: VerificationBudget, memory: MemoryToGive): VerificationBudget => {
  const given = givenGib(budget.memoryMaxBytes, memory)

  return given === undefined ? budget : budgetWithMemory(budget, given * gib)
}

/** As `environmentBudget`, for an agent Step. */
export const stepEnvironmentBudget = <Budget extends Pick<ContainerResourceBudget, 'memoryBytes'>>(
  budget: Budget,
  memory: MemoryToGive
): Budget => {
  const given = givenGib(budget.memoryBytes, memory)

  return given === undefined ? budget : { ...budget, memoryBytes: given * gib }
}
