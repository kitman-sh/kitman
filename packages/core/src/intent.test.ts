import * as Schema from 'effect/Schema'
import { describe, expect, it } from 'vitest'
import { RunIntentAmend } from './intent'

describe('RunIntentAmend', () => {
  it("takes the id of a constraint a Run's repository gave it", () => {
    const id = 'repository:01a1d996-660d-76a1-a7d8-fc6aae42bb54'

    for (const amendment of [
      { kind: 'edit_constraint', id, constraint: 'Keep the public API unchanged' },
      { kind: 'remove_constraint', id }
    ])
      expect(Schema.decodeUnknownSync(RunIntentAmend)(amendment)).toEqual(amendment)
  })
})
