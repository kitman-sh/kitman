import * as Schema from 'effect/Schema'

/**
 * What a Work Unit spends most of its time on, which decides the pool of a Runner's slots it takes:
 *
 * - `io` waits on something outside the machine, as an agent waits on its model's API.
 * - `compute` keeps the machine's cores and memory busy, as a test suite does.
 * - `exclusive` is `compute` whose result other compute would spoil, as a benchmark's: it runs with none beside it.
 */
export const ResourceClasses = ['io', 'compute', 'exclusive'] as const

export const ResourceClass = Schema.Literals(ResourceClasses)

export type ResourceClass = (typeof ResourceClass)['Type']

/** The pools a Runner's slots come in, each with a concurrency of its own. */
export const ResourcePools = ['io', 'compute'] as const

export const ResourcePool = Schema.Literals(ResourcePools)

export type ResourcePool = (typeof ResourcePool)['Type']

/** The pool whose slot work of a class takes: `exclusive` work takes a compute slot, and holds the others empty. */
export const resourcePool = (resourceClass: ResourceClass): ResourcePool => (resourceClass === 'io' ? 'io' : 'compute')

/** The classes whose work takes a slot of `pool`. */
export const poolClasses = (pool: ResourcePool): readonly ResourceClass[] =>
  ResourceClasses.filter(resourceClass => resourcePool(resourceClass) === pool)
