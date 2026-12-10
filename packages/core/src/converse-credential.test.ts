import { describe, expect, it } from 'vitest'
import { conversationGrantAllows, decodeConversationGrant, encodeConversationGrant } from './conversation'
import { converseCredentialMatches, converseCredentialStep, mintConverseCredential } from './converse-credential'

describe('converse credential', () => {
  const lease = { runId: 'run-1', step: 'talk', lease: 'lease-1', epoch: 1 }

  it('names its Run and Step, and matches only the lease and epoch it was minted for', () => {
    const credential = mintConverseCredential('secret', lease)

    expect(converseCredentialStep(credential)).toEqual({ runId: 'run-1', step: 'talk' })
    expect(converseCredentialMatches('secret', credential, lease)).toBe(true)
    expect(converseCredentialMatches('secret', credential, { ...lease, lease: 'lease-2', epoch: 2 })).toBe(false)
    expect(converseCredentialMatches('secret', credential, { ...lease, epoch: 2 })).toBe(false)
    expect(converseCredentialMatches('other', credential, lease)).toBe(false)
  })

  it('reads no Run from a credential of another kind', () => {
    expect(converseCredentialStep('ksa1.YQ.mac')).toBeUndefined()
    expect(converseCredentialStep('kcv1.cnVuLTE.mac')).toBeUndefined()
  })
})

describe('conversation grants', () => {
  const missionGrant = { operation: 'memories.create', subject: { mission: 'mission-1' } }
  const grants = [missionGrant, { operation: 'runs.steer', subject: { run: 'run-1' } }]

  it('travel as text and read back as they were, and a bare operation grants nothing', () => {
    expect(grants.map(grant => decodeConversationGrant(encodeConversationGrant(grant)))).toEqual(grants)
    expect(encodeConversationGrant(missionGrant)).toBe('memories.create mission:mission-1')
    expect(decodeConversationGrant('memories.create')).toBeUndefined()
    expect(decodeConversationGrant('memories.create team:team-1')).toBeUndefined()
  })

  it('allow an operation only about the subject its grant names', () => {
    expect(conversationGrantAllows(grants, 'memories.create', { mission: 'mission-1' })).toBe(true)
    expect(conversationGrantAllows(grants, 'memories.create', { mission: 'mission-2' })).toBe(false)
    expect(conversationGrantAllows(grants, 'memories.create', { vision: 'mission-1' })).toBe(false)
    expect(conversationGrantAllows(grants, 'runs.steer', { run: 'run-2' })).toBe(false)
    expect(conversationGrantAllows(grants, 'proposals.proposeMission', { run: 'run-1' })).toBe(false)
    expect(conversationGrantAllows(grants, 'memories.create', undefined)).toBe(false)
  })
})
