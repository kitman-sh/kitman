import { describe, expect, test } from 'vitest'
import { canCreateLabel, labelsChange } from './labels'

const bug = { id: 'label-bug', name: 'Bug', color: '#eb5757' }

const ux = { id: 'label-ux', name: 'UX', color: '#26b5ce' }

describe('Labels', () => {
  test('a change of Labels is the ones added and the ones taken off', () => {
    expect(labelsChange([bug], [ux])).toEqual({ add: ['label-ux'], remove: ['label-bug'] })
    expect(labelsChange([bug], [bug, ux])).toEqual({ add: ['label-ux'], remove: [] })
    expect(labelsChange([bug], [bug])).toEqual({ add: [], remove: [] })
  })

  test('offers to make a Label for a typed name no Label has, in any case', () => {
    expect(canCreateLabel([bug], 'Docs')).toBe(true)
    expect(canCreateLabel([bug], ' bug ')).toBe(false)
    expect(canCreateLabel([bug], '   ')).toBe(false)
  })
})
