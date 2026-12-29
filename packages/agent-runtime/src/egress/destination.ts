import { serverNameFromClientHello } from '@anthropic-ai/sandbox-runtime/dist/sandbox/tls-terminate-proxy.js'
import { canonicalHost } from '../egress-proxy'

/** What every name has as its address in an Environment, so a connection to it was made by a name. */
export const placeholderAddress = '198.18.0.2'

/** What a connection's first bytes say of its host: `more` until they say enough, and `none` once they never will. */
export type NameReading = { readonly host: string } | 'more' | 'none'

const tls = { handshake: 0x16, headerBytes: 5, maxRecordBytes: 16_384 }

const maxHeadBytes = 16_384

/** The longest name DNS has. */
const maxNameLength = 253

const named = (name: string): NameReading => {
  const host = canonicalHost(name)

  return host === undefined || host === '' || host.length > maxNameLength ? 'none' : { host }
}

const serverName = (bytes: Buffer): NameReading => {
  if (bytes.length < tls.headerBytes) return 'more'
  const recordBytes = bytes.readUInt16BE(3)

  if (recordBytes > tls.maxRecordBytes) return 'none'

  if (bytes.length < tls.headerBytes + recordBytes) return 'more'
  const read = serverNameFromClientHello(bytes)

  return read.kind === 'name' ? named(read.name) : 'none'
}

const authorityHost = (authority: string) => {
  const name = /^([a-z0-9][a-z0-9.-]{0,253})(?::\d{1,5})?$/iu.exec(authority)?.[1]

  return name === undefined ? 'none' : named(name)
}

/** The host of the request whose head is `head`, where no server could take it for another. */
const requestHost = (head: string): NameReading => {
  const [requestLine = '', ...fields] = head.split('\r\n')
  const [, method, target = ''] = /^([a-z-]+) ([^\s]+) HTTP\/1\.[01]$/iu.exec(requestLine) ?? []

  if (method === undefined || fields.some(field => !/^[^\s:]+:[^\r\n]*$/u.test(field))) return 'none'
  const [authority, ...others] = fields.flatMap(field => (/^host:/iu.test(field) ? [field.slice(5).trim()] : []))

  if (authority === undefined || others.length > 0) return 'none'
  const host = authorityHost(authority)

  if (target.startsWith('/') || target === '*' || host === 'none' || host === 'more') return host

  // The target, where it names a host, wins over the Host header.
  const targeted = authorityHost(method === 'CONNECT' ? target : (/^https?:\/\/([^/?#]*)/iu.exec(target)?.[1] ?? ''))

  return targeted !== 'none' && targeted !== 'more' && targeted.host === host.host ? host : 'none'
}

const httpHost = (bytes: Buffer): NameReading => {
  const text = bytes.toString('latin1')
  const end = text.indexOf('\r\n\r\n')

  if (end !== -1 && end <= maxHeadBytes) return requestHost(text.slice(0, end))

  return bytes.length <= maxHeadBytes && /^[a-z-]{1,32}(?: |$)/iu.test(text) ? 'more' : 'none'
}

/** Whether a connection that starts with `bytes` speaks TLS. */
export const isTls = (bytes: Buffer) => bytes[0] === tls.handshake

/** Whether `bytes` begin a request, also one no host can be read from. */
export const isHttp = (bytes: Buffer) => /^[^\r\n]* HTTP\/\d/u.test(bytes.toString('latin1', 0, maxHeadBytes))

/** The host a connection is for, by the server name of its ClientHello or the Host of its first HTTP request. */
export const nameIn = (bytes: Buffer): NameReading => {
  if (bytes.length === 0) return 'more'

  return isTls(bytes) ? serverName(bytes) : httpHost(bytes)
}
