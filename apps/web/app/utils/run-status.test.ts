import { RunDisplayStates } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import { runStatus } from './run-status'

describe('runStatus', () => {
  test('gives every display state its label, glyph, role, primary action and accessible name', () => {
    expect(Object.fromEntries(RunDisplayStates.map(state => [state, runStatus(state)]))).toEqual({
      queued: { label: 'Queued', glyph: 'clock', role: 'neutral', action: 'stop', name: 'Run status: Queued' },
      running: { label: 'Running', glyph: 'spinner', role: 'live', action: 'stop', name: 'Run status: Running' },
      paused: { label: 'Paused', glyph: 'pause', role: 'neutral', action: 'resume', name: 'Run status: Paused' },
      needs_you: {
        label: 'Needs you',
        glyph: 'question',
        role: 'needs-you',
        action: 'answer',
        name: 'Run status: Needs you'
      },
      blocked: { label: 'Blocked', glyph: 'triangle', role: 'blocked-partial', name: 'Run status: Blocked' },
      failed: { label: 'Failed', glyph: 'cross', role: 'failed', action: 'retry', name: 'Run status: Failed' },
      stopped: { label: 'Stopped', glyph: 'square', role: 'neutral', action: 'resume', name: 'Run status: Stopped' },
      succeeded: { label: 'Succeeded', glyph: 'check', role: 'done', name: 'Run status: Succeeded' },
      partial: { label: 'Partial', glyph: 'check-dot', role: 'blocked-partial', name: 'Run status: Partial' }
    })
  })

  test('no two states share a glyph', () => {
    const glyphs = RunDisplayStates.map(state => runStatus(state).glyph)

    expect(new Set(glyphs).size).toBe(RunDisplayStates.length)
  })

  test('only a live state uses the live role', () => {
    expect(RunDisplayStates.filter(state => runStatus(state).role === 'live')).toEqual(['running'])
  })
})
