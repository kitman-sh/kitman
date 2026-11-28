import { decodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import { isCursorInstant } from '@kitman/db/cursor-instant'
import * as Effect from 'effect/Effect'
import { ApplicationError } from './errors'

const invalidCursor = () => new ApplicationError('invalid_cursor', 'The cursor is invalid')

/** A cursor after a row of a list ordered by its creation instant and id. */
export const encodeInstantCursor = (row: { readonly cursorAt: string; readonly id: string }) =>
  Buffer.from(JSON.stringify([row.cursorAt, row.id]), 'utf8').toString('base64url')

export const decodeInstantCursor = (cursor: string) =>
  Effect.try({
    try: () => decodeJsonStringSync(Buffer.from(cursor, 'base64url').toString('utf8')),
    catch: invalidCursor
  }).pipe(
    Effect.flatMap(payload => {
      if (!Array.isArray(payload)) return Effect.fail(invalidCursor())
      const [createdAt, id] = payload

      return RuntimeType.isString(createdAt) && isCursorInstant(createdAt) && RuntimeType.isString(id) && id !== ''
        ? Effect.succeed({ createdAt, id })
        : Effect.fail(invalidCursor())
    })
  )
