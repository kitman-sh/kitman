import { describe, expect, test } from 'vitest'
import { retentionDraft, retentionFromDraft } from './transcript-retention'

describe('the Transcript retention form', () => {
  test('keeps Transcripts as long as their Run, or a whole number of days', () => {
    expect(retentionFromDraft({ keep: 'run', days: '' })).toEqual({ ok: true, value: { days: null } })
    expect(retentionFromDraft({ keep: 'run', days: '-4' })).toEqual({ ok: true, value: { days: null } })
    expect(retentionFromDraft({ keep: 'days', days: '30' })).toEqual({ ok: true, value: { days: 30 } })
    expect(retentionFromDraft({ keep: 'days', days: ' 1 ' })).toEqual({ ok: true, value: { days: 1 } })
  })

  test.each(['0', '-1', '-30', '2.5', '', 'thirty', '1e3'])('refuses %o days', days => {
    expect(retentionFromDraft({ keep: 'days', days })).toEqual({
      ok: false,
      error: 'Enter a whole number of days, 1 or more.'
    })
  })

  test('starts from what the Workspace keeps now', () => {
    expect(retentionDraft({ days: null })).toEqual({ keep: 'run', days: '' })
    expect(retentionDraft({ days: 90 })).toEqual({ keep: 'days', days: '90' })
  })
})
