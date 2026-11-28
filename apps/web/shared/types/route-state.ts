import * as RuntimeType from '@kitman/core/runtime-type'

export type RouteQueryValue = string | null | Array<string | null | undefined> | undefined

export type RouteQueryRecord = Record<string, RouteQueryValue>

export function firstRouteQueryValue(value: RouteQueryValue) {
  return Array.isArray(value) ? value[0] : value
}

export function readRouteString(query: RouteQueryRecord, key: string, fallback = '') {
  const value = firstRouteQueryValue(query[key])

  return value === null || value === undefined || value === '' ? fallback : value
}

export function readRouteNumber(
  query: RouteQueryRecord,
  key: string,
  fallback: number,
  options: { min?: number; max?: number } = {}
) {
  const value = Number(firstRouteQueryValue(query[key]))

  if (!Number.isFinite(value)) {
    return fallback
  }

  if (options.min !== undefined && value < options.min) {
    return fallback
  }

  if (options.max !== undefined && value > options.max) {
    return fallback
  }

  return value
}

export function readRouteEnum<const T extends string>(
  query: RouteQueryRecord,
  key: string,
  allowed: readonly T[],
  fallback: T
) {
  const value = firstRouteQueryValue(query[key])

  return RuntimeType.isOneOf(allowed, value) ? value : fallback
}

export function writeRouteState(state: Record<string, string | number | null | undefined>) {
  return Object.fromEntries(
    Object.entries(state)
      .filter(([, value]) => value !== null && value !== undefined && value !== '')
      .map(([key, value]) => [key, String(value)])
  )
}
