import { expect, test } from 'vitest'
import { poolClasses, ResourceClasses, resourcePool } from './resource-class'

test('exclusive work shares the compute pool, so io work is never held for it', () => {
  expect(ResourceClasses.map(resourceClass => [resourceClass, resourcePool(resourceClass)])).toEqual([
    ['io', 'io'],
    ['compute', 'compute'],
    ['exclusive', 'compute']
  ])
  expect(poolClasses('io')).toEqual(['io'])
  expect(poolClasses('compute')).toEqual(['compute', 'exclusive'])
})
