import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { describe, expect, test, vi } from 'vitest'
import { ref } from 'vue'
import type { AuditSearchQueryInput } from '~/composables/use-audit-search'
import AuditLog from './AuditLog.vue'

type Session = { role: string | undefined; failed: boolean }

type Asked = { session: Session; searches: AuditSearchQueryInput[] }

const { session, searches } = vi.hoisted((): Asked => ({
  session: { role: 'member', failed: false },
  searches: []
}))

mockNuxtImport('useAuthSessionQuery', () => () => ({
  data: ref(session.role === undefined ? undefined : { workspaceRole: session.role }),
  isError: ref(session.failed)
}))

mockNuxtImport('useAuditSearchQuery', () => (input: AuditSearchQueryInput) => {
  searches.push(input)

  return {
    data: ref([]),
    isError: ref(false),
    isPending: ref(false),
    isSuccess: ref(true),
    hasNextPage: ref(false),
    isFetchingNextPage: ref(false),
    loadMoreError: ref(undefined)
  }
})

mockNuxtImport('useTeamDirectoryQuery', () => () => ({ data: ref([]) }))

mockNuxtImport('useWorkspacePeople', () => () => ref([]))

const note = 'What you did here'

/** What the page asks for, its filter options included, and what it shows. */
const opened = async (as: { readonly role?: string; readonly failed?: boolean }, query = '') => {
  session.role = as.role
  session.failed = as.failed ?? false
  searches.length = 0

  const wrapper = await mountSuspended(AuditLog, { route: `/settings/audit${query}` })

  return {
    text: wrapper.text(),
    asked: searches.map(({ mine, entityType, entityId }) => [mine.value, entityType.value, entityId.value])
  }
}

const taskQuery = '?entityType=task&entityId=task-1'

describe('Settings › Audit log', () => {
  test("shows a member a Task's whole history", async () => {
    const { text, asked } = await opened({ role: 'member' }, taskQuery)

    expect(asked).toEqual([
      [false, 'task', 'task-1'],
      [false, 'task', 'task-1']
    ])
    expect(text).not.toContain(note)
  })

  test('shows a member only what they did elsewhere, and says so', async () => {
    const { text, asked } = await opened({ role: 'member' })

    expect(asked).toEqual([
      [true, '', ''],
      [true, '', '']
    ])
    expect(text).toContain(note)
  })

  test("shows an admin everyone's", async () => {
    const { text, asked } = await opened({ role: 'admin' })

    expect(asked.map(([mine]) => mine)).toEqual([false, false])
    expect(text).not.toContain(note)
  })

  test('waits for the role, but not for one that failed to load', async () => {
    expect((await opened({})).asked[0]?.[0]).toBeUndefined()
    expect((await opened({ failed: true })).asked[0]?.[0]).toBe(true)
  })
})
