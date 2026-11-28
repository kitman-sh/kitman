import { describe, expect, test } from 'vitest'
import { hasRouteQueryChanges, normalizeRouteQuery } from './route-query'

describe('route query helpers', () => {
  test('normalizeRouteQuery keeps only first scalar value and trims empty entries', () => {
    const normalized = normalizeRouteQuery({
      q: 'search',
      page: ['10', '20'],
      ignored: '',
      nested: ['ignored', undefined],
      blank: [null, 'x'],
      absent: undefined
    })

    expect(normalized).toEqual({ q: 'search', page: '10', nested: 'ignored' })
  })

  test('hasRouteQueryChanges detects no-op replacements with unchanged keys', () => {
    const currentQuery = { q: 'search', page: '2', extra: ['x'] }
    const nextQuery = { q: 'search', page: '2', extra: ['x'] }

    expect(hasRouteQueryChanges(currentQuery, nextQuery)).toBe(false)
  })

  test('hasRouteQueryChanges detects removed query keys', () => {
    const currentQuery = { q: 'search', page: '2', extra: ['x'] }
    const nextQuery = { q: 'search', page: '2' }

    expect(hasRouteQueryChanges(currentQuery, nextQuery)).toBe(true)
  })

  test('hasRouteQueryChanges detects meaningful query mutation', () => {
    const currentQuery = { q: 'search', page: '2' }
    const nextQuery = { q: 'search', page: '3' }

    expect(hasRouteQueryChanges(currentQuery, nextQuery)).toBe(true)
  })
})
