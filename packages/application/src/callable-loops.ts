import { callableLoopOf, launchInputSchema, LoopLayers, manifestCapabilities, resolveLayered } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from './db'
import { declaredSecrets, loopListings, type LoopScope } from './loop-catalog'
import type { Transaction } from './program-journal'
import { servesLoop } from './kit-compatibility'
import { secretsWithoutValue } from './secret.store'

/** The Loop that proposes a host a person allowed as a change to a repository's `kitman.config.ts`; only Kitman starts it. */
export const allowHostLoop = 'allow-host'

const inputProperties = (manifest: JsonValue) => {
  const schema = RuntimeType.isJsonObject(manifest) ? manifest.input : undefined

  return launchInputSchema(RuntimeType.isJsonObject(schema) ? schema : {}).properties
}

/** Input fields a Loop now reads from `runContext`, which Kitman still fills for a Loop built before 0.15.0. */
export const retiredInputFields = (manifest: JsonValue) => {
  const properties = inputProperties(manifest)

  return ['releaseWhen', 'continuing'].filter(field => properties[field] !== undefined)
}

/** A Loop that takes a `releaseScope` releases what it is given, as Release does. */
export const declaresReleaseScope = (manifest: JsonValue) => inputProperties(manifest).releaseScope !== undefined

/**
 * The Loops a Run granted `granted` may start by id in its Workspace and Team: each one resolves there, needs no
 * capability the Run lacks or host Step this Kitman does not serve, and has a value for every Secret it reads.
 */
export const callableLoops = (
  db: KitmanDbValue | Transaction,
  scope: LoopScope & { readonly granted: readonly string[] }
) =>
  Effect.gen(function* () {
    const listings = yield* loopListings(db, scope)
    const ids = [...new Set(LoopLayers.flatMap(layer => listings[layer].map(listing => listing.id)))].sort()

    const granted = ids.flatMap(id => {
      const found = resolveLayered(id, listings)
      const manifest = found?.entry.manifest

      if (id === allowHostLoop || found === undefined || !RuntimeType.isJsonObject(manifest)) return []

      return manifestCapabilities(manifest).every(capability => scope.granted.includes(capability))
        ? [{ loop: callableLoopOf(id, manifest), layer: found.layer, manifest }]
        : []
    })

    const startable = yield* Effect.filter(granted, ({ layer, manifest }) =>
      Effect.flatMap(servesLoop(manifest), served =>
        served
          ? Effect.map(
              secretsWithoutValue(
                db,
                { workspaceId: scope.workspaceId, teamId: scope.teamId, layer },
                declaredSecrets(manifest)
              ),
              missing => missing.length === 0
            )
          : Effect.succeed(false)
      )
    )

    return startable.map(({ loop }) => loop)
  })
