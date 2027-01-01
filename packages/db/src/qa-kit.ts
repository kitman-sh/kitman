import { fileURLToPath } from 'node:url'
import { kitPins, KitStore } from '@kitman/application'
import { TasksDb } from '@kitman/tasks/infrastructure'
import { buildKit, type KitBuild } from '@kitman-sh/sdk/build'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { QaSeedFailed } from './qa-database'
import { id, owner, workspaceId } from './qa-fixtures'
import { fromMirroredSources } from './qa-kit-sources'
import { auditEvents, docSections, kits, kitVersions } from './schema'

const directory = fileURLToPath(new URL('../../../kits/software-engineering', import.meta.url))

/** This checkout's software-engineering Kit, so the seeded Loops are the ones its web app will show. */
export const buildQaKit = fromMirroredSources(directory, buildKit(directory, { version: '0.0.0-qa' }))

/** Installs the Kit as a new Workspace gets it, then gives the rows the service named at random their fixture ids. */
export const installQaKit = (build: KitBuild) =>
  Effect.gen(function* () {
    const db = yield* TasksDb
    const store = yield* KitStore
    const kitId = id('kit/' + build.name)
    const kitVersionId = id('kit/' + build.name + '/version/1')

    yield* db.insert(kits).values({ id: kitId, workspaceId, name: build.name, layer: 'workspace', source: 'npm' })
    yield* store.storeShippedKits([build])
    yield* store.installDefault({
      workspaceId,
      actor: { actorType: 'human', actorId: owner, userId: owner, workspaceRole: 'owner' }
    })

    const installed = yield* db.transaction(tx =>
      Effect.gen(function* () {
        const existing = yield* tx
          .select({ id: kitVersions.id, status: kitVersions.status })
          .from(kitVersions)
          .where(eq(kitVersions.kitId, kitId))

        if (existing.length !== 1 || existing[0]?.status !== 'current') return existing

        const oldVersionId = existing[0].id

        const sections = yield* tx
          .select({
            id: docSections.id,
            workspaceId: docSections.workspaceId,
            ownerTeamId: docSections.ownerTeamId,
            sourceKind: docSections.sourceKind,
            docKey: docSections.docKey,
            parentType: docSections.parentType,
            parentId: docSections.parentId,
            kitId: docSections.kitId,
            kitVersionId: docSections.kitVersionId,
            kitmanVersion: docSections.kitmanVersion,
            title: docSections.title,
            link: docSections.link,
            body: docSections.body,
            contentHash: docSections.contentHash,
            slicerVersion: docSections.slicerVersion,
            updatedAt: docSections.updatedAt
          })
          .from(docSections)
          .where(eq(docSections.kitVersionId, oldVersionId))

        if (sections.length > 0) yield* tx.delete(docSections).where(eq(docSections.kitVersionId, oldVersionId))

        const updated = yield* tx
          .update(kitVersions)
          .set({ id: kitVersionId })
          .where(eq(kitVersions.id, oldVersionId))
          .returning({ status: kitVersions.status })

        if (sections.length > 0)
          yield* tx.insert(docSections).values(
            sections.map(section => {
              const docKey = section.docKey.startsWith(`${oldVersionId}:`)
                ? `${kitVersionId}:${section.docKey.slice(oldVersionId.length + 1)}`
                : section.docKey

              return { ...section, id: id(`doc/${section.sourceKind}/${docKey}`), docKey, kitVersionId }
            })
          )

        return updated
      })
    )

    if (installed.length !== 1 || installed[0]?.status !== 'current')
      return yield* new QaSeedFailed({ message: `${build.name} was not installed into the QA Workspace` })

    yield* db
      .update(auditEvents)
      .set({ id: id('audit/kit.installed') })
      .where(and(eq(auditEvents.workspaceId, workspaceId), eq(auditEvents.action, 'kit.installed')))

    const pins = yield* kitPins(db, { workspaceId })

    return {
      /** What a Run of the Loop records of the version it was admitted with. */
      loop: (loopId: string) =>
        Effect.gen(function* () {
          const loop = build.declarations.loops.find(declared => declared.id === loopId)

          if (loop === undefined)
            return yield* new QaSeedFailed({ message: `${build.name} declares no ${loopId} Loop` })

          return {
            loopId,
            kitVersionId,
            kitBundleDigest: build.digest,
            kitPinsJson: pins,
            loopLayer: 'workspace' as const,
            loopVersion: loop.version ?? null,
            role: loop.role ?? null,
            grantedCapabilities: [...loop.capabilities]
          }
        })
    }
  })

export type QaKit = Effect.Success<ReturnType<typeof installQaKit>>
