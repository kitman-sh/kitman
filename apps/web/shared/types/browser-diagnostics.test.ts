import { describe, expect, it } from 'vitest'
import { isExpectedNavigationAbort } from './browser-diagnostics'

describe('isExpectedNavigationAbort', () => {
  it('accepts cancelled optional context enrichment during navigation', () => {
    expect(
      isExpectedNavigationAbort(
        'http://127.0.0.1:3011/v1/workspaces/workspace-1/memories?status=accepted',
        'net::ERR_ABORTED'
      )
    ).toBe(true)
    expect(
      isExpectedNavigationAbort(
        'http://127.0.0.1:3011/v1/tasks/task-1/context-packs/latest?mode=implementation',
        'net::ERR_ABORTED'
      )
    ).toBe(true)
    expect(isExpectedNavigationAbort('http://127.0.0.1:3011/v1/teams/team-1', 'net::ERR_ABORTED')).toBe(true)
  })

  it('keeps unrelated API aborts visible to diagnostics', () => {
    expect(isExpectedNavigationAbort('http://127.0.0.1:3011/v1/workspaces/workspace-1/inbox', 'net::ERR_ABORTED')).toBe(
      false
    )
    expect(
      isExpectedNavigationAbort('http://127.0.0.1:3011/v1/workspaces/workspace-1/memories', 'net::ERR_FAILED')
    ).toBe(false)
  })
})
