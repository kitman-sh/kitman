import * as RuntimeType from '@kitman/core/runtime-type'
import { firstRouteQueryValue } from '~~/shared/types/route-state'
import type { RouteQueryRecord } from '~~/shared/types/route-state'

type UnknownQuery = Readonly<RouteQueryRecord>

export function normalizeRouteQuery(query: UnknownQuery) {
  const next: Record<string, string> = {}

  for (const [key, rawValue] of Object.entries(query)) {
    const value = firstRouteQueryValue(rawValue)

    if (RuntimeType.isString(value) && value !== '') {
      next[key] = value
    }
  }

  return next
}

export function hasRouteQueryChanges(currentQuery: UnknownQuery, nextQuery: UnknownQuery): boolean {
  const current = normalizeRouteQuery(currentQuery)
  const next = normalizeRouteQuery(nextQuery)
  const keys = new Set([...Object.keys(current), ...Object.keys(next)])

  for (const key of keys) {
    const currentValue = current[key] ?? ''
    const nextValue = next[key] ?? ''

    if (currentValue !== nextValue) return true
  }

  return false
}
