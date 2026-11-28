import { describe, expect, test } from 'vitest'
import { formatKitmanDate, formatKitmanExactDate, kitmanTimestamp } from './date-format'

const now = new Date(2026, 10, 14, 12, 0, 0)

const hoursBefore = (hours: number) => new Date(now.getTime() - hours * 3_600_000)

describe('formatKitmanDate', () => {
  test('leaves out the current year', () => {
    expect(formatKitmanDate(new Date(2026, 5, 25, 12, 30), 'date', { now })).toBe('Jun 25')
    expect(formatKitmanDate(new Date(2026, 5, 25, 10, 19), 'dateTime', { now })).toBe('Jun 25, 10:19 AM')
  })

  test('names the year of a date from another year', () => {
    expect(formatKitmanDate(new Date(2025, 5, 25, 12, 30), 'date', { now })).toBe('Jun 25, 2025')
    expect(formatKitmanDate(new Date(2027, 0, 2, 9, 5), 'dateTime', { now })).toBe('Jan 2, 2027, 9:05 AM')
  })

  test('formats a time of day alone', () => {
    expect(formatKitmanDate(new Date(2025, 5, 25, 14, 7), 'time', { now })).toBe('2:07 PM')
  })

  test('says when a date is missing or invalid', () => {
    expect(formatKitmanDate(null)).toBe('Not recorded')
    expect(formatKitmanDate('')).toBe('Not recorded')
    expect(formatKitmanDate('not-a-date')).toBe('Invalid date')
  })
})

describe('formatKitmanExactDate', () => {
  test('gives the full date and time to the second, year included', () => {
    expect(formatKitmanExactDate(new Date(2026, 10, 14, 10, 46, 18))).toBe('Nov 14, 2026, 10:46:18 AM')
  })
})

describe('kitmanTimestamp', () => {
  test('shows an item from the last 7 days as relative time, with the exact time beside it', () => {
    const at = hoursBefore(2)

    expect(kitmanTimestamp(at, { now })).toEqual({
      label: '2h ago',
      exact: 'Nov 14, 2026, 10:00:00 AM',
      datetime: at.toISOString()
    })
  })

  test('counts seconds as just now, then minutes, hours and days', () => {
    expect(kitmanTimestamp(new Date(now.getTime() - 30_000), { now }).label).toBe('just now')
    expect(kitmanTimestamp(new Date(now.getTime() - 5 * 60_000), { now }).label).toBe('5m ago')
    expect(kitmanTimestamp(hoursBefore(23), { now }).label).toBe('23h ago')
    expect(kitmanTimestamp(hoursBefore(24), { now }).label).toBe('1d ago')
    expect(kitmanTimestamp(hoursBefore(6 * 24 + 23), { now }).label).toBe('6d ago')
  })

  test('shows the date of an item older than 7 days', () => {
    expect(kitmanTimestamp(hoursBefore(7 * 24), { now }).label).toBe('Nov 7, 12:00 PM')
    expect(kitmanTimestamp(new Date(2025, 10, 14, 9, 0), { now }).label).toBe('Nov 14, 2025, 9:00 AM')
  })

  test('counts a record stamped moments ahead of a lagging browser clock as just now', () => {
    expect(kitmanTimestamp(new Date(now.getTime() + 5_000), { now }).label).toBe('just now')
  })

  test('shows the date of a time still to come', () => {
    expect(kitmanTimestamp(new Date(now.getTime() + 3_600_000), { now }).label).toBe('Nov 14, 1:00 PM')
  })

  test('shows the date alone for a date-only timestamp older than 7 days', () => {
    expect(kitmanTimestamp(new Date(2026, 5, 25, 12, 30), { now, style: 'date' }).label).toBe('Jun 25')
  })

  test('says when a date is missing or invalid, with nothing to point at', () => {
    expect(kitmanTimestamp(undefined, { now })).toEqual({
      label: 'Not recorded',
      exact: undefined,
      datetime: undefined
    })
    expect(kitmanTimestamp('nope', { now })).toEqual({ label: 'Invalid date', exact: undefined, datetime: undefined })
  })
})
