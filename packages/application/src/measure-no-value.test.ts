import { MeasureNoValue as CoreMeasureNoValue } from '@kitman/core'
import { MeasureNoValue } from '@kitman/tasks/domain'
import { expect, test } from 'vitest'

test('the tasks domain and core name the same reasons a measure has no value', () => {
  expect(MeasureNoValue.literals).toEqual(CoreMeasureNoValue.literals)
})
