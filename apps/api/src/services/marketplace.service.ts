import { addToMarketplace, ForgeWrites, KitmanDb, listMarketplace, KitStore } from '@kitman/application'
import {
  MarketplaceReferences,
  officialMarketplaceReferences,
  type MarketplaceAdd,
  type MarketplaceItem,
  type MarketplaceItemKind,
  type MarketplaceList,
  type MarketplaceReference
} from '@kitman/core'
import * as Config from 'effect/Config'
import * as Context from 'effect/Context'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type { ActorContext } from '../auth/actor-context'
import { kitActor, WorkspaceAccessService } from './workspace-access.service'

export const referencesSetting = 'KITMAN_MARKETPLACE_REFERENCES'

export class MarketplaceReferencesInvalid extends Data.TaggedError('MarketplaceReferencesInvalid')<{
  readonly message: string
}> {}

/** Kitman's references, and the operator's from the JSON file `KITMAN_MARKETPLACE_REFERENCES` names. */
export class MarketplaceCatalog extends Context.Service<MarketplaceCatalog, readonly MarketplaceReference[]>()(
  'MarketplaceCatalog'
) {}

/** Fails the start on a file it cannot read or decode, naming the entry; never an empty list instead. */
export const MarketplaceCatalogLive = Layer.effect(MarketplaceCatalog)(
  Effect.gen(function* () {
    const path = yield* Config.option(Config.String(referencesSetting))

    if (Option.isNone(path)) return officialMarketplaceReferences

    const invalid = (reason: string) =>
      new MarketplaceReferencesInvalid({ message: `${referencesSetting} names ${path.value}, which ${reason}` })

    const text = yield* (yield* FileSystem.FileSystem)
      .readFileString(path.value)
      .pipe(Effect.mapError(error => invalid(`cannot be read: ${error.message}`)))

    const extra = yield* Schema.decodeEffect(Schema.fromJsonString(MarketplaceReferences))(text).pipe(
      Effect.mapError(error => invalid(`is not a list of Marketplace references: ${error.message}`))
    )

    const all = [...officialMarketplaceReferences, ...extra]

    const repeated = all.find((reference, index) => all.findIndex(other => other.id === reference.id) !== index)

    if (repeated !== undefined) return yield* invalid(`lists ${repeated.id} more than once`)

    return all
  }).pipe(Effect.orDie)
)

export class MarketplaceService extends Context.Service<
  MarketplaceService,
  {
    readonly list: (
      actor: ActorContext,
      workspaceId: string,
      query: {
        readonly teamId?: string | undefined
        readonly q?: string | undefined
        readonly kind?: MarketplaceItemKind | undefined
      }
    ) => Effect.Effect<MarketplaceList, Error>
    readonly add: (
      actor: ActorContext,
      workspaceId: string,
      input: MarketplaceAdd
    ) => Effect.Effect<MarketplaceItem, Error>
  }
>()('MarketplaceService') {}

export const MarketplaceServiceLive = Layer.effect(MarketplaceService)(
  Effect.gen(function* () {
    const access = yield* WorkspaceAccessService
    const db = yield* KitmanDb
    const forges = yield* ForgeWrites
    const store = yield* KitStore
    const references = yield* MarketplaceCatalog

    const provided = <A, E>(effect: Effect.Effect<A, E, KitmanDb | ForgeWrites | KitStore>) =>
      effect.pipe(
        Effect.provideService(KitmanDb, db),
        Effect.provideService(ForgeWrites, forges),
        Effect.provideService(KitStore, store)
      )

    return MarketplaceService.of({
      list: (actor, workspaceId, query) =>
        Effect.gen(function* () {
          yield* kitActor(actor, workspaceId, query.teamId).pipe(Effect.provideService(WorkspaceAccessService, access))

          return yield* provided(listMarketplace({ workspaceId, references, ...query }))
        }),
      add: (actor, workspaceId, input) =>
        Effect.gen(function* () {
          const adder = yield* kitActor(actor, workspaceId, input.teamId).pipe(
            Effect.provideService(WorkspaceAccessService, access)
          )

          return yield* provided(addToMarketplace({ workspaceId, ...input, actor: adder, references }))
        })
    })
  })
)
