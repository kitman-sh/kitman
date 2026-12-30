import {
  type BlockedPolicies,
  type ConversationGrant,
  type ConversationGrantSubject,
  converseCredentialMatches,
  converseCredentialStep,
  createId,
  decodeConversationGrant,
  journalSuccess,
  runFileReferences,
  validateAgentOutput,
  withPolicyBlock
} from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import { currentDate } from '@kitman/core/time'
import { memories, runConversations, runFiles, runs } from '@kitman/db'
import { and, asc, eq, inArray, isNull } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from './db'
import { ApplicationError, ApplicationNotFoundError, refuseClosed } from './errors'
import { leaseExpiry } from './lease'
import { resolveProgramAgent } from './loop-catalog'
import { deliveryOwnerOf } from './notifications'
import { blockedPoliciesOf } from './policy.store'
import { settleDeferred, type Transaction } from './program-journal'
import type { Notifications } from '@kitman/tasks/application'

/** What a session is launched from: the open `converse` Step's prompt, Agent and Output schema. */
export type OpenConversation = {
  readonly runId: string
  readonly step: string
  readonly prompt: string
  /** The Agent the session runs as, resolved as the Run's Kits declare it, with its skills. */
  readonly agent: { readonly id: string; readonly role: string } & JsonObject
  readonly output: JsonValue
  readonly grants?: readonly ConversationGrant[]
  readonly policies?: BlockedPolicies
  /** A lease is live, so a claim needs `takeOver`. */
  readonly attached: boolean
}

export type ConversationLease = { readonly lease: string; readonly epoch: number; readonly expiresAt: Date }

export type ConversationEnd = { readonly output: JsonValue } | { readonly ended: true }

type ConversationRow = typeof runConversations.$inferSelect

export const noOpenConversation = () =>
  new ApplicationError('no_open_conversation', 'The Run has no open converse Step')

const attached = () =>
  new ApplicationError('conversation_attached', 'A session holds a live lease on this conversation; take it over')

const staleLease = () =>
  new ApplicationError('conversation_lease_stale', 'The lease is not the live lease on an open conversation')

/** The Step's grants as it opened with them; one naming no subject grants nothing. */
const grantsOf = (row: ConversationRow) => (row.grants ?? []).flatMap(grant => decodeConversationGrant(grant) ?? [])

const leaseLive = (row: ConversationRow, now: Date) =>
  row.leaseId !== null && row.leaseExpiresAt !== null && row.leaseExpiresAt.getTime() > now.getTime()

/** The Run, locked, when `userId` started it; anyone else is refused. */
const starterRun = (tx: Transaction, runId: string, userId: string) =>
  Effect.gen(function* () {
    const [run] = yield* tx.select().from(runs).where(eq(runs.id, runId)).for('no key update').limit(1)

    if (run === undefined) return yield* new ApplicationNotFoundError('Run not found')

    if (deliveryOwnerOf(run) !== userId)
      return yield* new ApplicationError(
        'forbidden',
        'Only the person who started the Run may attach to its conversation'
      )

    return run
  })

/** The Run's open conversations, oldest first, locked; a settled Run's are no longer open. */
const openConversations = (tx: Transaction, run: typeof runs.$inferSelect, step?: string) =>
  run.status !== 'running'
    ? Effect.succeed<readonly ConversationRow[]>([])
    : tx
        .select()
        .from(runConversations)
        .where(
          and(
            eq(runConversations.runId, run.id),
            isNull(runConversations.settledAt),
            step === undefined ? undefined : eq(runConversations.step, step)
          )
        )
        .orderBy(asc(runConversations.createdAt))
        .for('update')

const requireOpen = (tx: Transaction, run: typeof runs.$inferSelect, step?: string) =>
  Effect.gen(function* () {
    yield* refuseClosed(run)
    const [open] = yield* openConversations(tx, run, step)

    return open ?? (yield* noOpenConversation())
  })

/** The conversation `lease` is the live lease on, locked with its Run. */
const leased = (tx: Transaction, lease: string, now: Date) =>
  Effect.gen(function* () {
    const [found] = yield* tx
      .select({ runId: runConversations.runId })
      .from(runConversations)
      .where(eq(runConversations.leaseId, lease))
      .limit(1)

    if (found === undefined) return yield* staleLease()

    const [run] = yield* tx.select().from(runs).where(eq(runs.id, found.runId)).for('no key update').limit(1)

    const [row] = yield* tx
      .select()
      .from(runConversations)
      .where(and(eq(runConversations.leaseId, lease), isNull(runConversations.settledAt)))
      .for('update')
      .limit(1)

    if (run === undefined || run.status !== 'running' || row === undefined || !leaseLive(row, now))
      return yield* staleLease()

    return { run, row }
  })

/** Settles the conversation's Step, which offers the Run's program again. */
const settleIn = (tx: Transaction, row: ConversationRow, end: ConversationEnd, now: Date) =>
  Effect.gen(function* () {
    yield* tx
      .update(runConversations)
      .set({ settledAt: now, leaseId: null, leaseExpiresAt: null })
      .where(and(eq(runConversations.runId, row.runId), eq(runConversations.deferredName, row.deferredName)))
    yield* settleDeferred(tx, row.runId, row.deferredName, journalSuccess(end), now)
  })

/** Refuses an Output its Step's schema does not match, or that cites a file not of the Run. */
const checkedOutput = (tx: Transaction, row: ConversationRow, output: JsonValue) =>
  Effect.gen(function* () {
    if (!RuntimeType.isJsonObject(row.outputSchemaJson) || !RuntimeType.isJsonObject(output))
      return yield* new ApplicationError('output_invalid', "The Output must be an object its Step's schema matches")

    const cited = runFileReferences(row.outputSchemaJson, output).map(reference => reference.id)

    const files =
      cited.length === 0
        ? []
        : yield* tx
            .select({ id: runFiles.id, runId: runFiles.runId, status: runFiles.status, purpose: runFiles.purpose })
            .from(runFiles)
            .where(inArray(runFiles.id, cited))

    const validation = validateAgentOutput(row.outputSchemaJson, output, { runId: row.runId, files })

    if (!validation.ok) return yield* new ApplicationError('output_invalid', validation.message)
  })

const agentOf = (tx: Transaction, run: typeof runs.$inferSelect, row: ConversationRow) =>
  resolveProgramAgent(tx, {
    workspaceId: run.workspaceId,
    teamId: run.teamId ?? undefined,
    pinnedVersionId: run.kitVersionId,
    agent: row.agentId
  }).pipe(
    Effect.map((resolved): OpenConversation['agent'] => {
      // SAFETY: an Agent's fields are the JSON its Kit declared.
      return { ...(resolved?.agent as JsonObject | undefined), id: row.agentId, role: row.role }
    })
  )

/** What a converse credential acts as: the Run's starter, in the conversation its live lease holds, with its Step's grants. */
export type ConverseSession = {
  readonly runId: string
  readonly workspaceId: string
  readonly step: string
  readonly lease: string
  readonly userId: string
  readonly grants: readonly ConversationGrant[]
}

const credentialRefused = () =>
  new ApplicationError(
    'conversation_credential_refused',
    'The converse credential is not bound to the live lease on an open conversation'
  )

/** A settled conversation, as `complete` and `end` report it. */
export type SettledConversation = { readonly runId: string; readonly step: string } & ConversationEnd

/**
 * A Run's open `converse` Step, as the person who started the Run attaches to it: `open` reads its bundle, `claim`
 * takes a lease (`takeOver` fences out a live one), `renew` and `complete` hold only for the live lease, and `end`
 * settles an unclaimed one as Ended.
 */
export type ConversationOperations = {
  readonly open: (input: { readonly runId: string; readonly userId: string }) => Effect.Effect<OpenConversation, Error>
  readonly claim: (input: {
    readonly runId: string
    readonly step: string
    readonly userId: string
    readonly takeOver?: boolean
  }) => Effect.Effect<ConversationLease, Error>
  readonly renew: (lease: string) => Effect.Effect<ConversationLease, Error>
  /** The session a converse credential acts as, while the lease and epoch it was minted for are live. */
  readonly session: (credential: string, secret: string) => Effect.Effect<ConverseSession, Error>
  /** What a Memory in the Workspace is about, when that is a Vision or a Mission, for a session's grant check. */
  readonly memorySubject: (
    workspaceId: string,
    memoryId: string
  ) => Effect.Effect<ConversationGrantSubject | undefined, Error>
  readonly complete: (lease: string, end: ConversationEnd) => Effect.Effect<SettledConversation, Error>
  readonly end: (input: {
    readonly runId: string
    readonly step: string
    readonly userId: string
  }) => Effect.Effect<SettledConversation, Error>
}

export const conversationOperations = (
  db: KitmanDbValue,
  noticed: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, Exclude<R, Notifications>>
): ConversationOperations => ({
  open: input =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const run = yield* starterRun(tx, input.runId, input.userId)
        const row = yield* requireOpen(tx, run)
        const now = yield* currentDate
        const agent = yield* agentOf(tx, run, row)
        const blocked = yield* blockedPoliciesOf(tx, run.id)
        const policies = agent.webSearch === 'blocked' ? withPolicyBlock(blocked, 'webSearch', 'agent') : blocked

        return {
          runId: run.id,
          step: row.step,
          prompt: row.prompt,
          agent,
          output: row.outputSchemaJson,
          ...(Object.keys(policies).length === 0 ? undefined : { policies }),
          ...(row.grants === null ? undefined : { grants: grantsOf(row) }),
          attached: leaseLive(row, now)
        } satisfies OpenConversation
      })
    ),

  claim: input =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const run = yield* starterRun(tx, input.runId, input.userId)
        const row = yield* requireOpen(tx, run, input.step)
        const now = yield* currentDate

        if (leaseLive(row, now) && input.takeOver !== true) return yield* attached()

        const lease = createId()
        const epoch = row.epoch + 1
        const expiresAt = leaseExpiry(now)

        yield* tx
          .update(runConversations)
          .set({ leaseId: lease, epoch, leaseExpiresAt: expiresAt })
          .where(and(eq(runConversations.runId, row.runId), eq(runConversations.deferredName, row.deferredName)))

        return { lease, epoch, expiresAt } satisfies ConversationLease
      })
    ),

  renew: lease =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const now = yield* currentDate
        const { row } = yield* leased(tx, lease, now)
        const expiresAt = leaseExpiry(now)

        yield* tx
          .update(runConversations)
          .set({ leaseExpiresAt: expiresAt })
          .where(and(eq(runConversations.runId, row.runId), eq(runConversations.deferredName, row.deferredName)))

        return { lease, epoch: row.epoch, expiresAt } satisfies ConversationLease
      })
    ),

  memorySubject: (workspaceId, memoryId) =>
    Effect.gen(function* () {
      const [memory] = yield* db
        .select({ scopeType: memories.scopeType, scopeId: memories.scopeId })
        .from(memories)
        .where(and(eq(memories.id, memoryId), eq(memories.workspaceId, workspaceId)))
        .limit(1)

      if (memory?.scopeType === 'vision') return { vision: memory.scopeId }

      return memory?.scopeType === 'mission' ? { mission: memory.scopeId } : undefined
    }),

  session: (credential, secret) =>
    Effect.gen(function* () {
      const bound = converseCredentialStep(credential)

      if (bound === undefined) return yield* credentialRefused()

      const now = yield* currentDate
      const [run] = yield* db.select().from(runs).where(eq(runs.id, bound.runId)).limit(1)

      const [row] = yield* db
        .select()
        .from(runConversations)
        .where(
          and(
            eq(runConversations.runId, bound.runId),
            eq(runConversations.step, bound.step),
            isNull(runConversations.settledAt)
          )
        )
        .limit(1)

      const userId = run === undefined ? undefined : deliveryOwnerOf(run)

      if (
        run === undefined ||
        run.status !== 'running' ||
        userId === undefined ||
        row === undefined ||
        row.leaseId === null ||
        !leaseLive(row, now) ||
        !converseCredentialMatches(secret, credential, { ...bound, lease: row.leaseId, epoch: row.epoch })
      )
        return yield* credentialRefused()

      return {
        runId: run.id,
        workspaceId: run.workspaceId,
        step: row.step,
        lease: row.leaseId,
        userId,
        grants: grantsOf(row)
      } satisfies ConverseSession
    }),

  complete: (lease, end) =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          const now = yield* currentDate
          const { run, row } = yield* leased(tx, lease, now)

          if ('output' in end) yield* checkedOutput(tx, row, end.output)
          yield* settleIn(tx, row, end, now)

          return { runId: run.id, step: row.step, ...end }
        })
      )
      .pipe(noticed),

  end: input =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          const run = yield* starterRun(tx, input.runId, input.userId)
          const row = yield* requireOpen(tx, run, input.step)
          const now = yield* currentDate

          if (leaseLive(row, now)) return yield* attached()
          yield* settleIn(tx, row, { ended: true }, now)

          return { runId: run.id, step: row.step, ended: true as const }
        })
      )
      .pipe(noticed)
})
