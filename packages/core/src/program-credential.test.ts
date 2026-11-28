import { describe, expect, it } from 'vitest'
import { mintProgramCredential, programCredentialMatches, programCredentialWorkUnitId } from './program-credential'

const lease = { workUnitId: 'work-1', leaseId: 'lease-1', fencingToken: 'fence-1' }

describe('program credential', () => {
  it('names its Work Unit and matches only the lease it was minted for', () => {
    const credential = mintProgramCredential('secret', lease)

    expect(credential.startsWith('kpc1.')).toBe(true)
    expect(programCredentialWorkUnitId(credential)).toBe('work-1')
    expect(programCredentialMatches('secret', credential, lease)).toBe(true)
    expect(programCredentialMatches('secret', credential, { ...lease, leaseId: 'lease-2' })).toBe(false)
    expect(programCredentialMatches('secret', credential, { ...lease, fencingToken: 'fence-2' })).toBe(false)
    expect(programCredentialMatches('other', credential, lease)).toBe(false)
  })

  it('is not a step credential', () => {
    expect(programCredentialWorkUnitId('ksa1.d29yay0x.mac')).toBeUndefined()
  })
})
