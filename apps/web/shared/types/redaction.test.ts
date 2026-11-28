import { describe, expect, it } from 'vitest'
import { redactWebSurface, redactionPresentation } from './redaction'

describe('redactionPresentation', () => {
  it('keeps browser diagnostics redacted at the client boundary', () => {
    expect(redactWebSurface({ token: 'secret-token', status: 'ok' })).toEqual({
      token: '[REDACTED:credential]',
      status: 'ok'
    })
  })

  it('uses a consistent visible treatment', () => {
    expect(redactionPresentation({ redacted: false })).toEqual({
      label: 'Visible',
      tone: 'neutral',
      description: 'Visible to the current session.'
    })
  })

  it('summarizes redacted fields consistently', () => {
    expect(redactionPresentation({ redacted: true, fields: ['title', 'description'] })).toEqual({
      label: 'Redacted 2 fields',
      tone: 'warning',
      description: 'Limited access hides title, description from the current session.'
    })
  })

  it('handles record-level redaction without field details', () => {
    expect(redactionPresentation({ redacted: true })).toEqual({
      label: 'Redacted',
      tone: 'warning',
      description: 'Limited access hides this record from the current session.'
    })
  })
})
