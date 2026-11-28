import { createId } from '@kitman/core'
import { wallClockMillis, toDate } from '@kitman/core/time'
import type { JsonValue } from '@kitman/core/runtime-type'
import { kitBundles, kits, kitVersions } from '@kitman/db'
import { and, eq, isNull, max } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { KitmanDb } from './db'

/** A Kit declaring one Loop, deployed again with each call; the newest is what admission pins. */
export const deployedLoop = (input: {
  readonly workspaceId: string
  /** Deploys to this Team's layer instead of the Workspace's. */
  readonly teamId?: string
  readonly digest: string
  readonly loopSlug: string
  readonly manifest: JsonValue
  readonly bundle: string
  /** The person its automatic starts act for. */
  readonly deployedForUserId?: string
  readonly agents?: Readonly<Record<string, JsonValue>>
}) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const name = `fixture-${input.loopSlug}`

    yield* db
      .insert(kitBundles)
      .values({ digest: input.digest, bundle: Buffer.from(input.bundle) })
      .onConflictDoNothing()

    const [existing] = yield* db
      .select({ id: kits.id })
      .from(kits)
      .where(
        and(
          eq(kits.workspaceId, input.workspaceId),
          input.teamId === undefined ? isNull(kits.teamId) : eq(kits.teamId, input.teamId),
          eq(kits.name, name)
        )
      )
      .limit(1)

    const kitId = existing?.id ?? createId()

    if (existing === undefined)
      yield* db.insert(kits).values({
        id: kitId,
        workspaceId: input.workspaceId,
        ...(input.teamId === undefined ? { layer: 'workspace' } : { teamId: input.teamId, layer: 'team' }),
        name
      })

    const [latest] = yield* db
      .select({ number: max(kitVersions.number) })
      .from(kitVersions)
      .where(eq(kitVersions.kitId, kitId))

    yield* db
      .update(kitVersions)
      .set({ status: 'superseded' })
      .where(and(eq(kitVersions.kitId, kitId), eq(kitVersions.status, 'current')))
    yield* db.insert(kitVersions).values({
      id: createId(),
      kitId,
      number: (latest?.number ?? 0) + 1,
      bundleDigest: input.digest,
      declarationsJson: { loops: [input.manifest], agents: input.agents ?? {} },
      protocolVersion: 1,
      clean: true,
      deployedByActorType: 'human',
      deployedByActorId: input.deployedForUserId ?? 'fixture',
      deployedForUserId: input.deployedForUserId ?? null,
      deployedAt: toDate(wallClockMillis()),
      status: 'current'
    })
  })
