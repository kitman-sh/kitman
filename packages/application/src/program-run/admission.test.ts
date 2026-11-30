import { describe, expect, it } from '@effect/vitest'
import { worksOnRepository } from './admission'

/** What Build declares, which a Loop calling it carries in `capabilities`. */
const buildCapabilities = ['agent_work', 'verify', 'change_request', 'merge_change_request']

describe('Whether a Loop works on a repository', () => {
  it('leaves out the Loops a read-checkout Loop calls, as Firewatch calls Build: an Event with no Team admits it', () => {
    const firewatch = {
      checkout: 'read',
      capabilities: ['agent_work', 'ask', 'create_tasks', ...buildCapabilities],
      ownCapabilities: ['agent_work', 'ask', 'create_tasks']
    }

    expect(worksOnRepository(firewatch)).toBe(false)
  })

  it('counts what a Loop asks for itself, and all it declares when it names no capabilities of its own', () => {
    expect(worksOnRepository({ checkout: 'read', capabilities: buildCapabilities, ownCapabilities: ['verify'] })).toBe(
      true
    )
    expect(worksOnRepository({ checkout: 'none', capabilities: buildCapabilities })).toBe(true)
    expect(worksOnRepository({ checkout: 'write', capabilities: [], ownCapabilities: [] })).toBe(true)
    expect(worksOnRepository({ checkout: 'read', capabilities: ['run_command'] })).toBe(true)
  })
})
