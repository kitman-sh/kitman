import { movedDestination, publicSitePath } from '~~/shared/types/route-contract'

/** Runs before the sign-in check, which would otherwise ask for a sign-in at `/app/login`. */
export default defineNuxtRouteMiddleware(to => {
  const { baseURL } = useRuntimeConfig().app
  const path = publicSitePath(to.path, baseURL)

  // Temporary: a browser that kept this redirect would loop once the site has the root.
  if (path !== undefined)
    return navigateTo({ path, query: to.query, hash: to.hash }, { replace: true, redirectCode: 302 })

  const home = movedDestination(to.path, to.query)

  if (home) return navigateTo(home, { replace: true, redirectCode: 301 })
})
