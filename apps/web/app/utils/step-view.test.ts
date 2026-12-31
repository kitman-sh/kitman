import type { RunGraphNode } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import { formatKitmanDate } from '~~/shared/types/date-format'
import {
  briefView,
  choiceExplanationView,
  firstAttempt,
  liveStep,
  NO_CHOICE_RECORD_NOTE,
  routingProvenanceBadges,
  routingProvenanceView,
  skippedChoiceLines,
  stepFacts,
  stepSections
} from './step-view'

const at = (minute: number, second = 0) => new Date(Date.UTC(2026, 9, 9, 14, minute, second)).toISOString()

const node = (extra: Partial<RunGraphNode> = {}): RunGraphNode => ({
  id: 'agent_work/fix:1',
  name: 'fix:1',
  kind: 'agent',
  status: 'succeeded',
  startedAt: at(2),
  endedAt: at(11, 12),
  attempts: [{ id: 'attempt-1', attempt: 1, status: 'succeeded' }],
  ...extra
})

const attempt = (id: string, status: RunGraphNode['status'], failureSummary?: string) => ({
  id,
  attempt: Number(id.slice(-1)),
  status,
  ...(failureSummary === undefined ? undefined : { failureSummary })
})

describe('stepSections', () => {
  test('an agent Step shows its Files, Transcript and Output, its Brief once it has one, and Steer under the Transcript only while it runs', () => {
    expect(stepSections(node(), { brief: false })).toEqual(['files', 'progress', 'output'])
    expect(stepSections(node(), { brief: true })).toEqual(['files', 'progress', 'output', 'brief'])
    expect(stepSections(node({ status: 'running' }), { brief: true })).toEqual([
      'files',
      'progress',
      'steer',
      'output',
      'brief'
    ])
    expect(stepSections(node({ status: 'failed' }), { brief: true })).toEqual(['files', 'progress', 'output', 'brief'])
  })

  test('a check shows its Checks and the files they recorded, a Question its Question, a Child Run its Steps, and a wait nothing more', () => {
    expect(stepSections(node({ kind: 'check', status: 'running' }), { brief: false })).toEqual(['checks', 'files'])
    expect(stepSections(node({ kind: 'question', status: 'needs_you' }), { brief: false })).toEqual(['question'])
    expect(stepSections(node({ kind: 'child', status: 'running' }), { brief: false })).toEqual(['child'])
    expect(stepSections(node({ kind: 'wait', status: 'running' }), { brief: false })).toEqual([])
  })

  test("an Activity of the Loop's program shows the files it kept", () => {
    expect(stepSections(node({ kind: 'activity' }), { brief: false })).toEqual(['files'])
  })
})

describe('skippedChoiceLines', () => {
  const skippedChoices = [
    { harness: 'claude', model: 'opus', effort: 'high', reason: 'not_on_runner' },
    { reason: 'not_on_runner' }
  ] as const

  const attempts = { items: [{ id: 'attempt-1', skippedChoices }, { id: 'attempt-2' }] }

  test('says what the attempt passed over and why', () => {
    expect(skippedChoiceLines({ state: 'ready', value: attempts, refreshing: false }, 'attempt-1')).toEqual([
      'Skipped claude · opus · high: not on this Runner',
      'Skipped the Runner’s default Harness: not on this Runner'
    ])
  })

  test('has nothing to say for an attempt that skipped nothing, or before the attempts load', () => {
    expect(skippedChoiceLines({ state: 'ready', value: attempts, refreshing: false }, 'attempt-2')).toEqual([])
    expect(skippedChoiceLines({ state: 'loading' }, 'attempt-1')).toEqual([])
  })

  test('says until when a held choice is held', () => {
    const until = '2026-11-07T12:30:00.000Z'

    const held = {
      items: [{ id: 'attempt-3', skippedChoices: [{ harness: 'claude', reason: 'failed_to_start', until }] as const }]
    }

    expect(skippedChoiceLines({ state: 'ready', value: held, refreshing: false }, 'attempt-3')).toEqual([
      `Skipped claude: failed to start, held until ${formatKitmanDate(until)}`
    ])
  })
})

describe('briefView', () => {
  const briefed = { items: [{ id: 'attempt-1', brief: 'Fix the parser' }, { id: 'attempt-2' }] }

  test('shows the selected attempt’s Brief, warning when it is only the last one read', () => {
    expect(briefView({ state: 'ready', value: briefed, refreshing: false }, 'attempt-1')).toEqual({
      state: 'ready',
      value: 'Fix the parser',
      refreshing: false
    })
    expect(briefView({ state: 'stale', value: briefed, message: 'offline' }, 'attempt-1')).toEqual({
      state: 'stale',
      value: 'Fix the parser',
      message: 'offline'
    })
  })

  test('says the Brief could not be read when no read gave the selected attempt one', () => {
    expect(briefView({ state: 'failed', message: 'offline' }, 'attempt-1')).toEqual({
      state: 'failed',
      message: 'offline'
    })
    expect(briefView({ state: 'stale', value: briefed, message: 'offline' }, 'attempt-2')).toEqual({
      state: 'failed',
      message: 'offline'
    })
  })

  test('shows no Brief while it loads, or once a read says the attempt has none', () => {
    expect(briefView({ state: 'loading' }, 'attempt-1')).toBeUndefined()
    expect(briefView({ state: 'ready', value: briefed, refreshing: false }, 'attempt-2')).toBeUndefined()
  })
})

describe('firstAttempt', () => {
  test('opens on the failed attempt when the Run failed, though a later one was stopped', () => {
    expect(firstAttempt([attempt('attempt-1', 'failed'), attempt('attempt-2', 'stopped')], 'failed')?.id).toBe(
      'attempt-1'
    )
  })

  test('opens on the newest attempt of a running Run', () => {
    expect(firstAttempt([attempt('attempt-1', 'failed'), attempt('attempt-2', 'running')], 'running')?.id).toBe(
      'attempt-2'
    )
  })

  test('opens on none for a Step without attempts', () => {
    expect(firstAttempt([], 'failed')).toBeUndefined()
  })
})

describe('liveStep', () => {
  const agent = (id: string, status: RunGraphNode['status'], attempts = [attempt(`${id}-attempt-1`, status)]) =>
    node({ id, name: id, status, attempts })

  test('opens the running agent Step, else the agent Step that ran last', () => {
    const check = node({ id: 'verify:1', kind: 'check', status: 'running' })

    expect(liveStep([[agent('implement', 'succeeded')], [check, agent('fix:1', 'running')]])?.id).toBe('fix:1')
    expect(liveStep([[agent('implement', 'succeeded')], [agent('fix:1', 'failed')], [check]])?.id).toBe('fix:1')
  })

  test('has nothing to open before an agent Step has an attempt', () => {
    expect(liveStep([[agent('implement', 'queued', [])]])).toBeUndefined()
    expect(liveStep([[node({ kind: 'check', status: 'running' })]])).toBeUndefined()
  })
})

describe('stepFacts', () => {
  const now = new Date(at(30))

  test('names an agent Step’s Agent, Harness and model, Runner, times and revision', () => {
    const facts = stepFacts(
      node({
        agent: {
          id: 'implementer',
          harness: 'claude',
          model: 'claude-opus-5-5',
          sandbox: 'vm',
          wayIn: 'subscription',
          runner: { id: 'r-1', name: 'build-box' }
        }
      }),
      { revision: 'c04d7b9' },
      now
    )

    expect(facts).toEqual([
      { label: 'Agent', value: 'implementer' },
      { label: 'Harness', value: 'claude · claude-opus-5-5' },
      { label: 'Sandbox', value: 'vm' },
      { label: 'Signed in with', value: 'Its owner’s subscription' },
      { label: 'Runner', value: 'build-box' },
      { label: 'Started', at: at(2) },
      { label: 'Ended', at: at(11, 12) },
      { label: 'Duration', value: '9m 12s' },
      { label: 'Revision', value: 'c04d7b9' }
    ])
  })

  test('names what a check ran in', () => {
    expect(stepFacts(node({ kind: 'check', sandbox: 'srt' }), {}, now)).toContainEqual({
      label: 'Sandbox',
      value: 'srt'
    })
  })

  test('says a running Step’s duration so far and an unclaimed agent Step’s missing Runner', () => {
    const { endedAt: _ended, ...queued } = node({ status: 'queued' })

    expect(stepFacts(queued, {}, now)).toEqual([
      { label: 'Runner', value: 'Not claimed yet' },
      { label: 'Started', at: at(2) },
      { label: 'Duration', value: '28m so far' }
    ])
  })
})

describe('routingProvenanceView and routingProvenanceBadges', () => {
  const provenance = {
    role: 'reviewer',
    domain: 'backend',
    domainSource: 'paths',
    posture: 'best',
    source: 'auto',
    crossVendorAvoided: 'anthropic'
  } as const

  test('reads routing provenance from direct attempt field or launchJson, and returns undefined for older attempts', () => {
    const attempts = {
      items: [
        { id: 'attempt-1', routing: provenance },
        { id: 'attempt-2', launchJson: { routing: { ...provenance, crossVendorAvoided: undefined } } },
        { id: 'attempt-3' }
      ]
    }

    expect(routingProvenanceView({ state: 'ready', value: attempts, refreshing: false }, 'attempt-1')).toEqual(
      provenance
    )
    expect(routingProvenanceView({ state: 'ready', value: attempts, refreshing: false }, 'attempt-2')?.domain).toBe(
      'backend'
    )
    expect(routingProvenanceView({ state: 'ready', value: attempts, refreshing: false }, 'attempt-3')).toBeUndefined()
    expect(routingProvenanceView({ state: 'loading' }, 'attempt-1')).toBeUndefined()
  })

  test('formats subtle routing provenance badges including cross-vendor avoidance when present', () => {
    expect(routingProvenanceBadges(provenance)).toEqual([
      { label: 'Role: reviewer', color: 'neutral' },
      { label: 'Domain: backend', color: 'neutral', title: 'Domain source: paths' },
      { label: 'Posture: best', color: 'neutral' },
      { label: 'Source: auto', color: 'neutral' },
      { label: 'Cross-vendor (avoided anthropic)', color: 'info' }
    ])

    const { crossVendorAvoided: _avoided, ...withoutCrossVendor } = provenance

    expect(routingProvenanceBadges(withoutCrossVendor)).toHaveLength(4)
  })
})

describe('choiceExplanationView', () => {
  test('collapses an explanation holding only no_record to the older-attempt note', () => {
    expect(
      choiceExplanationView({
        sections: [
          {
            kind: 'no_record',
            title: 'No Choice Record',
            items: [
              { label: 'This attempt ran before Choice Records were recorded.' },
              { label: 'Reported model', detail: 'claude-sonnet-5-5' }
            ]
          }
        ]
      })
    ).toEqual({ state: 'no_record', note: NO_CHOICE_RECORD_NOTE })
  })

  test('passes known and unseen section kinds through in order while omitting empty sections', () => {
    expect(
      choiceExplanationView({
        sections: [
          { kind: 'launched', title: 'Launched', items: [{ label: 'claude · opus' }] },
          { kind: 'empty_future', title: 'Empty', items: [] },
          {
            kind: 'bandit_arm',
            title: 'Arm',
            items: [{ label: 'Selected arm B', detail: 'UCB score 0.91' }]
          }
        ]
      })
    ).toEqual({
      state: 'sections',
      sections: [
        { kind: 'launched', title: 'Launched', items: [{ label: 'claude · opus' }] },
        {
          kind: 'bandit_arm',
          title: 'Arm',
          items: [{ label: 'Selected arm B', detail: 'UCB score 0.91' }]
        }
      ]
    })
  })

  test('keeps sections when no_record appears alongside another section', () => {
    expect(
      choiceExplanationView({
        sections: [
          { kind: 'no_record', title: 'No Choice Record', items: [{ label: 'Legacy note' }] },
          { kind: 'classifier', title: 'Classifier', items: [{ label: 'frontend' }] }
        ]
      })
    ).toEqual({
      state: 'sections',
      sections: [
        { kind: 'no_record', title: 'No Choice Record', items: [{ label: 'Legacy note' }] },
        { kind: 'classifier', title: 'Classifier', items: [{ label: 'frontend' }] }
      ]
    })
  })
})
