import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { TeamDetail } from '@kitman-sh/sdk/effect'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { describe, expect, test } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import TeamMembers from './TeamMembers.vue'

const ada = { id: 'user-ada', name: 'Ada', email: 'ada@example.test' }

const grace = { id: 'user-grace', name: 'Grace', email: 'grace@example.test' }

const team: TeamDetail = {
  id: 'team-1',
  key: 'KIT',
  name: 'Kitman',
  visibility: 'workspace',
  memberCount: 1,
  isMember: true,
  states: [],
  defaultStateId: 'state-1',
  milestoneMapping: {},
  members: [ada],
  nonMembers: [],
  triageRotation: { memberIds: [] }
}

const membershipNote = async (change: Partial<TeamDetail>) => {
  const registry = AtomRegistry.make({
    initialValues: [
      [kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', async () => new Response('{}')))]
    ]
  })

  const wrapper = await mountSuspended(TeamMembers, {
    props: { workspaceId: 'ws-1', team: { ...team, ...change } },
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  return wrapper.get('[data-membership-note]').text()
}

describe('Team Members', () => {
  test('says an open Team is open to the Workspace, and that a removed member can join again', async () => {
    expect(await membershipNote({})).toBe(
      'Anyone in this Workspace can join Kitman, and everyone has. A removed member can join again.'
    )
    expect(await membershipNote({ nonMembers: [grace] })).toBe(
      'Anyone in this Workspace can join Kitman from the Teams page, or be added here.'
    )
  })

  test('says only members add people to a private Team', async () => {
    expect(await membershipNote({ visibility: 'private' })).toBe(
      'Only members see Kitman and add people to it. Everyone in this Workspace is a member.'
    )
    expect(await membershipNote({ visibility: 'private', nonMembers: [grace] })).toBe(
      'Only members see Kitman and add people to it.'
    )
  })
})
