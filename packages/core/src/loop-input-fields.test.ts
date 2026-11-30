import * as Schema from 'effect/Schema'
import { describe, expect, test } from 'vitest'
import { loopInputFields } from './loop-input-fields'
import * as RuntimeType from './runtime-type'

const jsonSchemaOf = (schema: Schema.Top) => {
  const document = Schema.toJsonSchemaDocument(schema)

  return RuntimeType.toJsonObject({ ...document.schema, $defs: document.definitions })
}

describe('loopInputFields', () => {
  test('lists each field with its description, type, whether it is required and its default', () => {
    const Scope = Schema.Struct({ kind: Schema.String }).annotate({ identifier: 'Scope' })

    const input = Schema.Struct({
      tag: Schema.optional(Schema.String).annotate({ description: 'The tag to release.' }),
      words: Schema.String.annotate({ description: 'What to build.' }),
      rounds: Schema.optionalKey(Schema.Int).annotate({ description: 'Review rounds.', default: 3 }),
      trigger: Schema.optional(Schema.Literals(['merge', 'manual'])).annotate({ description: 'When it releases.' }),
      scope: Schema.optional(Scope).annotate({ description: 'What it ships.' }),
      files: Schema.optional(Schema.Array(Schema.String)),
      plain: Schema.Boolean
    })

    expect(loopInputFields(jsonSchemaOf(input))).toEqual([
      { name: 'tag', description: 'The tag to release.', type: 'string', required: false },
      { name: 'words', description: 'What to build.', type: 'string', required: true },
      { name: 'rounds', description: 'Review rounds.', type: 'integer', required: false, default: 3 },
      { name: 'trigger', description: 'When it releases.', type: '"merge" | "manual"', required: false },
      { name: 'scope', description: 'What it ships.', type: 'object', required: false },
      { name: 'files', type: 'string[]', required: false },
      { name: 'plain', type: 'boolean', required: true }
    ])
  })

  test('reads a field described on a named schema, and an Input behind a $ref', () => {
    const Approval = Schema.Struct({ id: Schema.String }).annotate({ identifier: 'Approval' })
    const input = Schema.Struct({ review: Approval.annotate({ description: 'The approval.' }) })

    expect(loopInputFields(jsonSchemaOf(input.annotate({ identifier: 'Input' })))).toEqual([
      { name: 'review', description: 'The approval.', type: 'object', required: true }
    ])
  })
})
