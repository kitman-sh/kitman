import { MissionProjectedStatus as Contract } from '@kitman/core'
import * as Schema from 'effect/Schema'
import { expect, test } from 'vitest'
import { MissionProjectedStatus } from './mission-status'

test("publishes the same schema as @kitman/core's contract", () => {
  expect(Schema.toJsonSchemaDocument(MissionProjectedStatus)).toEqual(Schema.toJsonSchemaDocument(Contract))
})
