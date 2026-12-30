import type { VisionRecordPage, VisionRecordQuery } from '@kitman/core'
import { runs, visions } from '@kitman/db'
import { readableVision } from '@kitman/db/team-reader'
import type { Notifications } from '@kitman/tasks/application'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from './db'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import { readerOf } from './program-run/missions'
import { groundsMeasures, openMissionProposals, readableTeamsOf, visionMissions } from './program-run/pm-proposals'
import {
  firewatched,
  inboxPage,
  inNoMission,
  isBug,
  listed,
  ofVision,
  partsOf,
  type ReadableAs,
  releasesPage,
  runsPage,
  tasksPage
} from './vision-record-pages'

/**
 * A page of what the Vision's PM ranks Missions by, as its Run's Delivery Owner may see it. Only the Vision's current PM
 * Run may read it. Its transaction is read-only, so nothing it runs can write.
 */
export const readVisionRecord = (db: KitmanDbValue, runId: string, query: VisionRecordQuery, readableAs: ReadableAs) =>
  db.transaction(
    tx =>
      Effect.gen(function* (): Effect.fn.Return<VisionRecordPage, Error, Notifications> {
        const [run] = yield* tx.select().from(runs).where(eq(runs.id, runId)).limit(1)

        if (run === undefined) return yield* new ApplicationNotFoundError('Run not found')

        const { person, member } = yield* readerOf(tx, run)
        const reader = { person }

        const [vision] = yield* tx
          .select({ id: visions.id, description: visions.description })
          .from(visions)
          .where(
            and(
              eq(visions.pmRunId, run.id),
              eq(visions.workspaceId, run.workspaceId),
              readableVision(visions.id, reader)
            )
          )
          .limit(1)

        if (!member || vision === undefined)
          return yield* new ApplicationError('not_the_pm', "Only a Vision's current PM Run may read its record")

        const subject = { workspaceId: run.workspaceId, visionId: vision.id, reader }

        const named = <Item extends { readonly id: string }>(items: readonly Item[]) =>
          listed(query.id === undefined ? items : items.filter(item => item.id === query.id), query)

        switch (query.read) {
          case 'runs':
            return { read: query.read, ...(yield* runsPage(tx, subject, ofVision(tx, subject), query)) }
          case 'firewatch_runs':
            return { read: query.read, ...(yield* runsPage(tx, subject, firewatched, query)) }
          case 'bug_tasks':
            return { read: query.read, ...(yield* tasksPage(tx, subject, isBug, query)) }
          case 'unplanned_tasks':
            return { read: query.read, ...(yield* tasksPage(tx, subject, inNoMission, query)) }
          case 'releases':
            return { read: query.read, ...(yield* releasesPage(tx, subject, query)) }
          case 'inbox':
            return { read: query.read, ...(yield* inboxPage(tx, subject, query, readableAs)) }
          case 'description':
            return { read: query.read, ...(yield* listed(partsOf(vision.description ?? ''), query)) }
          case 'measures':
            return { read: query.read, ...(yield* named(yield* groundsMeasures(tx, vision.id))) }
          case 'missions':
            return { read: query.read, ...(yield* named(yield* visionMissions(tx, vision.id, reader))) }
          case 'teams':
            return { read: query.read, ...(yield* named(yield* readableTeamsOf(tx, run.workspaceId, reader))) }
          case 'proposals': {
            const open = yield* openMissionProposals(tx, vision.id, reader)

            return {
              read: query.read,
              ...(yield* listed(
                query.id === undefined ? open : open.filter(proposal => proposal.proposalId === query.id),
                query
              ))
            }
          }
        }
      }),
    { accessMode: 'read only' }
  )
