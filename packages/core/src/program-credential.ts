import { hmacSha256, timingSafeEqualText } from './crypto'

type ProgramCredentialLease = {
  readonly workUnitId: string
  readonly leaseId: string
  readonly fencingToken: string
}

const ProgramCredentialPrefix = 'kpc1'

/** A program process's credential for the Runner RPC; it is valid only for the orchestration lease it was minted for. */
export function mintProgramCredential(secret: string, lease: ProgramCredentialLease): string {
  const mac = hmacSha256(
    secret,
    [ProgramCredentialPrefix, '\n', lease.workUnitId, '\n', lease.leaseId, '\n', lease.fencingToken],
    'base64url'
  )

  return `${ProgramCredentialPrefix}.${Buffer.from(lease.workUnitId).toString('base64url')}.${mac}`
}

export function programCredentialWorkUnitId(credential: string): string | undefined {
  const [prefix, workUnitId, mac] = credential.split('.')

  if (prefix !== ProgramCredentialPrefix || workUnitId === undefined || mac === undefined) return undefined

  return Buffer.from(workUnitId, 'base64url').toString('utf8') || undefined
}

export function programCredentialMatches(secret: string, credential: string, lease: ProgramCredentialLease): boolean {
  return timingSafeEqualText(credential, mintProgramCredential(secret, lease))
}
