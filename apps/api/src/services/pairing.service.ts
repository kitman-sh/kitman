import {
  createId,
  type LiveEventPayload,
  LiveEventTypes,
  type PairingCode,
  type PairingProgress,
  type PairingRedeem,
  type PairingRedemption,
  type PairingReport,
  type PairingStatus,
  type PairingTarget
} from '@kitman/core'
import { digestSha256, randomBase64Url } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { currentDate, toDate, toIso } from '@kitman/core/time'
import { liveEventFanoutChannel, liveEvents, liveEventsCommitLock, pairingCodes, runners } from '@kitman/db'
import { beforeCommit } from '@kitman/db/pg'
import { and, eq, gt, isNull, or, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import type { ActorContext } from '../auth/actor-context'
import { BetterAuthService, createCliOAuthClientValues } from '../auth/auth'
import { BadRequestError, ForbiddenError, HttpError, InternalError, NotFoundError, toApiError } from '../http-error'
import { AppConfig } from '../infra/config'
import { Db, type DbValue } from '../infra/db'
import { recordAuditEvent } from './audit.service'
import { assertRunnerCredentialPublicKey, isWorkspaceOwnerOrAdminRole, RunnerService } from './runner.service'
import { WorkspaceAccessService } from './workspace-access.service'

export interface PairingServiceValue {
  /** A code that signs its person in, or with `target`, one that pairs that Runner. */
  readonly mint: (actor: ActorContext, workspaceId: string, target?: PairingTarget) => Effect.Effect<PairingCode, Error>
  readonly redeem: (input: PairingRedeem) => Effect.Effect<PairingRedemption, Error>
  /** Replaces what the code's machine last reported; the code alone allows it, as no Runner may exist yet. */
  readonly report: (input: PairingReport) => Effect.Effect<PairingProgress, Error>
  /** Only the person who minted the code may see whether it was redeemed. */
  readonly status: (actor: ActorContext, workspaceId: string, pairingId: string) => Effect.Effect<PairingStatus, Error>
}

export class PairingService extends Context.Service<PairingService, PairingServiceValue>()('PairingService') {}

const PairingCodeLifetimeMs = 10 * 60 * 1000

const ReportsAfterRedeemMs = 30 * 60 * 1000

const hashOf = (code: string) => digestSha256(code, 'base64url')

export const pairingCommand = (apiUrl: string, code: string) =>
  `curl -fsSL ${new URL('/v1/pairing/install.sh', apiUrl)} | sh -s -- ${code}`

/** Tells the web of the person who minted the code, and no one else's, to read its status again. */
const announceReport = (
  tx: Pick<DbValue, 'insert' | 'execute'>,
  code: { readonly id: string; readonly userId: string; readonly workspaceId: string }
) =>
  beforeCommit(
    Effect.gen(function* () {
      yield* tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${liveEventsCommitLock}, 0))`)

      const announced = tx
        .insert(liveEvents)
        .values({
          id: createId(),
          workspaceId: code.workspaceId,
          recipientUserId: code.userId,
          type: LiveEventTypes.PairingReported,
          source: 'kitman.pairing',
          subject: `pairing_code:${code.id}`,
          dataJson: {
            kind: 'pairing',
            operation: 'step_changed',
            workspaceId: code.workspaceId,
            pairingId: code.id
          } satisfies LiveEventPayload
        })
        .returning({ id: liveEvents.id })

      yield* tx.execute(
        sql`with announced as ${announced}
            select pg_notify(${liveEventFanoutChannel}, json_build_object('eventId', announced.id, 'workspaceId', ${code.workspaceId}::text)::text)
            from announced`
      )
    }).pipe(Effect.orDie)
  )

export const PairingServiceLive = Layer.effect(
  PairingService,
  Effect.gen(function* () {
    const db = yield* Db
    const access = yield* WorkspaceAccessService
    const config = yield* AppConfig
    const { auth } = yield* BetterAuthService
    const runnerService = yield* RunnerService

    /** A shared Runner is a Workspace admin's to pair; a personal Runner only its owner's. */
    const requirePairer = (userId: string, role: string | undefined, workspaceId: string, target: PairingTarget) =>
      Effect.gen(function* () {
        const admin = isWorkspaceOwnerOrAdminRole(role)

        if (target.kind === 'shared') {
          if (!admin) return yield* new ForbiddenError('Only a Workspace admin can pair a shared Runner')

          return
        }

        const [runner] = yield* db
          .select({ ownerUserId: runners.ownerUserId, name: runners.name })
          .from(runners)
          .where(and(eq(runners.id, target.runnerId), eq(runners.workspaceId, workspaceId)))
          .limit(1)

        if (runner === undefined) return yield* new NotFoundError('Runner not found')

        if (runner.ownerUserId === null ? !admin : runner.ownerUserId !== userId)
          return yield* new ForbiddenError(
            runner.ownerUserId === null
              ? `Only a Workspace admin can pair ${runner.name} again`
              : `Only ${runner.name}'s owner can pair it again`
          )
      })

    const mint: PairingServiceValue['mint'] = (actor, workspaceId, target) =>
      Effect.gen(function* () {
        if (actor.actorType !== 'human') return yield* new ForbiddenError('Only a person can pair a machine')
        const { workspaceRole } = yield* access.requireWorkspaceMember(actor, workspaceId)

        if (target !== undefined) yield* requirePairer(actor.userId, workspaceRole, workspaceId, target)
        const id = createId()
        const code = `kp_${randomBase64Url(24)}`
        const expiresAt = toDate((yield* currentDate).getTime() + PairingCodeLifetimeMs)

        yield* db.transaction(tx =>
          Effect.gen(function* () {
            yield* tx
              .insert(pairingCodes)
              .values({ id, codeHash: hashOf(code), workspaceId, userId: actor.userId, target, expiresAt })
            yield* recordAuditEvent(tx, {
              actor,
              workspaceId,
              action: 'pairing_code_issued',
              entityType: 'pairing_code',
              entityId: id
            })
          })
        )

        return { id, code, expiresAt: toIso(expiresAt), command: pairingCommand(config.betterAuthUrl, code) }
      })

    /** What the authorize step stores for a code; the token endpoint then issues the tokens `kitman login` gets. */
    const tokensFor = (userId: string) =>
      Effect.gen(function* () {
        const call = <A>(promise: () => Promise<A>) => Effect.tryPromise({ try: promise, catch: toApiError })
        const context = yield* call(() => auth.$context)
        const session = yield* call(() => context.internalAdapter.createSession(userId))
        const { clientId, scopes } = createCliOAuthClientValues({ cliOauthClientId: config.cliOauthClientId })
        const code = randomBase64Url(32)
        const codeVerifier = randomBase64Url(32)
        const issuedAt = (yield* currentDate).getTime()

        const value = encodeJsonStringSync({
          type: 'authorization_code',
          query: {
            response_type: 'code',
            client_id: clientId,
            scope: scopes.join(' '),
            code_challenge: digestSha256(codeVerifier, 'base64url'),
            code_challenge_method: 'S256'
          },
          userId,
          sessionId: session.id,
          authTime: Math.floor(issuedAt / 1000)
        })

        yield* call(() =>
          context.internalAdapter.createVerificationValue({
            identifier: hashOf(code),
            expiresAt: toDate(issuedAt + 60_000),
            value
          })
        )

        return yield* call(() =>
          auth.api.oauth2Token({
            body: { grant_type: 'authorization_code', client_id: clientId, code, code_verifier: codeVerifier }
          })
        )
      })

    const refusal = (hash: string) =>
      Effect.gen(function* () {
        const [row] = yield* db
          .select({ redeemedAt: pairingCodes.redeemedAt })
          .from(pairingCodes)
          .where(eq(pairingCodes.codeHash, hash))
          .limit(1)

        if (row === undefined) return new HttpError(404, 'pairing_code_unknown', 'No such Pairing Code; mint another')

        if (row.redeemedAt !== null)
          return new HttpError(410, 'pairing_code_redeemed', 'This Pairing Code was already used; mint another')

        return new HttpError(410, 'pairing_code_expired', 'This Pairing Code has expired; mint another')
      })

    const registered = (runnerId: string) =>
      Effect.map(
        db.select({ name: runners.name, role: runners.role }).from(runners).where(eq(runners.id, runnerId)).limit(1),
        rows => rows[0]
      )

    /** Registers or re-keys the code's Runner as the person who minted it, with the machine's new key. */
    const pairRunner = (
      spent: { readonly id: string; readonly userId: string; readonly workspaceId: string },
      target: PairingTarget,
      { publicKey, role: asked, sandbox }: Pick<PairingRedeem, 'publicKey' | 'role' | 'sandbox'>
    ) =>
      Effect.gen(function* () {
        if (publicKey === undefined)
          return yield* new BadRequestError("This Pairing Code pairs a Runner; send the machine's public key")
        yield* Effect.try({ try: () => assertRunnerCredentialPublicKey(publicKey), catch: toApiError })
        const minter: ActorContext = { actorType: 'human', actorId: spent.userId, userId: spent.userId }

        // A shared Runner takes its code's id, so a retry re-keys the Runner an earlier attempt registered.
        const runnerId = target.kind === 'runner' ? target.runnerId : spent.id

        const existing = yield* registered(runnerId)
        const role = existing === undefined && target.kind === 'shared' ? (target.role ?? asked) : existing?.role

        if (existing !== undefined && asked !== undefined && role !== asked)
          return yield* new BadRequestError(
            `${existing.name} does not have the role ${asked}; pair this machine with a code for a new Runner instead`
          )

        if (target.kind === 'shared' && existing === undefined)
          yield* runnerService.register(
            minter,
            spent.workspaceId,
            {
              name: target.name,
              ownership: target.ownership ?? { kind: 'workspace', teamAccess: 'selected' },
              ...(target.labels === undefined ? undefined : { labels: target.labels }),
              ...(target.teamId === undefined ? undefined : { teamId: target.teamId }),
              ...(role ? { role } : undefined)
            },
            runnerId
          )

        const provisioned = yield* (
          runnerService.provisionCredential?.(minter, runnerId, { publicKey }) ??
          Effect.die('RunnerService provisions credentials')
        ).pipe(
          Effect.tap(() =>
            sandbox === undefined
              ? Effect.void
              : (runnerService.updateSettings?.(minter, runnerId, { sandbox }) ??
                Effect.die('RunnerService updates settings'))
          ),
          // A code that expires before its retry leaves no Runner behind that never paired.
          Effect.onError(() =>
            target.kind === 'runner'
              ? Effect.void
              : Effect.ignore(runnerService.remove?.(minter, runnerId) ?? Effect.void)
          )
        )

        if (provisioned.credentialHostId === undefined)
          return yield* new InternalError({ message: 'A provisioned Runner has a credential host' })

        return {
          runnerId,
          workspaceId: spent.workspaceId,
          agentIdentityId: provisioned.agentIdentityId,
          credentialHostId: provisioned.credentialHostId,
          ...(role ? { role } : undefined)
        }
      })

    const redeem: PairingServiceValue['redeem'] = input =>
      Effect.gen(function* () {
        const hash = hashOf(input.code)
        const now = yield* currentDate

        const [spent] = yield* db
          .update(pairingCodes)
          .set({ redeemedAt: now })
          .where(and(eq(pairingCodes.codeHash, hash), isNull(pairingCodes.redeemedAt), gt(pairingCodes.expiresAt, now)))
          .returning({
            id: pairingCodes.id,
            userId: pairingCodes.userId,
            workspaceId: pairingCodes.workspaceId,
            target: pairingCodes.target
          })

        if (spent === undefined) return yield* Effect.flatMap(refusal(hash), Effect.fail)

        const machinePaired = recordAuditEvent(db, {
          actor: { actorType: 'human', actorId: spent.userId },
          workspaceId: spent.workspaceId,
          action: 'machine_paired',
          entityType: 'pairing_code',
          entityId: spent.id
        })

        if (spent.target !== null)
          // A pairing that fails here leaves its code unspent, so the same command can be run again.
          return yield* pairRunner(spent, spent.target, input).pipe(
            Effect.onError(() =>
              Effect.ignore(db.update(pairingCodes).set({ redeemedAt: null }).where(eq(pairingCodes.codeHash, hash)))
            ),
            Effect.tap(() => machinePaired)
          )

        yield* machinePaired

        const tokens = yield* tokensFor(spent.userId)

        return {
          accessToken: tokens.access_token,
          ...(tokens.refresh_token === undefined ? undefined : { refreshToken: tokens.refresh_token }),
          ...(tokens.expires_in === undefined ? undefined : { expiresIn: tokens.expires_in }),
          workspaceId: spent.workspaceId,
          userId: spent.userId
        }
      })

    const report: PairingServiceValue['report'] = ({ code, ...reached }) =>
      Effect.gen(function* () {
        const hash = hashOf(code)
        const now = yield* currentDate
        const progress: PairingProgress = { ...reached, at: toIso(now) }

        const recorded = yield* db.transaction(tx =>
          Effect.gen(function* () {
            const [row] = yield* tx
              .update(pairingCodes)
              .set({ progressJson: progress })
              .where(
                and(
                  eq(pairingCodes.codeHash, hash),
                  or(
                    gt(pairingCodes.expiresAt, now),
                    gt(pairingCodes.redeemedAt, toDate(now.getTime() - ReportsAfterRedeemMs))
                  )
                )
              )
              .returning({
                id: pairingCodes.id,
                userId: pairingCodes.userId,
                workspaceId: pairingCodes.workspaceId
              })

            if (row !== undefined) yield* announceReport(tx, row)

            return row !== undefined
          })
        )

        if (!recorded) return yield* Effect.flatMap(refusal(hash), Effect.fail)

        return progress
      })

    const status: PairingServiceValue['status'] = (actor, workspaceId, pairingId) =>
      Effect.gen(function* () {
        const [row] = yield* db
          .select({
            userId: pairingCodes.userId,
            expiresAt: pairingCodes.expiresAt,
            redeemedAt: pairingCodes.redeemedAt,
            progress: pairingCodes.progressJson
          })
          .from(pairingCodes)
          .where(and(eq(pairingCodes.id, pairingId), eq(pairingCodes.workspaceId, workspaceId)))
          .limit(1)

        if (row === undefined || actor.actorType !== 'human' || row.userId !== actor.userId)
          return yield* new NotFoundError('No such Pairing Code')

        const progress = row.progress === null ? undefined : { progress: row.progress }

        if (row.redeemedAt !== null)
          return { state: 'redeemed' as const, redeemedAt: toIso(row.redeemedAt), ...progress }

        return row.expiresAt > (yield* currentDate)
          ? { state: 'waiting' as const, ...progress }
          : { state: 'expired' as const }
      })

    return PairingService.of({ mint, redeem, report, status })
  })
)
