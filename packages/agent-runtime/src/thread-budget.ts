import { availableParallelism } from 'node:os'

/** Splits the cores between the Runner's concurrent attempts, so each does not size its thread pools to all of them. */
export const threadBudget = (cores: number, concurrency: number) => Math.max(2, Math.floor(cores / concurrency))

export const hostThreadBudget = (concurrency: number) => threadBudget(availableParallelism(), concurrency)

export const threadBudgetVariables = [
  'GOMAXPROCS',
  'RAYON_NUM_THREADS',
  'UV_THREADPOOL_SIZE',
  'VITEST_MAX_WORKERS'
] as const

const threadBudgetNames: ReadonlySet<string> = new Set(threadBudgetVariables)

export const threadBudgetEnvironment = (budget: number): Readonly<Record<string, string>> =>
  Object.fromEntries(threadBudgetVariables.map(name => [name, String(budget)]))

/** Why a Secret or variable named for a thread budget variable is refused, or undefined when none is. */
export const threadBudgetCollision = (kind: string, names: readonly string[]) => {
  const reserved = names.filter(name => threadBudgetNames.has(name))

  return reserved.length === 0
    ? undefined
    : `The ${kind} ${reserved.join(', ')} name a thread budget variable, which the Runner sets for every attempt; rename them.`
}
