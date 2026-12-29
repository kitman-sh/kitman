import { describe, expect, it } from '@effect/vitest'
import { VmId } from './policy'
import { openSecretRefusals } from './secret-refusals'

const vm = VmId.make('ab'.repeat(16))

const refused = (name: string, reason: 'secret_refused' | 'secret_not_in_header' = 'secret_refused') => ({
  reason,
  reference: `secret://team/${name}`,
  host: 'api.example',
  port: 443,
  detail: 'why'
})

describe('the refusals Egress keeps of a VM', () => {
  it('has each once, with when it first and last happened', () => {
    const refusals = openSecretRefusals()
    expect(refusals.note(vm, refused('ONE'), 1)).toBe(true)
    expect(refusals.note(vm, refused('ONE'), 5)).toBe(false)
    expect(refusals.of(vm)).toEqual([{ ...refused('ONE'), firstAt: 1, lastAt: 5 }])
  })

  it('keeps the latest after any number with made-up references, and all of another reason', () => {
    const refusals = openSecretRefusals()
    refusals.note(vm, refused('REAL', 'secret_not_in_header'), 0)

    for (let made = 1; made <= 1000; made++) refusals.note(vm, refused(`MADE_UP_${made}`), made)

    expect(refusals.note(vm, refused('COPIED'), 1001)).toBe(true)
    const kept = refusals.of(vm).map(({ reference }) => reference)
    expect(kept).toHaveLength(201)
    expect(kept).toContain('secret://team/REAL')
    expect(kept.at(-1)).toBe('secret://team/COPIED')
    expect(kept).not.toContain('secret://team/MADE_UP_1')
  })
})
