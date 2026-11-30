import { describe, expect, test } from 'vitest'
import { launchFormFields, launchFormInput } from './run-launch-form'

const schema = {
  type: 'object',
  properties: {
    name: { type: 'string', description: 'Who to greet' },
    napSeconds: { type: 'number' },
    loud: { type: 'boolean' },
    tags: { type: 'array', items: { type: 'string' } }
  },
  required: ['name']
}

describe('launchFormFields', () => {
  test('makes a field per Loop Input property, pre-filled with what was inferred', () => {
    expect(launchFormFields(schema, { name: 'Ada', tags: ['x'] })).toEqual([
      { name: 'name', type: 'text', required: true, description: 'Who to greet', value: 'Ada' },
      { name: 'napSeconds', type: 'number', required: false, value: '' },
      { name: 'loud', type: 'boolean', required: false, value: '' },
      { name: 'tags', type: 'json', required: false, value: '["x"]' }
    ])
  })

  test("gives a field the description its Loop declares, even on a named schema's definition", () => {
    const named = {
      $ref: '#/$defs/Input',
      $defs: {
        Input: {
          type: 'object',
          properties: { review: { $ref: '#/$defs/Approval_1' } },
          required: []
        },
        Approval_1: { type: 'object', properties: {}, description: 'The approval of the change' }
      }
    }

    expect(launchFormFields(named, {})).toEqual([
      { name: 'review', type: 'json', required: false, description: 'The approval of the change', value: '' }
    ])
  })
})

describe('launchFormInput', () => {
  test('turns filled fields back into Loop Input and leaves empty ones out', () => {
    expect(
      launchFormInput([
        { name: 'name', type: 'text', required: true, value: 'Ada' },
        { name: 'napSeconds', type: 'number', required: false, value: '3' },
        { name: 'loud', type: 'boolean', required: false, value: 'true' },
        { name: 'tags', type: 'json', required: false, value: '["x"]' },
        { name: 'empty', type: 'text', required: false, value: '' }
      ])
    ).toEqual({ ok: true, input: { name: 'Ada', napSeconds: 3, loud: true, tags: ['x'] } })
  })

  test('names a field whose value does not parse', () => {
    expect(launchFormInput([{ name: 'tags', type: 'json', required: false, value: '[' }])).toEqual({
      ok: false,
      field: 'tags'
    })
  })
})
