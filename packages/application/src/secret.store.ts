import {
  createId,
  redactCutSecretValues,
  redactSecretValues,
  type ActorType,
  type LoopLayer,
  type Redact,
  type SecretDeployTarget,
  type SecretDestination,
  type SecretSummary
} from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { currentDate } from '@kitman/core/time'
import {
  auditEvents,
  registryConnections,
  repoBindings,
  repoTokens,
  teams,
  runSecretDeliveries,
  runs,
  runVerifications,
  secrets,
  workUnits
} from '@kitman/db'
import { and, asc, eq, gt, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, type KitmanDbValue } from './db'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import { declaredSecrets, runManifest } from './loop-catalog'
import { approvedDeploy, deployTargetRead, isNamedDeploy } from './named-deploys'
import type { Transaction } from './program-run/agent-step-unit'
import { SecretKeyring } from './secret-keyring'

/** Who changes a Secret, with their Workspace role. */
export type SecretActor = {
  readonly actorType: ActorType
  readonly actorId: string
  readonly workspaceRole?: string
}

/** A Workspace's Secrets, or one of its Teams' when `teamId` is given. */
export type SecretScopeRef = { readonly workspaceId: string; readonly teamId?: string }

/** One Secret: a scope's own of that name, or the scope's for a Deploy Target. */
export type SecretRef = SecretScopeRef & { readonly name: string; readonly deployTarget?: SecretDeployTarget }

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

type SecretRow = typeof secrets.$inferSelect

const readableIn = (source: SecretSource) =>
  and(
    eq(secrets.workspaceId, source.workspaceId),
    or(
      source.teamId === undefined ? undefined : eq(secrets.teamId, source.teamId),
      source.layer === 'team' ? undefined : isNull(secrets.teamId)
    ) ?? sql`false`
  )

/** One row for each name, the Team's before the Workspace's. */
const nearest = (rows: readonly SecretRow[], names: readonly string[]) =>
  new Map(
    names.flatMap(name => {
      const row =
        rows.find(found => found.name === name && found.teamId !== null) ?? rows.find(found => found.name === name)

      return row === undefined ? [] : [[name, row] as const]
    })
  )

/** Each named Secret's row in `source`; never one set for a Deploy Target. */
const resolveSecrets = (db: Reader, source: SecretSource, names: readonly string[]) =>
  Effect.gen(function* () {
    if (names.length === 0) return new Map<string, SecretRow>()

    const rows = yield* db
      .select()
      .from(secrets)
      .where(and(readableIn(source), inArray(secrets.name, [...names]), isNull(secrets.deployTarget)))

    return nearest(rows, names)
  })

/** The named Secrets with no value in `source`. */
export const secretsWithoutValue = (db: Reader, source: SecretSource, names: readonly string[]) =>
  Effect.map(resolveSecrets(db, source, names), found => names.filter(name => !found.has(name)))

export interface SecretStoreValue {
  /**
   * Sets or replaces a Secret; any Workspace member for a Team, an owner or admin for the Workspace or a Deploy Target,
   * whose deploys then get it without asking again.
   */
  readonly set: (
    input: SecretRef & {
      readonly value: Redacted.Redacted<string>
      /** Where a Step's reference may be swapped for its value; a replaced Secret keeps its hosts when left out. */
      readonly hosts?: readonly string[]
      readonly actor: SecretActor
    }
  ) => Effect.Effect<SecretSummary, Error>
  readonly remove: (input: SecretRef & { readonly actor: SecretActor }) => Effect.Effect<void, Error>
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
  /**
   * Every Secret set for the Deploy Target of a deploy Runner `runnerId` holds, by the layer rule, and audited; none when
   * none is set. It fails unless the target names the Runner and a person approved the deploy's files.
   */
  readonly deliverToDeploy: (input: {
    readonly verificationId: string
    readonly runnerId: string
  }) => Effect.Effect<ReadonlyMap<string, Redacted.Redacted<string>>, Error>
  /** Those of the `held` Secrets whose version is no longer set in the Run's Team or Workspace: deleted or replaced. */
  readonly revoked: (input: {
    readonly runId: string
    readonly held: readonly { readonly name: string; readonly version: string }[]
  }) => Effect.Effect<readonly string[], Error>
  /** Replaces the Secret values a Run's Loop declares, and any delivered to it before, in JSON about to be stored. */
  readonly redactor: (runId: string) => Effect.Effect<Redact, Error>
  /** As `redactor`, reading the Run and its Secrets through `tx` (including uncommitted Run rows). */
  readonly redactorIn: (tx: Transaction, runId: string) => Effect.Effect<Redact, Error>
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
  readonly deployRepoBindingId: string | null
  readonly deployTarget: string | null
}) =>
  [
    row.workspaceId,
    row.teamId ?? '',
    row.name,
    ...(row.deployTarget === null ? [] : [row.deployRepoBindingId, row.deployTarget])
  ].join('/')

/** A Deploy Target as a Secret's row names it; nulls for any other Secret. */
export const deployColumns = (deployTarget: SecretDeployTarget | undefined) => ({
  deployRepoBindingId: deployTarget?.repoBindingId ?? null,
  deployTarget: deployTarget?.target ?? null
})

const summary = (row: SecretRow): SecretSummary => ({
  name: row.name,
  scope: row.teamId === null ? 'workspace' : 'team',
  ...(row.teamId === null ? undefined : { teamId: row.teamId }),
  hosts: row.hosts,
  ...(row.deployRepoBindingId === null || row.deployTarget === null
    ? undefined
    : { deployTarget: { repoBindingId: row.deployRepoBindingId, target: row.deployTarget } }),
  setByActorType: row.setByActorType,
  setByActorId: row.setByActorId,
  setAt: row.setAt.toISOString()
})

/** The one Secret `ref` names. */
export const isSecret = ({ workspaceId, teamId, name, deployTarget }: SecretRef) =>
  and(
    eq(secrets.workspaceId, workspaceId),
    teamId === undefined ? isNull(secrets.teamId) : eq(secrets.teamId, teamId),
    eq(secrets.name, name),
    deployTarget === undefined
      ? isNull(secrets.deployTarget)
      : and(eq(secrets.deployRepoBindingId, deployTarget.repoBindingId), eq(secrets.deployTarget, deployTarget.target))
  )

const auditIn = (
  tx: Transaction,
  row: SecretRow,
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
    metadataJson: {
      name: row.name,
      ...(row.teamId === null ? undefined : { teamId: row.teamId }),
      ...(row.deployTarget === null
        ? undefined
        : { repoBindingId: row.deployRepoBindingId, deployTarget: row.deployTarget })
    }
  })

/** Fails unless the actor may change a Secret of this scope or Deploy Target. */
export const requireSecretChanger = (
  { teamId, deployTarget }: Pick<SecretRef, 'teamId' | 'deployTarget'>,
  { workspaceRole }: Pick<SecretActor, 'workspaceRole'>
) =>
  (teamId !== undefined && deployTarget === undefined) || workspaceRole === 'owner' || workspaceRole === 'admin'
    ? Effect.void
    : Effect.fail(
        new ApplicationError(
          'forbidden',
          `Only a Workspace owner or admin may change ${deployTarget === undefined ? "the Workspace's" : "a Deploy Target's"} Secrets`
        )
      )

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

    const requireRepository = ({ workspaceId, deployTarget }: SecretRef) =>
      Effect.gen(function* () {
        if (deployTarget === undefined) return

        const [binding] = yield* db
          .select({ id: repoBindings.id })
          .from(repoBindings)
          .where(and(eq(repoBindings.id, deployTarget.repoBindingId), eq(repoBindings.workspaceId, workspaceId)))

        if (binding === undefined) return yield* new ApplicationNotFoundError('Repository not found')
      })

    /**
     * Opens the `named` Secrets, else those the Run's Loop declares, from where its Loop reads them, and those of `ifSet`
     * that have a value anywhere in the Run's Owner chain, as Kit MCP servers read them.
     */
    const rowsForRun = (reader: Reader, runId: string, named?: readonly string[], ifSet: readonly string[] = []) =>
      Effect.gen(function* () {
        const [run] = yield* reader.select().from(runs).where(eq(runs.id, runId))

        if (run === undefined) return yield* new ApplicationNotFoundError('Run not found')
        const names = named ?? declaredSecrets(yield* runManifest(reader, run))
        const source = { ...run, teamId: run.teamId ?? undefined }
        const own = yield* resolveSecrets(reader, { ...source, layer: run.loopLayer }, names)

        const kits = yield* resolveSecrets(
          reader,
          { ...source, layer: null },
          ifSet.filter(name => !names.includes(name))
        )

        const found = new Map([...kits, ...own])

        return { run, names, found }
      })

    const openRows = (rows: readonly SecretRow[]) =>
      Effect.map(
        Effect.forEach(rows, row =>
          Effect.map(keyring.open(row, secretContext(row)), value => [row.name, value] as const)
        ),
        opened => new Map(opened)
      )

    const openForRun = (reader: Reader, runId: string, named?: readonly string[], ifSet: readonly string[] = []) =>
      Effect.gen(function* () {
        const { run, names, found } = yield* rowsForRun(reader, runId, named, ifSet)

        return { run, names, found: [...found.values()], opened: yield* openRows([...found.values()]) }
      })

    /** The values of the Secrets a Run's Loop declares, and of any delivered to it before. */
    const redactedValues = (reader: Reader, runId: string) =>
      Effect.gen(function* () {
        const { opened } = yield* openForRun(reader, runId)
        const delivered = yield* reader.select().from(runSecretDeliveries).where(eq(runSecretDeliveries.runId, runId))

        const earlier = yield* Effect.forEach(delivered, row =>
          Effect.map(keyring.open(row, secretContext(row)), value => [row.name, Redacted.value(value)] as const)
        )

        return [...[...opened].map(([name, value]) => [name, Redacted.value(value)] as const), ...earlier]
      })

    /** Records a delivery, without values, and keeps what was sent to redact it from what the Run stores. */
    const recordDelivery = (
      run: typeof runs.$inferSelect,
      rows: readonly SecretRow[],
      delivery: Pick<SecretDelivery, 'runnerId' | 'recipient'>
    ) =>
      Effect.gen(function* () {
        yield* db.insert(auditEvents).values({
          id: createId(),
          workspaceId: run.workspaceId,
          actorType: 'runner',
          actorId: delivery.runnerId,
          action: 'secret.delivered',
          entityType: 'run',
          entityId: run.id,
          metadataJson: { secrets: rows.map(row => row.name), recipient: delivery.recipient }
        })

        if (rows.length > 0)
          yield* db
            .insert(runSecretDeliveries)
            .values(
              rows.map(row => ({
                id: createId(),
                runId: run.id,
                workspaceId: row.workspaceId,
                teamId: row.teamId,
                name: row.name,
                deployRepoBindingId: row.deployRepoBindingId,
                deployTarget: row.deployTarget,
                ciphertext: row.ciphertext,
                wrappedKey: row.wrappedKey,
                keyId: row.keyId
              }))
            )
            .onConflictDoNothing()
      })

    const deliverToDeploy: SecretStoreValue['deliverToDeploy'] = ({ verificationId, runnerId }) =>
      Effect.gen(function* () {
        const now = yield* currentDate

        const [deploy] = yield* db
          .select({
            run: runs,
            repoBindingId: runVerifications.repoBindingId,
            target: deployTargetRead,
            approved: approvedDeploy(workUnits.id)
          })
          .from(workUnits)
          .innerJoin(runVerifications, eq(runVerifications.id, workUnits.id))
          .innerJoin(runs, eq(runs.id, workUnits.runId))
          .where(
            and(
              eq(workUnits.id, verificationId),
              eq(workUnits.kind, 'verification'),
              eq(workUnits.status, 'active'),
              eq(workUnits.leaseOwnerId, runnerId),
              gt(workUnits.leaseExpiresAt, now),
              isNamedDeploy(workUnits.id, runnerId)
            )
          )

        if (deploy?.approved !== true)
          return yield* new ApplicationError(
            'deploy_not_approved',
            deploy === undefined
              ? 'Only a Runner that holds a deploy to a target that names it gets the Secrets of the target'
              : `No person has approved the deploy files of ${deploy.target} as this deploy has them, so it gets no Secret`
          )

        const { run, repoBindingId, target } = deploy

        const rows = yield* db
          .select()
          .from(secrets)
          .where(
            and(
              readableIn({ ...run, teamId: run.teamId ?? undefined, layer: run.loopLayer }),
              eq(secrets.deployRepoBindingId, repoBindingId),
              eq(secrets.deployTarget, target)
            )
          )
          .orderBy(asc(secrets.name))

        const found = [
          ...nearest(
            rows,
            rows.map(row => row.name)
          ).values()
        ]

        const opened = yield* openRows(found)

        if (found.length > 0) yield* recordDelivery(run, found, { runnerId, recipient: `deploy to ${target}` })

        return opened
      })

    /** Of the names with no value, those that are set for a Deploy Target only. */
    const setForTargets = (run: typeof runs.$inferSelect, names: readonly string[]) =>
      Effect.map(
        db
          .selectDistinct({ name: secrets.name })
          .from(secrets)
          .where(
            and(
              readableIn({ ...run, teamId: run.teamId ?? undefined, layer: run.loopLayer }),
              inArray(secrets.name, [...names]),
              isNotNull(secrets.deployTarget)
            )
          )
          .orderBy(asc(secrets.name)),
        rows => rows.map(row => row.name)
      )

    const deliverRows = (input: SecretDelivery) =>
      Effect.gen(function* () {
        const { run, names: required, found, opened } = yield* openForRun(db, input.runId, input.names, input.ifSet)
        const missing = required.filter(name => !opened.has(name))

        if (missing.length > 0) {
          const kept = yield* setForTargets(run, missing)

          return yield* new ApplicationError(
            'secret_missing',
            [
              secretsMissing(missing),
              ...(kept.length === 0
                ? []
                : [`${kept.join(', ')} is set only for a Deploy Target, whose deploys alone get it`])
            ].join('. ')
          )
        }

        yield* recordDelivery(run, found, input)

        return { found, opened }
      })

    return SecretStore.of({
      set: input =>
        Effect.gen(function* () {
          yield* requireSecretChanger(input, input.actor)
          yield* requireTeam(input)
          yield* requireRepository(input)

          if (input.deployTarget !== undefined && (input.hosts ?? []).length > 0)
            return yield* new ApplicationError(
              'secret_hosts_refused',
              'A Secret for a Deploy Target takes no hosts: its deploys get the value itself'
            )

          const named = {
            workspaceId: input.workspaceId,
            teamId: input.teamId ?? null,
            name: input.name,
            ...deployColumns(input.deployTarget)
          }

          const sealed = yield* keyring.seal(input.value, secretContext(named))

          const changed = {
            ...sealed,
            ...(input.hosts === undefined ? undefined : { hosts: [...new Set(input.hosts)] }),
            setByActorType: input.actor.actorType,
            setByActorId: input.actor.actorId,
            setAt: yield* currentDate
          }

          return yield* db.transaction(tx =>
            Effect.gen(function* () {
              const [existing] = yield* tx.select({ id: secrets.id }).from(secrets).where(isSecret(input))

              const [row] =
                existing === undefined
                  ? yield* tx
                      .insert(secrets)
                      .values({ id: createId(), ...named, ...changed })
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
          yield* requireSecretChanger(input, input.actor)

          yield* db.transaction(tx =>
            Effect.gen(function* () {
              const [removed] = yield* tx.delete(secrets).where(isSecret(input)).returning()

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
          .orderBy(asc(secrets.teamId), asc(secrets.name), asc(secrets.deployRepoBindingId), asc(secrets.deployTarget))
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
          const { run, names, found } = yield* rowsForRun(db, input.runId, [...new Set(input.names)])
          const bound = [...found.values()].filter(row => row.hosts.length > 0)
          const values = yield* openRows(bound)

          if (bound.length > 0) yield* recordDelivery(run, bound, input)

          return {
            values,
            missing: names.filter(name => !found.has(name)),
            withoutHosts: names.filter(name => found.get(name)?.hosts.length === 0)
          }
        }),
      versions: ({ runId, names }) =>
        Effect.map(rowsForRun(db, runId, names), ({ found }) =>
          Object.fromEntries([...found].map(([name, row]) => [name, secretVersion(row)]))
        ),
      deliverToDeploy,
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
                isNull(secrets.deployTarget),
                or(isNull(secrets.teamId), run.teamId === null ? undefined : eq(secrets.teamId, run.teamId))
              )
            )

          const set = new Set(rows.map(row => `${row.name}/${secretVersion(row)}`))

          return input.held.filter(secret => !set.has(`${secret.name}/${secret.version}`)).map(secret => secret.name)
        }),
      redactor: runId => Effect.map(redactedValues(db, runId), redactSecretValues),
      redactorIn: (tx, runId) => Effect.map(redactedValues(tx, runId), redactSecretValues),
      cutRedactor: runId => Effect.map(redactedValues(db, runId), redactCutSecretValues),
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
