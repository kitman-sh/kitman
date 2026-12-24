import { describe, expect, test } from 'vitest'
import { awaitsPersonApproval } from './event-waits'

describe('awaitsPersonApproval', () => {
  const head = 'a'.repeat(40)

  test("asks a person for Conductor's and Release's wait on anyone's approval of the head", () => {
    expect(
      awaitsPersonApproval({
        eventType: 'change_request.approval',
        filterJson: { changeRequestId: 'cr-1', approved: true, head }
      })
    ).toBe(true)
  })

  test("asks nobody for a brief look for Kitman's own Review's approval, or a wait on another Event", () => {
    expect(
      awaitsPersonApproval({
        eventType: 'change_request.approval',
        filterJson: { changeRequestId: 'cr-1', approved: true, head, source: 'kitman' }
      })
    ).toBe(false)
    expect(
      awaitsPersonApproval({ eventType: 'change_request.pipeline', filterJson: { changeRequestId: 'cr-1', head } })
    ).toBe(false)
    expect(awaitsPersonApproval({ eventType: 'change_request.approval', filterJson: { approved: true } })).toBe(false)
  })
})
