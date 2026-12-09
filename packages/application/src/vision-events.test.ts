import { createId } from '@kitman/core'
import { MeasureId, VisionId } from '@kitman/tasks/domain'
import * as DateTime from 'effect/DateTime'
import { describe, expect, test } from 'vitest'
import { validateTriggerIngress } from './event.service'
import { measureMovedOf } from './vision-events'

const recorded = measureMovedOf({
  workspaceId: 'workspace-1',
  visionId: VisionId.make('vision-1'),
  measureId: MeasureId.make('measure-1'),
  valueId: 'value-1',
  previousValueId: 'value-0',
  computed: true,
  previous: 5,
  value: 2,
  target: 3,
  moved: 'toward',
  onTarget: true,
  recordedAt: DateTime.toDateUtc(DateTime.makeUnsafe('2026-12-01T00:00:00.000Z'))
})

const actor = { actorType: 'human', actorId: 'ada' } as const

describe('vision.measure_moved at Event ingress', () => {
  test('is taken from Kitman recording a value', () => {
    expect(
      validateTriggerIngress({
        ingress: { event: recorded },
        authorization: { workspaceId: 'workspace-1', trustedSource: true, canWrite: true }
      })
    ).toEqual(recorded)
  })

  test('is refused from anyone else, so a received one always means a value moved', () => {
    expect(() =>
      validateTriggerIngress({
        ingress: {
          event: {
            ...recorded,
            sourceKind: 'manual',
            source: { kind: 'manual', actor, requestId: createId(), requestIdempotencyKey: 'once' },
            auth: { mode: 'actor', actor }
          }
        },
        authorization: { workspaceId: 'workspace-1', canWrite: true, actor }
      })
    ).toThrow('Only Kitman records vision.measure_moved')
  })
})
