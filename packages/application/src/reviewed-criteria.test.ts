import { describe, expect, it } from 'vitest'
import { reviewedCriteriaOf } from './oversight'

const criteria = ['Users can log out', 'Sessions expire']

const manifest = { id: 'build', reviewsScope: true }

const judged = (head: string) => ({ met: true, unmet: [], judged: { head, criteria } })

describe("runFactsOn's reviewedCriteria", () => {
  it("is the record's criteria when the review judged the head the Run delivered", () => {
    expect(reviewedCriteriaOf(manifest, { revision: 'abc', scope: judged('abc') })).toEqual(criteria)
  })

  it('is absent without reviewsScope, a scope, a judged record, or the delivered head', () => {
    const output = { revision: 'abc', scope: judged('abc') }

    for (const [declared, given] of [
      [{ id: 'hillclimb' }, output],
      [{ id: 'build', reviewsScope: false }, output],
      [manifest, { revision: 'abc' }],
      [manifest, { revision: 'abc', scope: { met: true, unmet: [] } }],
      [manifest, { revision: 'abc', scope: judged('older') }],
      [manifest, { scope: judged('abc') }],
      [manifest, { revision: 'abc', scope: { unmet: [], judged: { head: 'abc', criteria } } }],
      [manifest, { revision: 'abc', scope: { met: true, judged: { head: 'abc', criteria: [1] } } }],
      [manifest, undefined]
    ] as const)
      expect(reviewedCriteriaOf(declared, given)).toBeUndefined()
  })
})
