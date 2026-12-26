import { useAtomValue } from '@effect/atom-vue'
import { inboxCountsAtom } from '~/utils/inbox-atoms'
import { readValue, readView } from '~/utils/kitman-atoms'

/** How many items of the person's Inbox have something unread. */
export function useUnreadCount(workspaceId: () => string, userId: () => string) {
  const counts = useAtomValue(() => inboxCountsAtom(workspaceId())(userId()))

  return computed(() => readValue(readView(counts.value))?.unread ?? 0)
}
