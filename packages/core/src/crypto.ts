import { createHash, createHmac, createSign, randomBytes, timingSafeEqual } from 'node:crypto'

// Server-only primitives that Effect's Crypto service does not offer: synchronous digests, HMAC and RSA signing.

type Encoding = 'hex' | 'base64' | 'base64url'

type Data = string | Uint8Array

export function digestSha256(data: Data | readonly Data[], encoding: Encoding): string {
  const hash = createHash('sha256')

  for (const part of [data].flat()) hash.update(part)

  return hash.digest(encoding)
}

export function digestSha512(data: Data, encoding: Encoding): string {
  return createHash('sha512').update(data).digest(encoding)
}

export function digestWith(algorithm: 'sha1' | 'sha256' | 'sha384' | 'sha512', data: Data, encoding: Encoding): string {
  return createHash(algorithm).update(data).digest(encoding)
}

export function hmacSha256Bytes(secret: Data, data: Data | readonly Data[]): Uint8Array {
  const hmac = createHmac('sha256', secret)

  for (const part of [data].flat()) hmac.update(part)

  return hmac.digest()
}

export function hmacSha256(secret: Data, data: Data | readonly Data[], encoding: Encoding): string {
  return Buffer.from(hmacSha256Bytes(secret, data)).toString(encoding)
}

/** Constant-time equality; values of different lengths are unequal. */
export function timingSafeEqualBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && timingSafeEqual(left, right)
}

export function timingSafeEqualText(left: string, right: string): boolean {
  return timingSafeEqualBytes(Buffer.from(left), Buffer.from(right))
}

export function rsaSha256Signature(privateKey: string, data: string): string {
  return createSign('RSA-SHA256').update(data).sign(privateKey, 'base64url')
}

export function randomBase64Url(byteLength: number): string {
  return randomBytes(byteLength).toString('base64url')
}

/** A SHA-256 fed in chunks, for content too large to hold at once. */
export function sha256Hasher() {
  const hash = createHash('sha256')

  return {
    update: (data: Data) => {
      hash.update(data)
    },
    digest: (encoding: Encoding) => hash.digest(encoding)
  }
}
