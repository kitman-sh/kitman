import { describe, expect, it } from '@effect/vitest'
import { DeployRef, deployStatusOf } from './deploy'
import { guard } from './schema'

describe('deployStatusOf', () => {
  it.each([
    ['deployed', 'deployed'],
    ['failed', 'failed'],
    ['rolled_back', 'rolled_back'],
    ['rollback_failed', 'rollback_failed'],
    ['Success', 'deployed'],
    [' succeeded ', 'deployed'],
    [undefined, 'deployed'],
    [null, 'deployed'],
    ['failure', 'failed'],
    ['cancelled', 'failed'],
    ['canceled', 'failed'],
    ['error', 'failed'],
    ['running', undefined],
    ['completed', undefined],
    ['', undefined],
    [true, undefined],
    [0, undefined]
  ] as const)('reads %j as %s', (status, expected) => {
    expect(deployStatusOf(status)).toBe(expected)
  })
})

describe('DeployRef', () => {
  it.each([
    ['v1.0.0', true],
    ['', false],
    [' \n', false]
  ])('takes %j: %s', (ref, taken) => {
    expect(guard(DeployRef)(ref)).toBe(taken)
  })
})
