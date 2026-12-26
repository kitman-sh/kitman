import {
  addConfigReference,
  createId,
  ForgeLabels,
  referenceSource,
  repositoryKey,
  type ActorType,
  type KitInstall,
  type MarketplaceItem,
  type MarketplaceItemKind,
  type MarketplaceItemState,
  type MarketplaceReference
} from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { auditEvents, teams, marketplaceAdditions, kitResources, kitVersions, kits, repoBindings } from '@kitman/db'
import { and, desc, eq, inArray, isNull, or } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { KitmanDb, type KitmanDbValue } from './db'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import { ForgeWrites } from './host-effect'
import { KitStore, type KitActor } from './kit.store'
import type { ChangeRequestRepository } from './program-run.store'

type Target = { readonly workspaceId: string; readonly teamId?: string | undefined }

type Actor = { readonly actorType: ActorType; readonly actorId: string }

const refused = (message: string) => new ApplicationError('marketplace_refused', message)

const referenceItem = (reference: MarketplaceReference, status: MarketplaceItemState): MarketplaceItem => ({
  id: reference.id,
  kind: reference.kind,
  name: reference.name,
  publisher: reference.publisher,
  description: reference.description,
  category: reference.category,
  source: referenceSource(reference),
  reference: reference.source.type === 'npm' ? { type: 'npm', name: reference.package } : { type: 'git' },
  status
})

const installedState = (install: KitInstall): MarketplaceItemState => ({
  state: 'installed',
  ...(install.version === undefined ? undefined : { version: install.version }),
  ...(install.pinnedVersion === undefined ? undefined : { pinnedVersion: install.pinnedVersion }),
  ...(install.problem === undefined ? undefined : { problem: install.problem }),
  ...(install.actsFor === undefined ? undefined : { actsFor: install.actsFor })
})

/** Whether every Loop the reference provides resolves in the target's layers. */
const resolved = (db: KitmanDbValue, target: Target, reference: MarketplaceReference) =>
  Effect.gen(function* () {
    const ids = reference.loops.map(loop => loop.id)

    if (ids.length === 0) return false

    const rows = yield* db
      .select({ id: kitResources.resourceId })
      .from(kitResources)
      .where(
        and(
          eq(kitResources.kind, 'loop'),
          inArray(kitResources.resourceId, ids),
          or(
            isNull(kitResources.workspaceId),
            and(
              eq(kitResources.workspaceId, target.workspaceId),
              target.teamId === undefined
                ? isNull(kitResources.teamId)
                : or(isNull(kitResources.teamId), eq(kitResources.teamId, target.teamId))
            )
          )
        )
      )

    const found = new Set(rows.map(row => row.id))

    return ids.every(loop => found.has(loop))
  })

const inLayer = (target: Target) =>
  target.teamId === undefined
    ? and(eq(marketplaceAdditions.workspaceId, target.workspaceId), isNull(marketplaceAdditions.teamId))
    : eq(marketplaceAdditions.teamId, target.teamId)

const openAdditions = (db: KitmanDbValue, target: Target) =>
  db
    .select({ addition: marketplaceAdditions, binding: repoBindings })
    .from(marketplaceAdditions)
    .innerJoin(repoBindings, eq(repoBindings.id, marketplaceAdditions.repoBindingId))
    .where(and(inLayer(target), eq(marketplaceAdditions.status, 'open')))

type Binding = typeof repoBindings.$inferSelect

const forgeName = (binding: Binding) => (binding.provider === 'generic_git' ? 'git' : ForgeLabels[binding.provider])

const changeRequestRepository = (binding: Binding): ChangeRequestRepository | undefined =>
  binding.provider === 'generic_git'
    ? undefined
    : {
        workspaceId: binding.workspaceId,
        repoBindingId: binding.id,
        provider: binding.provider,
        host: binding.host,
        owner: binding.owner,
        name: binding.name,
        // Kitman does not record the provider's id; the path names the repository on every forge.
        providerRepositoryId: `${binding.owner}/${binding.name}`
      }

const openState = (addition: typeof marketplaceAdditions.$inferSelect, binding: Binding): MarketplaceItemState => ({
  state: 'merge_request_open',
  forge: forgeName(binding),
  ...(addition.changeRequestNumber === null ? undefined : { number: addition.changeRequestNumber }),
  ...(addition.changeRequestUrl === null ? undefined : { url: addition.changeRequestUrl })
})

const settle = (db: KitmanDbValue, additionId: string, status: 'added' | 'closed') =>
  Effect.gen(function* () {
    yield* db
      .update(marketplaceAdditions)
      .set({ status, updatedAt: yield* currentDate })
      .where(eq(marketplaceAdditions.id, additionId))
  })

/**
 * A reference's state in the target, settling its open addition: Added once its Loops resolve, Add again once the
 * forge reports the merge request closed unmerged. One forge read per open addition shown.
 */
const referenceState = (
  db: KitmanDbValue,
  target: Target,
  reference: MarketplaceReference,
  open: Effect.Success<ReturnType<typeof openAdditions>>
) =>
  Effect.gen(function* () {
    const pending = open.find(row => row.addition.itemId === reference.id)

    if (yield* resolved(db, target, reference)) {
      if (pending !== undefined) yield* settle(db, pending.addition.id, 'added')

      return { state: 'added' } as const
    }

    if (pending === undefined) return { state: 'add' } as const

    const repository = changeRequestRepository(pending.binding)

    const number = pending.addition.changeRequestNumber

    if (repository === undefined || number === null) return openState(pending.addition, pending.binding)

    const state = yield* ForgeWrites.use(forges => forges.configuration(repository)).pipe(
      Effect.flatMap(forge => forge.state(number)),
      Effect.orElseSucceed(() => 'open' as const)
    )

    if (state === 'closed' || state === null) {
      yield* settle(db, pending.addition.id, 'closed')

      return { state: 'add' } as const
    }

    return openState(pending.addition, pending.binding)
  })

const requireTeam = (db: KitmanDbValue, target: Target) =>
  Effect.gen(function* () {
    if (target.teamId === undefined) return 'the Workspace'

    const [team] = yield* db
      .select({ name: teams.name })
      .from(teams)
      .where(and(eq(teams.id, target.teamId), eq(teams.organizationId, target.workspaceId)))
      .limit(1)

    if (team === undefined) return yield* new ApplicationNotFoundError('Team not found')

    return team.name
  })

/** Every Marketplace item for the target, each with its state there. */
export const listMarketplace = (
  input: Target & {
    readonly references: readonly MarketplaceReference[]
    readonly q?: string | undefined
    readonly kind?: MarketplaceItemKind | undefined
  }
) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb

    yield* requireTeam(db, input)

    const words = input.q?.trim().toLowerCase() ?? ''

    const shown = <
      T extends {
        readonly name: string
        readonly description: string
        readonly publisher: string
        readonly category: string
      }
    >(
      kind: MarketplaceItemKind,
      item: T
    ) =>
      (input.kind === undefined || input.kind === kind) &&
      (words === '' ||
        [item.name, item.description, item.publisher, item.category].some(text => text.toLowerCase().includes(words)))

    const references = input.references.filter(reference => shown(reference.kind, reference))

    const open = references.length === 0 ? [] : yield* openAdditions(db, input)

    const installs = references.some(reference => reference.source.type === 'npm')
      ? yield* KitStore.use(store => store.installs(input))
      : []

    const referenceItems = yield* Effect.forEach(references, reference => {
      const install = installs.find(row => reference.source.type === 'npm' && row.name === reference.package)

      return install === undefined
        ? Effect.map(referenceState(db, input, reference, open), status => referenceItem(reference, status))
        : Effect.succeed(referenceItem(reference, installedState(install)))
    })

    return {
      items: referenceItems.toSorted((a, b) => a.name.localeCompare(b.name))
    }
  })

/** The repository the target layer's current configuration was deployed from, as the RepoBinding that holds it. */
const configuration = (db: KitmanDbValue, target: Target, layer: string) =>
  Effect.gen(function* () {
    const versions = yield* db
      .select({ repository: kitVersions.repository })
      .from(kitVersions)
      .innerJoin(kits, eq(kits.id, kitVersions.kitId))
      .where(
        and(
          eq(kitVersions.status, 'current'),
          eq(kits.workspaceId, target.workspaceId),
          target.teamId === undefined ? eq(kits.layer, 'workspace') : eq(kits.teamId, target.teamId)
        )
      )
      .orderBy(desc(kitVersions.deployedAt))

    const repositories = versions.flatMap(row => (row.repository === null ? [] : [repositoryKey(row.repository)]))

    if (repositories.length === 0)
      return yield* refused(`Deploy a Kit to ${layer} first: the Marketplace adds Loops through its configuration`)

    const bindings = yield* db
      .select()
      .from(repoBindings)
      .where(and(eq(repoBindings.workspaceId, target.workspaceId), eq(repoBindings.status, 'active')))

    const binding = repositories
      .map(key => bindings.find(row => repositoryKey(`${row.host}/${row.owner}/${row.name}`) === key))
      .find(row => row !== undefined)

    if (binding === undefined)
      return yield* refused(`${layer}'s configuration repository is not connected to this Workspace`)

    return binding
  })

const mergeRequestBody = (reference: MarketplaceReference, layer: string) =>
  [
    `Kitman opened this from the Marketplace to add ${reference.name} (${referenceSource(reference)}) to ${layer}.`,
    `It provides ${reference.loops.map(loop => `\`${loop.id}\``).join(', ')}. The Marketplace shows it as Added once a deploy holds them.`
  ].join('\n')

const addReference = (
  db: KitmanDbValue,
  input: Target & { readonly actor: Actor; readonly reference: MarketplaceReference }
) =>
  Effect.gen(function* () {
    const { reference } = input

    const layer = yield* requireTeam(db, input)

    const open = yield* openAdditions(db, input)

    const known = yield* referenceState(db, input, reference, open)

    if (known.state !== 'add') return referenceItem(reference, known)

    const binding = yield* configuration(db, input, layer)

    const repository = changeRequestRepository(binding)

    if (repository === undefined)
      return yield* refused(`${layer}'s configuration is a plain git repository, which can't open a merge request`)

    const forge = yield* ForgeWrites.use(forges => forges.configuration(repository))

    if (!forge.supported)
      return yield* refused(`${forge.forge} can't open a merge request for Kitman, so ${reference.name} can't be added`)

    const now = yield* currentDate

    const [claim] = yield* db
      .insert(marketplaceAdditions)
      .values({
        id: createId(),
        workspaceId: input.workspaceId,
        ...(input.teamId === undefined ? undefined : { teamId: input.teamId }),
        itemId: reference.id,
        repoBindingId: binding.id,
        status: 'open',
        addedByActorType: input.actor.actorType,
        addedByActorId: input.actor.actorId,
        createdAt: now,
        updatedAt: now
      })
      .onConflictDoNothing()
      .returning()

    if (claim === undefined)
      return referenceItem(reference, yield* referenceState(db, input, reference, yield* openAdditions(db, input)))

    const at = (file: string) =>
      binding.pathPrefix === null ? file : `${binding.pathPrefix.replace(/\/+$/u, '')}/${file}`

    const from = binding.defaultTargetBranch

    const opened = yield* Effect.gen(function* () {
      const packageJson = yield* forge.readText({ path: at('package.json'), ref: from })

      if (packageJson === undefined) return yield* refused(`${layer}'s configuration has no package.json on ${from}`)

      const edit = addConfigReference(
        { packageJson, config: yield* forge.readText({ path: at('kitman.config.ts'), ref: from }) },
        reference
      )

      if (!edit.placed)
        return yield* refused(
          `Kitman finds no defineKit call in ${layer}'s kitman.config.ts, so it cannot extend ${reference.name} there; import the default export of '${reference.package}' and add it to its extends by hand`
        )

      if (edit.changes.length === 0)
        return yield* refused(
          `${layer}'s configuration already references ${reference.package}; deploy it to add ${reference.name}`
        )

      const branch = `kitman/add-${reference.id}-${createId().slice(-8)}`

      yield* forge.commit({
        branch,
        from,
        message: `Add ${reference.name} from the Marketplace`,
        changes: edit.changes.map(change => ({ path: at(change.path), content: change.content }))
      })

      return yield* forge.open({
        sourceBranch: branch,
        targetBranch: from,
        title: `Add ${reference.name}`,
        body: mergeRequestBody(reference, layer)
      })
    }).pipe(
      Effect.onError(() => Effect.ignore(db.delete(marketplaceAdditions).where(eq(marketplaceAdditions.id, claim.id))))
    )

    const [recorded] = yield* db
      .update(marketplaceAdditions)
      .set({
        changeRequestNumber: opened.number,
        ...(opened.url === undefined ? undefined : { changeRequestUrl: opened.url }),
        updatedAt: yield* currentDate
      })
      .where(eq(marketplaceAdditions.id, claim.id))
      .returning()

    yield* db.insert(auditEvents).values({
      id: createId(),
      workspaceId: input.workspaceId,
      actorType: input.actor.actorType,
      actorId: input.actor.actorId,
      action: 'marketplace_merge_request_opened',
      entityType: 'marketplace_addition',
      entityId: claim.id,
      metadataJson: { itemId: reference.id, repoBindingId: binding.id, number: opened.number }
    })

    return referenceItem(reference, openState(recorded ?? claim, binding))
  })

/**
 * Adds a reference: an npm Kit is installed, or checked for a newer version when it already is; a git Kit opens a merge
 * request to the deployed Kit.
 */
export const addToMarketplace = (
  input: Target & {
    readonly actor: KitActor
    readonly kind: MarketplaceItemKind
    readonly id: string
    readonly references: readonly MarketplaceReference[]
  }
) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb

    yield* requireTeam(db, input)

    const reference = input.references.find(candidate => candidate.id === input.id)

    if (reference === undefined) return yield* new ApplicationNotFoundError('Marketplace item not found')

    if (reference.source.type === 'git') return yield* addReference(db, { ...input, reference })

    const install = yield* KitStore.use(store =>
      store.install({
        workspaceId: input.workspaceId,
        teamId: input.teamId,
        name: reference.package,
        actor: input.actor
      })
    )

    return referenceItem(reference, installedState(install))
  })
