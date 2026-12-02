import { availableParallelism } from 'node:os'

import { verificationCap, type RunnerSettings } from '@kitman/core'

/** Splits the cores between the Runner's concurrent attempts, so each does not size its thread pools to all of them. */
export const threadBudget = (cores: number, concurrency: number) => Math.max(2, Math.floor(cores / concurrency))

export const hostThreadBudget = (concurrency: number) => threadBudget(availableParallelism(), concurrency)

/** Threads for each check: none unless the settings cap Verifications below the concurrency, then the cores split by that cap. */
export const checkThreadBudget = (settings: Pick<RunnerSettings, 'concurrency' | 'verificationConcurrency'>) => {
  const cap = verificationCap(settings)

  return cap < settings.concurrency ? hostThreadBudget(cap) : undefined
}

export const threadBudgetVariables = [
  'GOMAXPROCS',
  'RAYON_NUM_THREADS',
  'UV_THREADPOOL_SIZE',
  'VITEST_MAX_WORKERS'
] as const

const threadBudgetNames: ReadonlySet<string> = new Set(threadBudgetVariables)

/** The thread budget variables for `budget`, or none when there is no budget and tools size their own pools. */
export const threadBudgetEnvironment = (budget: number | undefined): Readonly<Record<string, string>> =>
  budget === undefined ? {} : Object.fromEntries(threadBudgetVariables.map(name => [name, String(budget)]))

/** Why a Secret or variable named for a thread budget variable is refused, or undefined when none is. */
export const threadBudgetCollision = (kind: string, names: readonly string[]) => {
  const reserved = names.filter(name => threadBudgetNames.has(name))

  return reserved.length === 0
    ? undefined
    : `The ${kind} ${reserved.join(', ')} name a thread budget variable, which the Runner sets for every attempt; rename them.`
}
