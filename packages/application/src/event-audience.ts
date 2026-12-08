import type { Event } from '@kitman/core'
import { visions } from '@kitman/db'
import { readableVision } from '@kitman/db/team-reader'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { Transaction } from './program-journal'
import { allRead, readersOf } from './release-trigger'

/**
 * Whether everyone who can see a Run in `teamId` (none: the whole Workspace) may see what the Event is about. Only a
 * private Vision's Events are kept from anyone.
 */
export const eventSeenIn = (
  tx: Transaction,
  event: Pick<Event, 'workspaceId' | 'subject'>,
  teamId: string | null | undefined
) =>
  Effect.gen(function* () {
    if (event.subject?.kind !== 'vision') return true

    const visionId = event.subject.id

    const [vision] = yield* tx
      .select({ visibility: visions.visibility })
      .from(visions)
      .where(and(eq(visions.id, visionId), eq(visions.workspaceId, event.workspaceId)))
      .limit(1)

    if (vision === undefined) return false

    if (vision.visibility === 'workspace') return true

    const readers = teamId === null || teamId === undefined ? [{ person: undefined }] : yield* readersOf(tx, teamId)

    const seen = yield* tx
      .select({ id: visions.id })
      .from(visions)
      .where(
        and(
          eq(visions.id, visionId),
          allRead(readers, reader => readableVision(visions.id, reader))
        )
      )
      .limit(1)

    return seen.length > 0
  })
