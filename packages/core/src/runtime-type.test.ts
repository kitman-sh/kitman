import { describe, expect, it } from 'vitest'
import * as RuntimeType from './runtime-type'

type CyclicJsonInput = {
  self?: CyclicJsonInput
}

describe('runtime type boundary predicates', () => {
  it.each([
    ['text', 'string'],
    [0, 'number'],
    [Number.NaN, 'number'],
    [Number.POSITIVE_INFINITY, 'number'],
    [false, 'boolean'],
    [1n, 'bigint'],
    [Symbol('value'), 'symbol'],
    [undefined, 'undefined'],
    [() => undefined, 'function'],
    [null, 'object'],
    [{}, 'object'],
    [[], 'object']
  ] as const)('classifies %s as %s', (value, expected) => {
    expect(RuntimeType.kindOf(value)).toBe(expected)
  })

  it('normalizes structured objects into strict JSON values', () => {
    const capturedAt = new Date('2026-08-12T00:00:00.000Z')
    const input = { nested: { active: true }, values: [1, 'two'], capturedAt, optional: undefined }

    const parsed = RuntimeType.toJsonObject(input)

    expect(parsed).toEqual({
      nested: { active: true },
      values: [1, 'two'],
      capturedAt: '2026-08-12T00:00:00.000Z'
    })
    expect(parsed).not.toBe(input)
    expect(parsed.nested).not.toBe(input.nested)
    expect(JSON.parse(JSON.stringify(parsed))).toEqual(parsed)
  })

  it('normalizes dates without invoking overridden instance methods', () => {
    let invoked = false
    const input = new Date('2026-08-12T00:00:00.000Z')
    input.toISOString = () => {
      invoked = true

      return 'tampered'
    }

    expect(RuntimeType.toJsonValue(input)).toBe('2026-08-12T00:00:00.000Z')
    expect(invoked).toBe(false)
  })

  it.each([1n, Symbol('value'), () => undefined, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects unsupported structured values',
    value => {
      expect(() => RuntimeType.toJsonValue(value)).toThrow('Value is not JSON data')
    }
  )

  it('rejects dangerous object keys without changing object prototypes', () => {
    const input = JSON.parse('{"__proto__":{"admin":true},"safe":true}')

    expect(() => RuntimeType.toJsonValue(input)).toThrow('Unsafe JSON object key: __proto__')
    expect(Object.hasOwn(Object.prototype, 'admin')).toBe(false)
  })

  it('rejects cycles with a boundary error', () => {
    const input: CyclicJsonInput = {}
    input.self = input

    expect(() => RuntimeType.toJsonValue(input)).toThrow('JSON data must not contain cycles')
  })

  it('rejects accessors without invoking them', () => {
    let invoked = false

    const input = Object.defineProperty({}, 'secret', {
      enumerable: true,
      get: () => {
        invoked = true

        return 'leaked'
      }
    })

    expect(() => RuntimeType.toJsonValue(input)).toThrow('JSON object properties must be data properties')
    expect(invoked).toBe(false)
  })

  it('rejects sparse arrays that JSON would silently fill with null', () => {
    // A hole, unlike Array.from({ length: 1 }), which fills its slot with undefined.
    const input: RuntimeType.JsonValue[] = []
    input.length = 1

    expect(() => RuntimeType.toJsonValue(input)).toThrow('JSON arrays must not contain sparse slots')
  })

  it('rejects array accessors without invoking them', () => {
    let invoked = false
    const input: string[] = []
    Object.defineProperty(input, '0', {
      enumerable: true,
      get: () => {
        invoked = true

        return 'leaked'
      }
    })
    input.length = 1

    expect(() => RuntimeType.toJsonValue(input)).toThrow('JSON array entries must be data properties')
    expect(invoked).toBe(false)
  })

  it('rejects enumerable array properties that JSON would silently omit', () => {
    const input = Object.assign(['value'], { metadata: 'omitted' })

    expect(() => RuntimeType.toJsonValue(input)).toThrow('JSON arrays must not contain named properties')
  })

  it('requires an object at object boundaries', () => {
    expect(() => RuntimeType.toJsonObject([])).toThrow('Value is not a JSON object')
  })
})
