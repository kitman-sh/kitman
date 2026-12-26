import { describe, expect, it } from 'vitest'
import { runBy, status } from './legal'

describe('what only the owner can say', () => {
  it('leaves out who runs it until there is a name', () => {
    expect(runBy({})).toBe('')
    expect(runBy({ address: 'Somewhere 1' })).toBe('')
  })

  it('names who runs it, with the address once there is one', () => {
    expect(runBy({ name: 'Example Ltd' })).toBe('Kitman is run by Example Ltd.')
    expect(runBy({ name: 'Example Ltd', address: 'Somewhere 1' })).toBe('Kitman is run by Example Ltd, Somewhere 1.')
  })

  it('calls a page a draft until the owner approves it', () => {
    expect(status({})).toContain('draft')
    expect(status({ approvedOn: '1 January 2027' })).toBe('In force since 1 January 2027.')
  })
})
