import type { BetterAuthPlugin } from 'better-auth'

/**
 * The Better Auth routes Kitman serves. The library mounts every route of every plugin, and Kitman's own rules, such as
 * who sees a private Team, do not hold there, so a route is reached over HTTP only once it is named here. Calls to
 * `auth.api` inside the API are not affected.
 */
const servedRoutes = new Set([
  // Signing in and out, and the page a sign-in that failed lands on.
  '/sign-in/social',
  '/callback/github',
  '/callback/gitlab',
  '/sign-in/email',
  '/sign-up/email',
  '/sign-out',
  '/error',
  // A person's own account and sessions.
  '/update-user',
  '/change-password',
  '/revoke-other-sessions',
  '/delete-user',
  '/profile/avatar-sources',
  '/profile/avatar-from-source',
  // A Workspace's people.
  '/organization/list-members',
  '/organization/invite-member',
  '/organization/list-invitations',
  '/organization/cancel-invitation',
  '/organization/update-member-role',
  '/organization/remove-member',
  '/organization/leave',
  // The CLI's login, and what its discovery documents name.
  '/oauth2/authorize',
  '/oauth2/consent',
  '/oauth2/token',
  '/oauth2/revoke',
  '/oauth2/userinfo',
  '/jwks',
  // The Kitman MCP server's calls.
  '/capability/execute'
])

export const servesAuthRoute = (path: string) => servedRoutes.has(path)

/** Answers 404 for every Better Auth route that is not served, under any spelling of its path. */
export const onlyServedRoutes = {
  id: 'kitman-served-routes',
  onRequest: (request, { baseURL }) => {
    const path = new URL(request.url).pathname
    const base = new URL(baseURL).pathname

    return Promise.resolve(
      path.startsWith(`${base}/`) && servesAuthRoute(path.slice(base.length))
        ? undefined
        : { response: new Response('Not Found', { status: 404 }) }
    )
  }
} satisfies BetterAuthPlugin
