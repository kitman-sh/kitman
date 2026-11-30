import { movedDestination } from '~~/shared/types/route-contract'

export default defineNuxtRouteMiddleware(to => {
  const home = movedDestination(to.path, to.query)

  if (home) return navigateTo(home, { replace: true, redirectCode: 301 })
})
