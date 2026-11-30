import type { RunDisplayState } from '@kitman/core'
import { runDisplayLabels } from '@kitman/core/run-display'

export type RunStatusGlyph =
  | 'clock'
  | 'spinner'
  | 'pause'
  | 'question'
  | 'triangle'
  | 'cross'
  | 'square'
  | 'check'
  | 'check-dot'

/** Colours go through these roles only, so swapping their tokens restyles every status. */
export type RunStatusRole = 'live' | 'needs-you' | 'blocked-partial' | 'failed' | 'done' | 'neutral'

export type RunStatusAction = 'answer' | 'retry' | 'resume' | 'stop'

const shown: Record<
  RunDisplayState,
  { readonly glyph: RunStatusGlyph; readonly role: RunStatusRole; readonly action?: RunStatusAction }
> = {
  queued: { glyph: 'clock', role: 'neutral', action: 'stop' },
  running: { glyph: 'spinner', role: 'live', action: 'stop' },
  paused: { glyph: 'pause', role: 'neutral', action: 'resume' },
  needs_you: { glyph: 'question', role: 'needs-you', action: 'answer' },
  blocked: { glyph: 'triangle', role: 'blocked-partial' },
  failed: { glyph: 'cross', role: 'failed', action: 'retry' },
  stopped: { glyph: 'square', role: 'neutral', action: 'resume' },
  succeeded: { glyph: 'check', role: 'done' },
  partial: { glyph: 'check-dot', role: 'blocked-partial' }
}

/** How a Run's display state is drawn, the one action it leads with, and its name, "<subject>: <label>". */
export const runStatus = (state: RunDisplayState, subject = 'Run status') => ({
  label: runDisplayLabels[state],
  ...shown[state],
  name: `${subject}: ${runDisplayLabels[state]}`
})

export type RunStatusView = ReturnType<typeof runStatus>

const finishedStates: readonly RunDisplayState[] = ['succeeded', 'failed', 'stopped', 'partial']

/** The Run has stopped working: nothing in it is live until someone acts. */
export const runFinished = (state: RunDisplayState) => finishedStates.includes(state)
