import { currentDate, toDate } from '@kitman/core/time'
import {
  ControlCommand as ControlCommandSchema,
  assertBoundedRunData,
  assertHumanOnlyWaitApproval,
  canonicalJson,
  createId,
  type ControlCommand,
  type RunActorRef
} from '@kitman/core'
import { controlCommands } from '@kitman/db'
import { and, eq, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import { KitmanDb } from './db'

const decodeCommand = Schema.decodeUnknownEffect(ControlCommandSchema)

type Authorization = {
  readonly actor: RunActorRef
  readonly workspaceId: string
  readonly teamId?: string
  readonly canRead: boolean
  readonly canWrite: boolean
}

export type RunAuthorization = Authorization

export type CreateControlCommandInput = {
  readonly command: Omit<ControlCommand, 'id' | 'createdAt'>
  readonly authorization: Authorization
}

type CreateControlCommandResult = {
  readonly command: ControlCommand
  readonly replayed: boolean
}

export type CompleteControlCommandInput = {
  readonly commandId: string
  readonly workspaceId: string
  readonly status: 'applied' | 'rejected'
  readonly rejection?: NonNullable<ControlCommand['rejection']>
}

interface RunStoreValue {
  readonly createControlCommand: (input: CreateControlCommandInput) => Effect.Effect<ControlCommand, Error>
  readonly createControlCommandResult: (
    input: CreateControlCommandInput
  ) => Effect.Effect<CreateControlCommandResult, Error>
  readonly completeControlCommand: (input: CompleteControlCommandInput) => Effect.Effect<void, Error>
}

export class RunStore extends Context.Service<RunStore, RunStoreValue>()('RunStore') {}

export function assertRunAuthorization(
  authorization: Authorization,
  workspaceId: string,
  teamId: string | undefined,
  write: boolean
) {
  if (authorization.workspaceId !== workspaceId || (teamId !== undefined && authorization.teamId !== teamId)) {
    throw new ApplicationNotFoundError('Operational run resource not found')
  }

  if ((write && !authorization.canWrite) || (!write && !authorization.canRead)) {
    throw new ApplicationError('forbidden', 'Operational run action is not authorized')
  }
}

function assertActorAttribution(expected: RunActorRef, actual: RunActorRef) {
  if (expected.actorType !== actual.actorType || expected.actorId !== actual.actorId) {
    throw new ApplicationError('forbidden', 'Actor attribution does not match the authenticated actor')
  }
}

function validate<Output, ValueType, E>(
  decode: (value: ValueType) => Effect.Effect<Output, E>,
  value: ValueType,
  label: string
) {
  return Effect.mapError(decode(value), () => new ApplicationError('validation_failed', `Invalid ${label}`))
}

export const RunStoreLive = Layer.effect(
  RunStore,
  Effect.gen(function* () {
    const db = yield* KitmanDb

    const createControlCommandResult = (input: CreateControlCommandInput) =>
      Effect.gen(function* () {
        // SAFETY: control command input is decoded by the route before it reaches the store; missing fields are rejected below.
        const rawCommand = input.command as Partial<ControlCommand>

        const command = yield* validate(
          decodeCommand,
          {
            ...input.command,
            id: rawCommand.id ?? createId(),
            createdAt: rawCommand.createdAt ?? (yield* currentDate).toISOString()
          },
          'ControlCommand'
        )

        assertBoundedRunData(command.payload.data)
        assertRunAuthorization(input.authorization, command.workspaceId, command.teamId, true)
        assertActorAttribution(command.requestedBy, input.authorization.actor)

        if (command.kind === 'approve_wait') {
          assertHumanOnlyWaitApproval({ kind: 'human_approval' }, input.authorization.actor)
        }

        const stored = yield* db.transaction(tx =>
          Effect.gen(function* () {
            yield* tx.execute(
              sql`select pg_advisory_xact_lock(hashtextextended(${`control_command:${command.workspaceId}:${command.idempotencyKey}`}, 0))`
            )

            const [existing] = yield* tx
              .select()
              .from(controlCommands)
              .where(
                and(
                  eq(controlCommands.workspaceId, command.workspaceId),
                  eq(controlCommands.idempotencyKey, command.idempotencyKey)
                )
              )
              .limit(1)
              .for('update')

            if (existing !== undefined) {
              const matches =
                existing.teamId === (command.teamId ?? null) &&
                existing.kind === command.kind &&
                canonicalJson(existing.targetJson) === canonicalJson(command.target) &&
                canonicalJson(existing.payloadJson) === canonicalJson(command.payload) &&
                canonicalJson(existing.requestedByJson) === canonicalJson(command.requestedBy) &&
                existing.expectedResourceVersion === (command.expectedResourceVersion ?? null)

              if (!matches)
                return yield* new ApplicationError(
                  'idempotency_conflict',
                  'ControlCommand idempotency key was reused with different target or content'
                )

              return { row: existing, replayed: true as const }
            }

            const [inserted] = yield* tx
              .insert(controlCommands)
              .values({
                id: command.id,
                workspaceId: command.workspaceId,
                teamId: command.teamId ?? null,
                targetJson: command.target,
                kind: command.kind,
                payloadJson: command.payload,
                requestedByJson: command.requestedBy,
                idempotencyKey: command.idempotencyKey,
                expectedResourceVersion: command.expectedResourceVersion ?? null,
                status: command.status,
                rejectionJson: command.rejection ?? null,
                createdAt: toDate(command.createdAt),
                appliedAt: command.appliedAt === undefined ? null : toDate(command.appliedAt)
              })
              .returning()

            if (inserted === undefined)
              return yield* new ApplicationError('durability_unavailable', 'ControlCommand was not stored')

            return { row: inserted, replayed: false as const }
          })
        )

        return {
          command: {
            contractVersion: 'run.v1' as const,
            id: stored.row.id,
            workspaceId: stored.row.workspaceId,
            ...(stored.row.teamId === null ? undefined : { teamId: stored.row.teamId }),
            target: stored.row.targetJson,
            kind: stored.row.kind,
            payload: stored.row.payloadJson,
            requestedBy: stored.row.requestedByJson,
            idempotencyKey: stored.row.idempotencyKey,
            ...(stored.row.expectedResourceVersion === null
              ? undefined
              : { expectedResourceVersion: stored.row.expectedResourceVersion }),
            status: stored.row.status,
            // SAFETY: control command rows are only written from ControlCommand values, so the rejection matches its shape.
            ...(stored.row.rejectionJson === null
              ? undefined
              : { rejection: stored.row.rejectionJson as NonNullable<ControlCommand['rejection']> }),
            createdAt: stored.row.createdAt.toISOString(),
            ...(stored.row.appliedAt === null ? undefined : { appliedAt: stored.row.appliedAt.toISOString() })
          },
          replayed: stored.replayed
        }
      })

    const createControlCommand = (input: CreateControlCommandInput) =>
      Effect.map(createControlCommandResult(input), result => result.command)

    const completeControlCommand = (input: CompleteControlCommandInput) =>
      Effect.gen(function* () {
        const [updated] = yield* db
          .update(controlCommands)
          .set({
            status: input.status,
            rejectionJson: input.rejection === undefined ? null : input.rejection,
            appliedAt: input.status === 'applied' ? yield* currentDate : null
          })
          .where(and(eq(controlCommands.id, input.commandId), eq(controlCommands.workspaceId, input.workspaceId)))
          .returning({ id: controlCommands.id })

        if (updated === undefined)
          return yield* new ApplicationError('durability_unavailable', 'ControlCommand outcome was not stored')
      })

    return RunStore.of({
      createControlCommand,
      createControlCommandResult,
      completeControlCommand
    })
  })
)
