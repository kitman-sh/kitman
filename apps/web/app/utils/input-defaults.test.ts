import type { LoopInputDefaults } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import {
  inputDefaultEntryItems,
  inputDefaultFormChange,
  inputDefaultFormFields,
  inputDefaultStartsWords
} from './input-defaults'

const settings: LoopInputDefaults = {
  loop: 'release',
  layer: 'project',
  projectId: 'project-1',
  resolved: true,
  inputSchema: {
    type: 'object',
    properties: {
      prerelease: { type: 'string', description: 'The prerelease identifier, such as rc.' },
      rounds: { type: 'integer', description: 'Review rounds.' },
      autoFix: { type: 'boolean' }
    }
  },
  fields: [],
  when: [{ name: 'milestone-done', event: 'milestone.done' }],
  defaults: [
    {
      values: { rounds: 5 },
      off: false,
      problems: [],
      inherited: [
        { field: 'rounds', value: 3, layer: 'workspace' },
        { field: 'prerelease', value: 'beta', layer: 'team' }
      ]
    },
    {
      when: 'milestone-done',
      values: { prerelease: 'RC!' },
      off: true,
      starts: { on: false, why: 'it is off here; it is off for the Workspace' },
      problems: [{ field: 'prerelease', problem: 'must match pattern' }],
      inherited: [
        { field: 'autoFix', value: true, layer: 'kit' },
        { field: 'rounds', value: 5, layer: 'project' }
      ]
    }
  ]
}

describe('Input Default form', () => {
  test("shows each field's description, this layer's value and the value it inherits with its layer", () => {
    const [loopWide, clause] = settings.defaults

    expect(loopWide === undefined ? [] : inputDefaultFormFields(settings, loopWide)).toEqual([
      {
        name: 'prerelease',
        type: 'text',
        required: false,
        description: 'The prerelease identifier, such as rc.',
        value: '',
        inherited: 'Inherits beta from its Team'
      },
      {
        name: 'rounds',
        type: 'number',
        required: false,
        description: 'Review rounds.',
        value: '5',
        inherited: 'Inherits 3 from the Workspace'
      },
      { name: 'autoFix', type: 'boolean', required: false, value: '' }
    ])
    expect(clause === undefined ? [] : inputDefaultFormFields(settings, clause)).toEqual([
      expect.objectContaining({ name: 'prerelease', value: 'RC!', problem: 'must match pattern' }),
      expect.objectContaining({
        name: 'rounds',
        value: '',
        inherited: "Inherits 5 from this layer's default for every Run"
      }),
      expect.objectContaining({ name: 'autoFix', inherited: "Inherits true from the Kit's values" })
    ])
  })

  test('saves the fields it fills, and unsets those this layer set and the form left empty', () => {
    const [loopWide] = settings.defaults

    if (loopWide === undefined) throw new Error('no entry')

    const fields = inputDefaultFormFields(settings, loopWide).map(field =>
      field.name === 'prerelease'
        ? { ...field, value: 'rc' }
        : field.name === 'rounds'
          ? { ...field, value: '' }
          : field
    )

    expect(inputDefaultFormChange(loopWide, fields)).toEqual({
      ok: true,
      values: { prerelease: 'rc' },
      unset: ['rounds']
    })
  })

  test('names each entry, marking one turned off and one the Input schema refuses', () => {
    expect(inputDefaultEntryItems(settings)).toEqual([
      { label: 'Every Run', value: '0' },
      { label: 'When milestone-done starts it (off here) (invalid)', value: '1' }
    ])
  })

  test('says whether a When Clause starts Runs here, and what stops it', () => {
    const [loopWide, clause] = settings.defaults

    expect(loopWide === undefined ? 'none' : inputDefaultStartsWords(loopWide)).toBeUndefined()
    expect(clause === undefined ? '' : inputDefaultStartsWords(clause)).toBe(
      'milestone-done starts no Runs here: it is off here; it is off for the Workspace'
    )
  })
})
