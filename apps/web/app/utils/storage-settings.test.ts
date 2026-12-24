import { describe, expect, test } from 'vitest'
import {
  isFull,
  meterLabel,
  meterParts,
  parseRetention,
  retentionEffect,
  savedMessage,
  usedPercent
} from './storage-settings'

const gib = 1024 ** 3

const storage = {
  usedBytes: 6.2 * gib,
  quotaBytes: 10 * gib,
  byPurpose: { runFile: 4.4 * gib, taskAsset: 1.4 * gib, checkpoint: 0.4 * gib },
  limits: { fileBytes: 2 * gib, filesPerRun: 200 },
  runFileRetentionDays: 90
}

describe('Settings › Storage', () => {
  test("the meter's text equivalent states what is used and the quota", () => {
    expect(meterLabel(storage)).toBe('6.2 GiB of 10 GiB used')
    expect(meterLabel({ ...storage, usedBytes: 0 })).toBe('0 B of 10 GiB used')
  })

  test('the meter splits usage into Run files, Task files and checkpoints, each with its exact size', () => {
    expect(meterParts(storage).map(part => [part.label, part.size, part.percent])).toEqual([
      ['Run files', '4.4 GiB', 44],
      ['Task files', '1.4 GiB', 14],
      ['Agent session checkpoints', '409.6 MiB', 4]
    ])
  })

  test('without a quota it states what is used, is never full, and splits the meter by what is used', () => {
    const unlimited = { ...storage, quotaBytes: null }

    expect(meterLabel(unlimited)).toBe('6.2 GiB used')
    expect(usedPercent(unlimited)).toBeUndefined()
    expect(isFull({ ...unlimited, usedBytes: 100 * gib })).toBe(false)
    expect(meterParts(unlimited).map(part => part.percent)).toEqual([71, 23, 6])
  })

  test('saving retention says how many files it will expire', () => {
    expect(savedMessage({ runFileRetentionDays: 30, willExpire: 12 })).toBe(
      'Saved. 12 files will expire within the hour.'
    )
    expect(savedMessage({ runFileRetentionDays: 30, willExpire: 1 })).toBe('Saved. 1 file will expire within the hour.')
    expect(savedMessage({ runFileRetentionDays: 30, willExpire: 0 })).toBe('Saved. No files expire now.')
    expect(savedMessage({ runFileRetentionDays: null, willExpire: 0 })).toBe(
      'Saved. Run files are kept as long as their Run.'
    )
  })

  test('says what a change does before it is saved', () => {
    expect(retentionEffect({ days: 30 })).toBe(
      'Saving expires the files of Runs that settled more than 30 days ago, and frees their space.'
    )
    expect(retentionEffect({ days: 1 })).toBe(
      'Saving expires the files of Runs that settled more than 1 day ago, and frees their space.'
    )
    expect(retentionEffect({ days: null })).toBe('Saving keeps Run files as long as their Run.')
  })

  test('refuses a value that is not a whole number of days from 1 to 3650, with the error for its field', () => {
    expect(parseRetention('')).toEqual({ days: null })
    expect(parseRetention(' 90 ')).toEqual({ days: 90 })
    expect(parseRetention('3650')).toEqual({ days: 3650 })

    for (const refused of ['0', '3651', '1.5', 'ten', '-3'])
      expect(parseRetention(refused)).toEqual({
        error: 'Enter a whole number of days from 1 to 3650, or leave it empty.'
      })
  })
})
