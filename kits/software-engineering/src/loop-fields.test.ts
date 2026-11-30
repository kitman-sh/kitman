import { loopInputFields } from '@kitman/core/loop-input-fields'
import { loopManifest } from '@kitman-sh/sdk/loop'
import { describe, expect, it } from 'bun:test'
import * as Effect from 'effect/Effect'
import kit from '../kitman.config'

const shipped = kit.loops

describe('shipped Loop fields', () => {
  it('every Input and Output field of every shipped Loop has a description in its JSON Schema', async () => {
    const undescribed: string[] = []

    for (const loop of shipped) {
      const manifest = await Effect.runPromise(loopManifest(loop))

      for (const side of ['input', 'output'] as const)
        for (const field of loopInputFields(manifest[side]))
          if (field.description === undefined) undescribed.push(`${loop.id} ${side} ${field.name}`)
    }

    expect(undescribed).toEqual([])
  })

  it('every When Clause of every shipped Loop has a name', async () => {
    for (const loop of shipped)
      for (const clause of (await Effect.runPromise(loopManifest(loop))).when)
        expect(clause.name, `${loop.id} ${clause.event}`).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/)
  })
})
