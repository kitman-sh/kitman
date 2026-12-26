import type { Me } from '@kitman/core'
import { authIdentityChanged, authIdentityFor, type AuthIdentity } from '../utils/auth-identity'
import { useResolvedKitmanContext } from './use-team-context'

const workspaceCookieName = 'kitman:selected-live-workspace-id'

export function useAuthBoundary() {
  const queryClient = useQueryClient()
  const resolvedContext = useResolvedKitmanContext()
  const identity = useState<AuthIdentity | null>('kitman:auth-identity', () => null)
  const cleared = useState('kitman:auth-boundary-cleared', () => false)
  const isHttps = useRequestURL().protocol === 'https:'

  const workspaceCookie = useCookie<string | null>(workspaceCookieName, {
    default: () => null,
    sameSite: 'lax',
    secure: isHttps
  })

  function clear() {
    if (import.meta.client && !cleared.value) {
      queryClient.clear()
      workspaceCookie.value = null
      window.localStorage.removeItem(workspaceCookieName)
    }

    cleared.value = true
    identity.value = null
    resolvedContext.value = {
      status: 'degraded',
      workspaceId: null,
      generation: resolvedContext.value.generation + 1
    }
  }

  function observe(me: Me) {
    const next = authIdentityFor(me)
    const changed = authIdentityChanged(identity.value, next)

    if (changed) clear()
    else cleared.value = false

    identity.value = changed ? null : next

    return changed
  }

  return { identity, clear, observe }
}
