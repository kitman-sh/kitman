import * as RuntimeType from '@kitman/core/runtime-type'
import type { DbValue } from '../infra/db'

const RequiredDbMethods = ['delete', 'execute', 'insert', 'select', 'transaction', 'update'] as const

function assertDbValue<ValueType>(value: ValueType): asserts value is ValueType & DbValue {
  if (!RuntimeType.isObject(value) || value === null) throw new TypeError('Test database must be an object')

  for (const method of RequiredDbMethods) {
    if (!(method in value)) throw new TypeError(`Test database is missing ${method}`)
  }
}

export function testDbValue<ValueType>(value: ValueType): ValueType & DbValue {
  assertDbValue(value)

  return value
}
