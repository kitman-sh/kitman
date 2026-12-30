import { guard } from './schema'
import { describe, expect, it } from 'vitest'
import { decodeAnswerSchema, answerProblem } from './question-answer'
import { tableCellMaxLength } from './decision-question'
import {
  noRecommendationGiven,
  proposalDecision,
  ProposalDecisionView,
  type Proposal,
  type ProposalRevision
} from './index'

const decodedSchema = (json: Parameters<typeof decodeAnswerSchema>[0]) => {
  const result = decodeAnswerSchema(json)

  if ('problem' in result) throw new Error(result.problem)

  return result.schema
}

const now = '2026-12-30T18:00:00.000Z'

const basePolicy = {
  mode: 'require_workspace_owner_or_admin' as const,
  autonomousAgentApprovalAllowed: false as const,
  deniedViolationCodes: []
}

const memoryProposal: Proposal = {
  id: 'prop-mem-1',
  workspaceId: 'ws-1',
  teamId: 'team-1',
  target: { type: 'memory', id: 'mem-1' },
  title: 'Remember release cadence',
  summary: 'Ship releases every Thursday.',
  status: 'proposed',
  riskLevel: 'low',
  approvalPolicy: basePolicy,
  proposedByActorType: 'human',
  proposedByActorId: 'user-1',
  createdAt: now,
  updatedAt: now
}

const memoryRevision: ProposalRevision = {
  id: 'rev-mem-1',
  proposalId: memoryProposal.id,
  revisionNumber: 1,
  payload: { memory: { content: 'Ship releases every Thursday.' } },
  renderedDiff: {
    format: 'field_diff',
    title: 'Memory content',
    summary: 'Updates workspace cadence memory.',
    sections: [
      {
        title: 'Content',
        beforeSummary: 'Ship releases weekly.',
        afterSummary: 'Ship releases every Thursday.',
        risk: 'low'
      }
    ],
    refs: []
  },
  riskSummary: { level: 'low', summary: 'Memory update.', reasons: [] },
  createdByActorType: 'human',
  createdByActorId: 'user-1',
  createdAt: now
}

const missionProposal: Proposal = {
  id: 'prop-mis-1',
  workspaceId: 'ws-1',
  teamId: 'team-1',
  target: { type: 'mission', id: 'vision-1' },
  title: 'Faster triage',
  summary: 'Every new bug is triaged within a day.',
  status: 'proposed',
  riskLevel: 'medium',
  approvalPolicy: basePolicy,
  proposedByActorType: 'delegated_agent',
  proposedByActorId: 'run:run-pm-1',
  author: { kind: 'pm', visionId: 'vision-1' },
  createdAt: now,
  updatedAt: now
}

const missionRevision: ProposalRevision = {
  id: 'rev-mis-1',
  proposalId: missionProposal.id,
  revisionNumber: 1,
  payload: {
    mission: {
      name: 'Faster triage',
      promise: 'Every new bug is triaged within a day.',
      scope: {
        in: ['Incoming bug queue', 'Auto-labeling'],
        out: ['Feature requests']
      },
      rationale: 'Shortens mean time to acknowledge.',
      measureIds: ['m-1', 'm-2'],
      rank: 1,
      teamId: 'team-1',
      targetDate: '2027-02-01'
    }
  },
  renderedDiff: {
    format: 'summary',
    title: 'Faster triage',
    summary: 'Every new bug is triaged within a day.',
    sections: [],
    refs: [{ kind: 'vision', id: 'vision-1' }]
  },
  riskSummary: { level: 'low', summary: 'Proposes a Mission.', reasons: [] },
  createdByActorType: 'delegated_agent',
  createdByActorId: 'run:run-pm-1',
  createdAt: now
}

describe('proposalDecision', () => {
  it('composes a Memory Proposal with accept/reject options, reject reason schema, default recommendation, and diff table', () => {
    const view = proposalDecision({ proposal: memoryProposal, revision: memoryRevision }, { canDecide: true })

    expect(guard(ProposalDecisionView)(view)).toBe(true)
    expect(view.ref).toEqual({ ref: 'proposal', id: memoryProposal.id })
    expect(view.question).toBe('Accept this Memory?')
    expect(view.options.map(option => option.id)).toEqual(['accept', 'reject'])
    expect(view.recommendation).toEqual({ informationOnly: false, why: noRecommendationGiven })
    expect(view.acceptsDrafts).toBe(false)
    expect(view.askerWriting).toBe(false)
    expect(view.canDecide).toBe(true)

    const schema = decodedSchema(view.answerSchema)

    expect(answerProblem(schema, JSON.stringify({ decision: 'reject', reason: 'Outdated rule.' }))).toBeUndefined()
    expect(answerProblem(schema, JSON.stringify({ decision: 'reject', reason: '' }))).toBeDefined()
    expect(answerProblem(schema, JSON.stringify('reject'))).toBeDefined()

    expect(view.blocks).toEqual([
      {
        kind: 'table',
        columns: ['Field', 'Before', 'After', 'Risk'],
        rows: [['Content', 'Ship releases weekly.', 'Ship releases every Thursday.', 'low']]
      }
    ])
  })

  it('preserves an author recommendation when provided', () => {
    const view = proposalDecision({
      proposal: memoryProposal,
      revision: memoryRevision,
      recommendation: { option: 'accept', why: 'Confirmed with release leads.' },
      askerWriting: true
    })

    expect(view.recommendation).toEqual({ option: 'accept', why: 'Confirmed with release leads.' })
    expect(view.askerWriting).toBe(true)
  })

  it('composes a Mission Proposal with Vision name, diff table, scope, rationale, and measures', () => {
    const view = proposalDecision({
      proposal: missionProposal,
      revision: missionRevision,
      visionName: 'Reliability',
      measureNames: { 'm-1': 'Time to triage' }
    })

    expect(guard(ProposalDecisionView)(view)).toBe(true)
    expect(view.question).toBe('Accept Mission Faster triage for Reliability?')
    expect(view.options.map(option => option.id)).toEqual(['accept', 'reject'])
    expect(view.recommendation).toEqual({ informationOnly: false, why: noRecommendationGiven })
    expect(view.acceptsDrafts).toBe(false)
    expect(view.blocks).toEqual([
      {
        kind: 'table',
        columns: ['Field', 'Before', 'After', 'Risk'],
        rows: [
          ['Name', '', 'Faster triage', 'medium'],
          ['Promise', '', 'Every new bug is triaged within a day.', 'medium'],
          ['Rank', '', '1', 'medium'],
          ['Team', '', 'team-1', 'medium'],
          ['Target date', '', '2027-02-01', 'medium']
        ]
      },
      {
        kind: 'table',
        columns: ['Scope', 'Item'],
        rows: [
          ['In', 'Incoming bug queue'],
          ['In', 'Auto-labeling'],
          ['Out', 'Feature requests']
        ]
      },
      {
        kind: 'table',
        columns: ['Section', 'Detail'],
        rows: [['Rationale', 'Shortens mean time to acknowledge.']]
      },
      {
        kind: 'table',
        columns: ['Measure', 'Id'],
        rows: [
          ['Time to triage', 'm-1'],
          ['m-2', 'm-2']
        ]
      }
    ])
  })

  it('composes a Mission Update draft with approve/edit/discard options, edit note schema, and summary table', () => {
    const view = proposalDecision({
      kind: 'mission_draft',
      missionName: 'Faster triage',
      draft: {
        id: 'draft-1',
        projectId: 'mission-1',
        health: 'at_risk',
        note: 'Waiting on queue metrics.',
        draftedBy: { kind: 'agent', agent: 'mission-update', runId: 'run-1' },
        writtenFrom: { runs: 4, taskChanges: 7 }
      }
    })

    expect(guard(ProposalDecisionView)(view)).toBe(true)
    expect(view.ref).toEqual({ ref: 'proposal', id: 'draft-1' })
    expect(view.question).toBe('Post this update for Faster triage?')
    expect(view.options.map(option => option.id)).toEqual(['approve', 'edit', 'discard'])
    expect(view.recommendation).toEqual({ informationOnly: false, why: noRecommendationGiven })
    expect(view.acceptsDrafts).toBe(false)
    expect(view.askerWriting).toBe(false)

    const schema = decodedSchema(view.answerSchema)

    expect(answerProblem(schema, JSON.stringify({ decision: 'edit', note: 'Updated note.' }))).toBeUndefined()
    expect(
      answerProblem(schema, JSON.stringify({ decision: 'edit', note: 'Updated.', health: 'on_track' }))
    ).toBeUndefined()
    expect(answerProblem(schema, JSON.stringify({ decision: 'edit', note: '' }))).toBeDefined()

    expect(view.blocks).toEqual([
      {
        kind: 'table',
        columns: ['Field', 'Value'],
        rows: [
          ['Health', 'at_risk'],
          ['Note', 'Waiting on queue metrics.'],
          ['Drafted by', 'mission-update'],
          ['Written from', '4 runs, 7 task changes']
        ]
      }
    ])
  })

  it('truncates table cells that exceed tableCellMaxLength', () => {
    const longNote = 'x'.repeat(tableCellMaxLength + 50)

    const view = proposalDecision({
      kind: 'mission_draft',
      draft: {
        id: 'draft-long',
        projectId: 'mission-1',
        health: 'on_track',
        note: longNote,
        draftedBy: { kind: 'person', userId: 'user-1' }
      }
    })

    expect(guard(ProposalDecisionView)(view)).toBe(true)
    const block = view.blocks[0]

    expect(block?.kind).toBe('table')
    expect(block?.kind === 'table' ? block.rows[1]?.[1]?.length : undefined).toBe(tableCellMaxLength)
  })
})
