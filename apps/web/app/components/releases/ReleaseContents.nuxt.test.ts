import { mountSuspended } from '@nuxt/test-utils/runtime'
import { describe, expect, test } from 'vitest'
import ReleaseContents from './ReleaseContents.vue'

const changeRequest = {
  id: 'cr-41',
  provider: 'gitlab' as const,
  number: '41',
  title: 'Sign in with passkeys',
  url: 'https://gitlab.com/acme/platform/-/merge_requests/41',
  sourceBranch: 'passkeys',
  targetBranch: 'main',
  mergeRevision: '41abcdef1234567',
  tasks: []
}

describe("a Release's contents", () => {
  test('say a ChangeRequest was reverted, and in which later Release', async () => {
    const wrapper = await mountSuspended(ReleaseContents, {
      props: {
        label: 'v1.1.0',
        changeRequests: [
          {
            ...changeRequest,
            reverted: {
              at: '2026-11-21T10:00:00.000Z',
              release: { id: 'release-v1.2.0', tag: 'v1.2.0', version: '1.2.0' }
            }
          },
          { ...changeRequest, id: 'cr-42', number: '42', title: 'Docs' }
        ]
      }
    })

    expect(wrapper.findAll('[data-reverted]').map(note => note.text())).toEqual(['reverted in v1.2.0'])
  })
})
