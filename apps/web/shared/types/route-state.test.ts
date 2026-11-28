import { describe, expect, it } from 'vitest'
import { firstRouteQueryValue, readRouteEnum, readRouteNumber, readRouteString, writeRouteState } from './route-state'

describe('route-state helpers', () => {
  it('normalizes single and array query values', () => {
    expect(firstRouteQueryValue(['open', 'closed'])).toBe('open')
    expect(readRouteString({ view: ['board', 'list'] }, 'view')).toBe('board')
    expect(readRouteString({ view: '' }, 'view', 'fallback')).toBe('fallback')
  })

  it('reads bounded numbers with fallback behavior', () => {
    expect(readRouteNumber({ page: '3' }, 'page', 1, { min: 1 })).toBe(3)
    expect(readRouteNumber({ page: '0' }, 'page', 1, { min: 1 })).toBe(1)
    expect(readRouteNumber({ page: 'bad' }, 'page', 1)).toBe(1)
  })

  it('reads enums from an allow-list', () => {
    expect(readRouteEnum({ mode: 'graph' }, 'mode', ['list', 'graph'], 'list')).toBe('graph')
    expect(readRouteEnum({ mode: 'unknown' }, 'mode', ['list', 'graph'], 'list')).toBe('list')
  })

  it('writes only stable query values', () => {
    expect(writeRouteState({ page: 2, mode: 'graph', empty: '', missing: null })).toEqual({
      page: '2',
      mode: 'graph'
    })
  })
})
