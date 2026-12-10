import { hmacSha256, timingSafeEqualText } from './crypto'

type ConverseCredentialLease = {
  readonly runId: string
  readonly step: string
  readonly lease: string
  readonly epoch: number
}

const ConverseCredentialPrefix = 'kcv1'

/** The request header a converse session sends its credential in. */
export const ConverseCredentialHeader = 'x-kitman-converse-credential'

/** A converse session's credential: valid only while the lease and epoch it was minted for are the live ones. */
export function mintConverseCredential(secret: string, lease: ConverseCredentialLease): string {
  const mac = hmacSha256(
    secret,
    [ConverseCredentialPrefix, '\n', lease.runId, '\n', lease.step, '\n', lease.lease, '\n', String(lease.epoch)],
    'base64url'
  )

  const bound = Buffer.from(`${lease.runId}\n${lease.step}`).toString('base64url')

  return `${ConverseCredentialPrefix}.${bound}.${mac}`
}

/** The Run and Step a converse credential names, before it is checked against the live lease. */
export function converseCredentialStep(
  credential: string
): { readonly runId: string; readonly step: string } | undefined {
  const [prefix, bound, mac, extra] = credential.split('.')

  if (prefix !== ConverseCredentialPrefix || bound === undefined || mac === undefined || extra !== undefined)
    return undefined

  const [runId, step, rest] = Buffer.from(bound, 'base64url').toString('utf8').split('\n')

  return runId && step && rest === undefined ? { runId, step } : undefined
}

export function converseCredentialMatches(secret: string, credential: string, lease: ConverseCredentialLease): boolean {
  return timingSafeEqualText(credential, mintConverseCredential(secret, lease))
}
