import { describe, expect, it } from 'vitest'
import type { JsonValue } from '@kitman/core/runtime-type'
import { converseRefusal, memoryOfWrite } from './converse-grants'

const scope = {
  runId: 'run-1',
  step: 'talk',
  lease: 'lease-1',
  grants: [
    { operation: 'memories.create', subject: { mission: 'mission-1' } },
    { operation: 'proposals.proposeMission', subject: { vision: 'vision-1' } },
    { operation: 'proposals.reviseMission', subject: { vision: 'vision-1' } },
    { operation: 'runs.steer', subject: { run: 'run-1' } },
    { operation: 'memories.edit', subject: { mission: 'mission-1' } },
    { operation: 'memories.deprecate', subject: { mission: 'mission-1' } },
    { operation: 'visions.pm.shape', subject: { vision: 'vision-1' } }
  ]
}

const refusal = (method: string, pathname: string, body?: JsonValue, route = pathname) =>
  converseRefusal(scope, { method, pathname, route, body })

describe('a converse session’s writes', () => {
  it('may read, and submit its Output and renew under its own lease', () => {
    expect(refusal('GET', '/v1/workspaces/w/missions/mission-2')).toBeUndefined()
    expect(refusal('POST', '/v1/runs/conversation/output', { output: {} })).toBeUndefined()
    expect(refusal('POST', '/v1/runs/conversation/renew', { lease: 'lease-1' })).toBeUndefined()
  })

  it('may make a granted write only about its granted subject', () => {
    expect(refusal('POST', '/v1/workspaces/w/memories', { missionId: 'mission-1', content: 'x' })).toBeUndefined()
    expect(refusal('POST', '/v1/workspaces/w/memories', { missionId: 'mission-2', content: 'x' })).toBe(
      'memories.create'
    )
    expect(refusal('POST', '/v1/workspaces/w/memories', { missionId: 'mission-1', visionId: 'vision-1' })).toBe(
      'memories.create'
    )
    expect(refusal('POST', '/v1/workspaces/w/memories', { content: 'x' })).toBe('memories.create')
    expect(refusal('POST', '/v1/visions/vision-1/mission-proposals', {})).toBeUndefined()
    expect(refusal('POST', '/v1/visions/vision-2/mission-proposals', {})).toBe('proposals.proposeMission')
    expect(refusal('POST', '/v1/visions/vision-1/mission-proposals/p-1/revisions', {})).toBeUndefined()
    expect(refusal('POST', '/v1/visions/vision-2/mission-proposals/p-1/revisions', {})).toBe('proposals.reviseMission')
    expect(refusal('POST', '/v1/runs/run-1/steer', {})).toBeUndefined()
    expect(refusal('POST', '/v1/runs/run-2/steer', {})).toBe('runs.steer')
  })

  it('may edit and deprecate only Memory about its granted subject, and shape only its granted Vision', () => {
    const write = (method: string, pathname: string, memorySubject?: { mission: string } | { vision: string }) =>
      converseRefusal(scope, { method, pathname, route: pathname, body: {}, memorySubject })

    expect(write('PATCH', '/v1/memories/m-1', { mission: 'mission-1' })).toBeUndefined()
    expect(write('PATCH', '/v1/memories/m-2', { mission: 'mission-2' })).toBe('memories.edit')
    expect(write('PATCH', '/v1/memories/m-3')).toBe('memories.edit')
    expect(write('POST', '/v1/memories/m-1/deprecate', { mission: 'mission-1' })).toBeUndefined()
    expect(write('POST', '/v1/memories/m-2/deprecate', { vision: 'vision-1' })).toBe('memories.deprecate')
    expect(write('POST', '/v1/workspaces/w/visions/vision-1/pm/shape')).toBeUndefined()
    expect(write('POST', '/v1/workspaces/w/visions/vision-2/pm/shape')).toBe('visions.pm.shape')
  })

  it('names the Memory a write to one Memory names', () => {
    expect(memoryOfWrite('PATCH', '/v1/memories/m-1')).toBe('m-1')
    expect(memoryOfWrite('POST', '/v1/memories/m-1/deprecate')).toBe('m-1')
    expect(memoryOfWrite('POST', '/v1/memories/m-1/approve')).toBeUndefined()
    expect(memoryOfWrite('GET', '/v1/memories/m-1')).toBeUndefined()
  })

  it('may make the reads the API serves as a POST', () => {
    expect(refusal('POST', '/v1/runs/preview', { workspaceId: 'w' })).toBeUndefined()
    expect(
      refusal(
        'POST',
        '/v1/context-packs/cp-1/retrieval-refs/resolve',
        {},
        '/v1/context-packs/:contextPackId/retrieval-refs/resolve'
      )
    ).toBeUndefined()
  })

  it('names any other write by its Code Mode operation, so the session cannot widen its grants', () => {
    expect(
      refusal('POST', '/v1/runs/run-1/conversation/claim', { step: 'talk' }, '/v1/runs/:runId/conversation/claim')
    ).toBe('runs.converse.claim')
    expect(refusal('POST', '/v1/runs/conversation/complete', { lease: 'lease-1' })).toBe('runs.converse.complete')
  })

  it('names a write outside Code Mode by its route', () => {
    expect(refusal('POST', '/v1/not-code-mode/x', {}, '/v1/not-code-mode/:id')).toBe('POST /not-code-mode/:id')
  })
})
