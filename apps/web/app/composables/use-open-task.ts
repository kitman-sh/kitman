import { normalizeRouteQuery } from '~/utils/route-query'

/** The Task open in the list's pane; below 1024px a Task opens as its own page instead. */
export const useOpenTaskKey = () => {
  const route = useRoute()

  const wide = useWideLayout()

  return computed(() => (wide.value ? normalizeRouteQuery(route.query).task : undefined))
}
