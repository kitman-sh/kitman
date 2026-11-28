import { decodeJsonStringOption } from '@kitman/core/json'
import * as Option from 'effect/Option'
import { hmacSha256, timingSafeEqualText } from '@kitman/core/crypto'

export function compactCursorDigest(value: string, secret: string) {
  return hmacSha256(secret, value, 'base64url').slice(0, 22)
}

export function encodeSignedCompactCursor<PayloadType>(payload: PayloadType, secret: string, domain: string) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')

  return `${body}.${compactCursorDigest(`${domain}:${body}`, secret)}`
}

export function decodeSignedCompactCursor(cursor: string, secret: string, domain: string) {
  const [body, signature, ...extra] = cursor.split('.')

  if (!body || !signature || extra.length > 0) return undefined
  const expectedSignature = compactCursorDigest(`${domain}:${body}`, secret)

  if (!timingSafeEqualText(signature, expectedSignature)) return undefined

  return Option.getOrUndefined(decodeJsonStringOption(Buffer.from(body, 'base64url').toString('utf8')))
}
