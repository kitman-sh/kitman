import {
  createId,
  redactCutSecretValues,
  redactSecretValues,
  type ActorType,
  type LoopLayer,
  type Redact,
  type SecretDestination,
  type SecretSummary
} from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { currentDate } from '@kitman/core/time'
import { auditEvents, registryConnections, repoTokens, teams, runSecretDeliveries, runs, secrets } from '@kitman/db'
import { and, asc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, type KitmanDbValue } from './db'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import { declaredSecrets, runManifest } from './loop-catalog'
import type { Transaction } from './program-journal'
import { SecretKeyring } from './secret-keyring'

/** Who changes a Secret, with their Workspace role. */
export type SecretActor = {
  readonly actorType: ActorType
  readonly actorId: string
  readonly workspaceRole?: string
}

/** A Workspace's Secrets, or one of its Teams' when `teamId` is given. */
export type SecretScopeRef = { readonly workspaceId: string; readonly teamId?: string }

/**
 * Where a Run's Loop reads its Secrets: a Team Kit's Loop only from its Team, any other from its Team
 * and then the Workspace. Without a Team, only the Workspace's.
 */
export type SecretSource = {
  readonly workspaceId: string
  readonly teamId?: string | undefined
  readonly layer: LoopLayer | null
}

type Reader = KitmanDbValue | Transaction

/** Each named Secret's row in `source`, the Team's before the Workspace's. */
const resolveSecrets = (db: Reader, source: SecretSource, names: readonly string[]) =>
  Effect.gen(function* () {
    if (names.length === 0) return new Map<string, typeof secrets.$inferSelect>()

    const rows = yield* db
      .select()
      .from(secrets)
      .where(
        and(
          eq(secrets.workspaceId, source.workspaceId),
          inArray(secrets.name, [...names]),
          or(
            source.teamId === undefined ? undefined : eq(secrets.teamId, source.teamId),
            source.layer === 'team' ? undefined : isNull(secrets.teamId)
          ) ?? sql`false`
        )
      )

    return new Map(
      names.flatMap(name => {
        const row =
          rows.find(found => found.name === name && found.teamId !== null) ?? rows.find(found => found.name === name)

        return row === undefined ? [] : [[name, row] as const]
      })
    )
  })

/** The named Secrets with no value in `source`. */
export const secretsWithoutValue = (db: Reader, source: SecretSource, names: readonly string[]) =>
  Effect.map(resolveSecrets(db, source, names), found => names.filter(name => !found.has(name)))

export interface SecretStoreValue {
  /** Sets or replaces a Secret; any Workspace member for a Team, an owner or admin for the Workspace. */
  readonly set: (
    input: SecretScopeRef & {
      readonly name: string
      readonly value: Redacted.Redacted<string>
      /** Where a Step's reference may be swapped for its value; a replaced Secret keeps its hosts when left out. */
      readonly hosts?: readonly string[]
      readonly actor: SecretActor
    }
  ) => Effect.Effect<SecretSummary, Error>
  readonly remove: (
    input: SecretScopeRef & { readonly name: string; readonly actor: SecretActor }
  ) => Effect.Effect<void, Error>
  /** Names and metadata, never values: every Secret of the Workspace, or only the given Team's. */
  readonly list: (scope: SecretScopeRef) => Effect.Effect<readonly SecretSummary[], Error>
  /**
   * The values of the named Secrets a Run reads, by the layer rule; each delivery is audited, without values. A name
   * with no value fails.
   */
  readonly deliver: (input: SecretDelivery) => Effect.Effect<ReadonlyMap<string, Redacted.Redacted<string>>, Error>
  /** As `deliver`, with whose each Secret is, its hosts and the version delivered, from the same rows. */
  readonly deliverToStep: (input: SecretDelivery) => Effect.Effect<
    {
      readonly values: ReadonlyMap<string, Redacted.Redacted<string>>
      readonly destinations: ReadonlyMap<string, SecretDestination>
    },
    Error
  >
  /**
   * As `deliver`, judging each name alone: delivers those with a value and a host to go to, and names the rest. Only what
   * it delivers is opened and audited.
   */
  readonly deliverEach: (input: SecretDelivery & { readonly names: readonly string[] }) => Effect.Effect<
    {
      readonly values: ReadonlyMap<string, Redacted.Redacted<string>>
      readonly missing: readonly string[]
      readonly withoutHosts: readonly string[]
    },
    Error
  >
  /** The version of each of `names` the Run would be given, by name; one with no value is left out. */
  readonly versions: (input: {
    readonly runId: string
    readonly names: readonly string[]
  }) => Effect.Effect<Readonly<Record<string, string>>, Error>
  /** Those of the `held` Secrets whose version is no longer set in the Run's Team or Workspace: deleted or replaced. */
  readonly revoked: (input: {
    readonly runId: string
    readonly held: readonly { readonly name: string; readonly version: string }[]
  }) => Effect.Effect<readonly string[], Error>
  /** Replaces the Secret values a Run's Loop declares, and any delivered to it before, in JSON about to be stored. */
  readonly redactor: (runId: string) => Effect.Effect<Redact, Error>
  /** As `redactor`, for text cut from the end of a longer one, such as what a program wrote last. */
  readonly cutRedactor: (runId: string) => Effect.Effect<(text: string) => string, Error>
  /** Re-wraps every data key that the keyring's first key does not wrap, Registry Connections' too; returns how many. */
  readonly rewrapAll: Effect.Effect<number, Error>
}

type SecretDelivery = {
  readonly runId: string
  /** Every Secret the Run's Loop declares when left out. */
  readonly names?: readonly string[]
  /** Secrets delivered when they have a value and left out when they have none, such as those a Kit's MCP servers read. */
  readonly ifSet?: readonly string[]
  /** The Runner they go to. */
  readonly runnerId: string
  /** `program`, or the agent Step that receives them. */
  readonly recipient: string
}

/** Which value of a Secret a Step was given; replacing the Secret changes it. */
export const secretVersion = (row: { readonly ciphertext: string }) => digestSha256(row.ciphertext, 'hex')

export class SecretStore extends Context.Service<SecretStore, SecretStoreValue>()('SecretStore') {}

/** Why a Run gets no value for the `names`. */
export const secretsMissing = (names: readonly string[]) =>
  `No value in the Run's Team or Workspace for the Secrets ${names.join(', ')}`

/** What a ciphertext is bound to, so a value moved to another Secret does not decrypt. */
export const secretContext = (row: {
  readonly workspaceId: string
  readonly teamId: string | null
  readonly name: string
}) => `${row.workspaceId}/${row.teamId ?? ''}/${row.name}`

const summary = (row: typeof secrets.$inferSelect): SecretSummary => ({
  name: row.name,
  scope: row.teamId === null ? 'workspace' : 'team',
  ...(row.teamId === null ? undefined : { teamId: row.teamId }),
  hosts: row.hosts,
  setByActorType: row.setByActorType,
  setByActorId: row.setByActorId,
  setAt: row.setAt.toISOString()
})

const inScope = (scope: SecretScopeRef, name: string) =>
  and(
    eq(secrets.workspaceId, scope.workspaceId),
    scope.teamId === undefined ? isNull(secrets.teamId) : eq(secrets.teamId, scope.teamId),
    eq(secrets.name, name)
  )

const auditIn = (
  tx: Transaction,
  row: typeof secrets.$inferSelect,
  actor: SecretActor,
  action: 'secret.set' | 'secret.replaced' | 'secret.deleted'
) =>
  tx.insert(auditEvents).values({
    id: createId(),
    workspaceId: row.workspaceId,
    actorType: actor.actorType,
    actorId: actor.actorId,
    action,
    entityType: 'secret',
    entityId: row.id,
    metadataJson: { name: row.name, ...(row.teamId === null ? undefined : { teamId: row.teamId }) }
  })

const requireOwnerOrAdmin = (scope: SecretScopeRef, actor: SecretActor) =>
  scope.teamId === undefined && actor.workspaceRole !== 'owner' && actor.workspaceRole !== 'admin'
    ? Effect.fail(
        new ApplicationError('forbidden', "Only a Workspace owner or admin may change the Workspace's Secrets")
      )
    : Effect.void

export const SecretStoreLive = Layer.effect(
  SecretStore,
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const keyring = yield* SecretKeyring

    const requireTeam = (scope: SecretScopeRef) =>
      Effect.gen(function* () {
        if (scope.teamId === undefined) return

        const [team] = yield* db
          .select({ id: teams.id })
          .from(teams)
          .where(and(eq(teams.id, scope.teamId), eq(teams.organizationId, scope.workspaceId)))

        if (team === undefined) return yield* new ApplicationNotFoundError('Team not found')
      })

    /**
     * Opens the `named` Secrets, else those the Run's Loop declares, from where its Loop reads them, and those of `ifSet`
     * that have a value anywhere in the Run's Owner chain, as Kit MCP servers read them.
     */
    const rowsForRun = (runId: string, named?: readonly string[], ifSet: readonly string[] = []) =>
      Effect.gen(function* () {
        const [run] = yield* db.select().from(runs).where(eq(runs.id, runId))

        if (run === undefined) return yield* new ApplicationNotFoundError('Run not found')
        const names = named ?? declaredSecrets(yield* runManifest(db, run))
        const source = { ...run, teamId: run.teamId ?? undefined }
        const own = yield* resolveSecrets(db, { ...source, layer: run.loopLayer }, names)

        const kits = yield* resolveSecrets(
          db,
          { ...source, layer: null },
          ifSet.filter(name => !names.includes(name))
        )

        const found = new Map([...kits, ...own])

        return { run, names, found }
      })

    const openRows = (rows: readonly (typeof secrets.$inferSelect)[]) =>
      Effect.map(
        Effect.forEach(rows, row =>
          Effect.map(keyring.open(row, secretContext(row)), value => [row.name, value] as const)
        ),
        opened => new Map(opened)
      )

    const openForRun = (runId: string, named?: readonly string[], ifSet: readonly string[] = []) =>
      Effect.gen(function* () {
        const { run, names, found } = yield* rowsForRun(runId, named, ifSet)

        return { run, names, found: [...found.values()], opened: yield* openRows([...found.values()]) }
      })

    /** The values of the Secrets a Run's Loop declares, and of any delivered to it before. */
    const redactedValues = (runId: string) =>
      Effect.gen(function* () {
        const { opened } = yield* openForRun(runId)
        const delivered = yield* db.select().from(runSecretDeliveries).where(eq(runSecretDeliveries.runId, runId))

        const earlier = yield* Effect.forEach(delivered, row =>
          Effect.map(keyring.open(row, secretContext(row)), value => [row.name, Redacted.value(value)] as const)
        )

        return [...[...opened].map(([name, value]) => [name, Redacted.value(value)] as const), ...earlier]
      })

    /** Audits what a Runner is given, without values, and keeps it sealed for the Run's redactor. */
    const recordDelivery = (
      input: SecretDelivery,
      run: typeof runs.$inferSelect,
      delivered: readonly (typeof secrets.$inferSelect)[]
    ) =>
      Effect.gen(function* () {
        yield* db.insert(auditEvents).values({
          id: createId(),
          workspaceId: run.workspaceId,
          actorType: 'runner',
          actorId: input.runnerId,
          action: 'secret.delivered',
          entityType: 'run',
          entityId: input.runId,
          metadataJson: { secrets: delivered.map(row => row.name), recipient: input.recipient }
        })

        if (delivered.length > 0)
          yield* db
            .insert(runSecretDeliveries)
            .values(
              delivered.map(row => ({
                id: createId(),
                runId: run.id,
                workspaceId: row.workspaceId,
                teamId: row.teamId,
                name: row.name,
                ciphertext: row.ciphertext,
                wrappedKey: row.wrappedKey,
                keyId: row.keyId
              }))
            )
            .onConflictDoNothing()
      })

    const deliverRows = (input: SecretDelivery) =>
      Effect.gen(function* () {
        const { run, names: required, found, opened } = yield* openForRun(input.runId, input.names, input.ifSet)
        const missing = required.filter(name => !opened.has(name))

        if (missing.length > 0) return yield* new ApplicationError('secret_missing', secretsMissing(missing))

        yield* recordDelivery(input, run, found)

        return { found, opened }
      })

    return SecretStore.of({
      set: input =>
        Effect.gen(function* () {
          yield* requireOwnerOrAdmin(input, input.actor)
          yield* requireTeam(input)

          const teamId = input.teamId ?? null
          const sealed = yield* keyring.seal(input.value, secretContext({ ...input, teamId }))

          const changed = {
            ...sealed,
            ...(input.hosts === undefined ? undefined : { hosts: [...new Set(input.hosts)] }),
            setByActorType: input.actor.actorType,
            setByActorId: input.actor.actorId,
            setAt: yield* currentDate
          }

          return yield* db.transaction(tx =>
            Effect.gen(function* () {
              const [existing] = yield* tx.select({ id: secrets.id }).from(secrets).where(inScope(input, input.name))

              const [row] =
                existing === undefined
                  ? yield* tx
                      .insert(secrets)
                      .values({
                        id: createId(),
                        workspaceId: input.workspaceId,
                        teamId,
                        name: input.name,
                        ...changed
                      })
                      .returning()
                  : yield* tx.update(secrets).set(changed).where(eq(secrets.id, existing.id)).returning()

              if (row === undefined) return yield* new ApplicationNotFoundError('Secret not found')

              yield* auditIn(tx, row, input.actor, existing === undefined ? 'secret.set' : 'secret.replaced')

              return summary(row)
            })
          )
        }),
      remove: input =>
        Effect.gen(function* () {
          yield* requireOwnerOrAdmin(input, input.actor)

          yield* db.transaction(tx =>
            Effect.gen(function* () {
              const [removed] = yield* tx.delete(secrets).where(inScope(input, input.name)).returning()

              if (removed === undefined) return yield* new ApplicationNotFoundError('Secret not found')

              yield* auditIn(tx, removed, input.actor, 'secret.deleted')
            })
          )
        }),
      list: scope =>
        db
          .select()
          .from(secrets)
          .where(
            and(
              eq(secrets.workspaceId, scope.workspaceId),
              scope.teamId === undefined ? undefined : eq(secrets.teamId, scope.teamId)
            )
          )
          .orderBy(asc(secrets.teamId), asc(secrets.name))
          .pipe(Effect.map(rows => rows.map(summary))),
      deliver: input => Effect.map(deliverRows(input), delivered => delivered.opened),
      deliverToStep: input =>
        Effect.map(deliverRows(input), ({ found, opened }) => ({
          values: opened,
          destinations: new Map(
            found.map(row => [
              row.name,
              {
                scope: row.teamId === null ? ('workspace' as const) : ('team' as const),
                hosts: row.hosts,
                version: secretVersion(row)
              }
            ])
          )
        })),
      deliverEach: input =>
        Effect.gen(function* () {
          const { run, names, found } = yield* rowsForRun(input.runId, [...new Set(input.names)])
          const bound = [...found.values()].filter(row => row.hosts.length > 0)
          const values = yield* openRows(bound)

          if (bound.length > 0) yield* recordDelivery(input, run, bound)

          return {
            values,
            missing: names.filter(name => !found.has(name)),
            withoutHosts: names.filter(name => found.get(name)?.hosts.length === 0)
          }
        }),
      versions: ({ runId, names }) =>
        Effect.map(rowsForRun(runId, names), ({ found }) =>
          Object.fromEntries([...found].map(([name, row]) => [name, secretVersion(row)]))
        ),
      revoked: input =>
        Effect.gen(function* () {
          if (input.held.length === 0) return []
          const [run] = yield* db.select().from(runs).where(eq(runs.id, input.runId))

          if (run === undefined) return yield* new ApplicationNotFoundError('Run not found')

          const rows = yield* db
            .select({ name: secrets.name, ciphertext: secrets.ciphertext })
            .from(secrets)
            .where(
              and(
                eq(secrets.workspaceId, run.workspaceId),
                inArray(secrets.name, [...new Set(input.held.map(secret => secret.name))]),
                or(isNull(secrets.teamId), run.teamId === null ? undefined : eq(secrets.teamId, run.teamId))
              )
            )

          const set = new Set(rows.map(row => `${row.name}/${secretVersion(row)}`))

          return input.held.filter(secret => !set.has(`${secret.name}/${secret.version}`)).map(secret => secret.name)
        }),
      redactor: runId => Effect.map(redactedValues(runId), redactSecretValues),
      cutRedactor: runId => Effect.map(redactedValues(runId), redactCutSecretValues),
      rewrapAll: Effect.gen(function* () {
        let rewrapped = 0
        const wrapping = yield* keyring.wrappingKeyId

        for (const table of [secrets, runSecretDeliveries, registryConnections, repoTokens]) {
          // A data key already under the first key needs nothing, so a release with no rotation reads no row.
          for (const row of yield* db.select().from(table).where(ne(table.keyId, wrapping))) {
            const next = yield* keyring.rewrap(row)

            if (Option.isNone(next)) continue

            // Only this sealed value: a replacement made meanwhile has its own data key.
            const updated = yield* db
              .update(table)
              .set({ wrappedKey: next.value.wrappedKey, keyId: next.value.keyId })
              .where(
                and(
                  eq(table.id, row.id),
                  eq(table.keyId, row.keyId),
                  eq(table.wrappedKey, row.wrappedKey),
                  eq(table.ciphertext, row.ciphertext)
                )
              )
              .returning({ id: table.id })

            rewrapped += updated.length
          }
        }

        return rewrapped
      })
    })
  })
)
