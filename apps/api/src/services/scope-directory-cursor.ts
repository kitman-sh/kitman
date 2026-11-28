import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import { ScopeDirectoryCursorMaximum, ScopeDirectoryIdMaximum } from '@kitman/core'
import { compactCursorDigest, decodeSignedCompactCursor, encodeSignedCompactCursor } from './signed-compact-cursor'

type ScopeDirectoryCursorBinding = {
  readonly directory: 'workspaces' | 'teams'
  readonly workspaceId?: string
  readonly authorizationDigest: string
  readonly limit: number
  readonly role?: string
  readonly memberId?: string
}

type ScopeDirectoryCursorPayload = ScopeDirectoryCursorBinding & {
  readonly lastId: string
}

type ScopeDirectoryCursorJson = {
  readonly [field: string]: JsonValue
}

function isScopeDirectoryCursorJson<ValueType>(value: ValueType): value is ValueType & ScopeDirectoryCursorJson {
  return RuntimeType.isObject(value) && value !== null && !Array.isArray(value)
}

export function scopeDirectoryAuthorizationDigest(subject: string, secret: string) {
  return compactCursorDigest(`scope-directory-auth:v1:${subject}`, secret)
}

export function encodeScopeDirectoryCursor(payload: ScopeDirectoryCursorPayload, secret: string) {
  if (payload.lastId.length < 1 || payload.lastId.length > ScopeDirectoryIdMaximum) {
    throw new Error('Invalid scope directory cursor boundary')
  }

  const compact = {
    v: 1,
    d: payload.directory === 'workspaces' ? 'w' : 'p',
    ...(payload.workspaceId === undefined ? undefined : { w: payload.workspaceId }),
    a: payload.authorizationDigest,
    ...(payload.role === undefined ? undefined : { r: payload.role }),
    ...(payload.memberId === undefined ? undefined : { m: payload.memberId }),
    l: payload.limit,
    i: payload.lastId
  }

  const cursor = encodeSignedCompactCursor(compact, secret, 'scope-directory-cursor:v1')

  if (cursor.length > ScopeDirectoryCursorMaximum) throw new Error('Scope directory cursor exceeds contract bound')

  return cursor
}

export function decodeScopeDirectoryCursor(
  cursor: string,
  expected: ScopeDirectoryCursorBinding,
  secret: string
): ScopeDirectoryCursorPayload | undefined {
  if (cursor.length < 1 || cursor.length > ScopeDirectoryCursorMaximum) return undefined
  const value = decodeSignedCompactCursor(cursor, secret, 'scope-directory-cursor:v1')

  if (!isScopeDirectoryCursorJson(value)) return undefined
  const directoryByCode = { w: 'workspaces', p: 'teams' } as const
  // SAFETY: an unknown code yields undefined from the lookup, which the caller rejects.
  const directory = RuntimeType.isString(value.d) ? directoryByCode[value.d as keyof typeof directoryByCode] : undefined
  const role = RuntimeType.isString(value.r) ? value.r : undefined
  const memberId = RuntimeType.isString(value.m) ? value.m : undefined

  if (
    value.v !== 1 ||
    directory !== expected.directory ||
    value.w !== expected.workspaceId ||
    value.a !== expected.authorizationDigest ||
    (expected.role !== undefined && role !== expected.role) ||
    (expected.memberId !== undefined && memberId !== expected.memberId) ||
    value.l !== expected.limit ||
    !RuntimeType.isString(value.i) ||
    value.i.length < 1 ||
    value.i.length > ScopeDirectoryIdMaximum
  )
    return undefined

  return {
    directory,
    ...(RuntimeType.isString(value.w) ? { workspaceId: value.w } : undefined),
    authorizationDigest: value.a,
    ...(role === undefined ? undefined : { role }),
    ...(memberId === undefined ? undefined : { memberId }),
    limit: value.l,
    lastId: value.i
  }
}
