import type { NetworkHostRefusal } from '@kitman/core'
import { describe, expect, it } from '@effect/vitest'
import { refusedHostLine, refusedHostsSummary } from './refusal'

const refused = (count: number, reason: NetworkHostRefusal = 'not_allowed') =>
  Array.from({ length: count }, (_, nth) => ({ host: `host-${nth}.example`, reason }))

describe('refusedHostsSummary', () => {
  it('gives a host refused alone for its reason the line it has in the whole output', () => {
    const hosts = [...refused(1, 'blocked_by_team'), ...refused(1)]

    expect(refusedHostsSummary([])).toEqual([])
    expect(refusedHostsSummary(hosts)).toEqual([...refused(1), ...refused(1, 'blocked_by_team')].map(refusedHostLine))
  })

  it('names the others refused for the same reason after the first, and counts those it has no room for', () => {
    const [first] = refused(1).map(refusedHostLine)

    expect(refusedHostsSummary(refused(3))).toEqual([
      `${first} Refused for the same reason: host-1.example, host-2.example.`
    ])
    expect(refusedHostsSummary(refused(100))).toEqual([
      `${first} Refused for the same reason: host-1.example, host-2.example, host-3.example, host-4.example, host-5.example, host-6.example, host-7.example, 92 more.`
    ])
  })

  it('only counts the others when the next name is too long', () => {
    const long = `${'a'.repeat(60)}.`.repeat(4)
    const hosts = [...refused(1), { host: `${long}example`, reason: 'not_allowed' as const }]

    expect(refusedHostsSummary(hosts)).toEqual([expect.stringMatching(/Refused for the same reason: 1 more\.$/u)])
  })
})
