import { describe, expect, it } from 'vitest'
import * as Schema from 'effect/Schema'
import { LoopIntent } from './kit-declarations'

describe('LoopIntent', () => {
  const accepts = Schema.is(LoopIntent)

  it('accepts task, or a non-blank goal with a list of strings', () => {
    expect(accepts('task')).toBe(true)
    expect(accepts({ goal: 'Ship the release', doneWhen: ['Deployed'] })).toBe(true)
  })

  it('refuses a blank goal and a list that is not strings', () => {
    expect(accepts({ goal: '', doneWhen: [] })).toBe(false)
    expect(accepts({ goal: '  ', doneWhen: [] })).toBe(false)
    expect(accepts({ goal: 'Ship it', doneWhen: 'Deployed' })).toBe(false)
    expect(accepts({ goal: 'Ship it', doneWhen: [1] })).toBe(false)
  })
})
