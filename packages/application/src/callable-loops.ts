import { callableLoopOf, launchInputSchema, LoopLayers, manifestCapabilities, resolveLayered } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from './db'
import { declaredSecrets, loopListings, type LoopScope } from './loop-catalog'
import type { Transaction } from './program-journal'
import { secretsWithoutValue } from './secret.store'

/** Input fields Kitman once filled by name, which a Loop now reads from `runContext`. */
export const retiredInputFields = (manifest: JsonValue) => {
  const schema = RuntimeType.isJsonObject(manifest) ? manifest.input : undefined
  const { properties } = launchInputSchema(RuntimeType.isJsonObject(schema) ? schema : {})

  return ['releaseWhen', 'continuing'].filter(field => properties[field] !== undefined)
}

/**
 * The Loops a Run granted `granted` may start by id in its Workspace and Team: each one resolves there, declares no
 * retired Input field, needs no capability the Run lacks, and has a value for every Secret it reads.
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

      if (found === undefined || !RuntimeType.isJsonObject(manifest) || retiredInputFields(manifest).length > 0)
        return []

      return manifestCapabilities(manifest).every(capability => scope.granted.includes(capability))
        ? [{ loop: callableLoopOf(id, manifest), layer: found.layer, manifest }]
        : []
    })

    const startable = yield* Effect.filter(granted, ({ layer, manifest }) =>
      Effect.map(
        secretsWithoutValue(
          db,
          { workspaceId: scope.workspaceId, teamId: scope.teamId, layer },
          declaredSecrets(manifest)
        ),
        missing => missing.length === 0
      )
    )

    return startable.map(({ loop }) => loop)
  })
