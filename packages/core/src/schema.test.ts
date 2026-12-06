import * as Schema from 'effect/Schema'
import { describe, expect, test } from 'vitest'
import { guard, hoistDefinitions, isDateTime, Numeric, standard, standardResponse, withNullableEnums } from './schema'

const Item = Schema.Struct({ name: Schema.String, note: Schema.optionalKey(Schema.String) })

describe('schema helpers', () => {
  test('hoists embedded definitions so each ref still names the definition its schema meant', () => {
    const json = (items: string) => ({
      $defs: { Json: { anyOf: [{ type: items }, { type: 'array', items: { $ref: '#/$defs/Json' } }] } },
      $ref: '#/$defs/Json'
    })

    const { value, definitions } = hoistDefinitions(
      { a: json('string'), b: json('number'), c: json('string') },
      '#/components/schemas/'
    )

    expect(value).toEqual({
      a: { $ref: '#/components/schemas/Json' },
      b: { $ref: '#/components/schemas/Json_1' },
      c: { $ref: '#/components/schemas/Json' }
    })
    expect(definitions).toEqual({
      Json: { anyOf: [{ type: 'string' }, { type: 'array', items: { $ref: '#/components/schemas/Json' } }] },
      Json_1: { anyOf: [{ type: 'number' }, { type: 'array', items: { $ref: '#/components/schemas/Json_1' } }] }
    })
  })

  test('lists null in each enum whose type allows null, as Elysia leaves it out when it folds the union', () => {
    expect(
      withNullableEnums({
        properties: {
          stored: { type: ['string', 'null'], enum: ['on', 'off'] },
          chosen: { type: 'string', enum: ['on', 'off'] },
          listed: { type: ['string', 'null'], enum: ['on', null] }
        }
      })
    ).toEqual({
      properties: {
        stored: { type: ['string', 'null'], enum: ['on', 'off', null] },
        chosen: { type: 'string', enum: ['on', 'off'] },
        listed: { type: ['string', 'null'], enum: ['on', null] }
      }
    })
  })

  test('guard closes objects and reads an undefined optional property as left out, as TypeBox did', () => {
    expect(guard(Item)({ name: 'a' })).toBe(true)
    expect(guard(Item)({ name: 'a', note: undefined })).toBe(true)
    expect(guard(Item)({ name: undefined })).toBe(false)
    expect(guard(Item)({ name: 'a', extra: 1 })).toBe(false)
  })

  test('standard strips unmodelled properties and retries without undefined ones', () => {
    const validate = standard(Item)['~standard'].validate

    expect(validate({ name: 'a', extra: 1 })).toEqual({ value: { name: 'a' } })
    expect(validate({ name: 'a', note: undefined })).toEqual({ value: { name: 'a' } })
    expect(validate({ note: 'b' })).toHaveProperty('issues')
  })

  test('standard and standardResponse report every issue of a failing value', () => {
    const Pair = Schema.Struct({ name: Schema.String, count: Schema.Finite })

    expect(standard(Pair)['~standard'].validate({ name: 1, count: 'two' })).toMatchObject({
      issues: [{ path: ['name'] }, { path: ['count'] }]
    })
    expect(standardResponse(Pair)['~standard'].validate({ name: 1, count: 'two' })).toMatchObject({
      issues: [{ path: ['name'] }, { path: ['count'] }]
    })
    expect(standardResponse(Pair)['~standard'].validate({ name: 'a', count: 2, extra: 3 })).toEqual({
      value: { name: 'a', count: 2 }
    })
  })

  test('Numeric reads a number or a numeric string', () => {
    expect(Schema.decodeSync(Numeric)('5')).toBe(5)
    expect(Schema.decodeSync(Numeric)(5)).toBe(5)
    expect(guard(Numeric)('five')).toBe(false)
  })

  test('isDateTime holds only for RFC 3339 date-times with a zone', () => {
    const DateTime = Schema.String.check(isDateTime)

    expect(guard(DateTime)('2026-02-28T23:59:59Z')).toBe(true)
    expect(guard(DateTime)('2026-02-29T00:00:00Z')).toBe(false)
    expect(guard(DateTime)('2026-01-01T00:00:00')).toBe(false)
  })
})
