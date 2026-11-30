import { DefaultRunnerHeartbeatStaleAfterSeconds, ForgeKinds, type WorkspaceSetup } from '@kitman/core'
import { currentDate, toDate } from '@kitman/core/time'
import { approvedVerifications, integrations, members, repoBindings, runners, runs } from '@kitman/db'
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import type { ActorContext } from '../auth/actor-context'
import { AppConfig } from '../infra/config'
import { Db } from '../infra/db'
import { toConnection } from './forge-connection.service'
import { WorkspaceAccessService } from './workspace-access.service'

export interface WorkspaceSetupServiceValue {
  readonly get: (actor: ActorContext, workspaceId: string) => Effect.Effect<WorkspaceSetup, Error>
  readonly markOnboardingSeen: (actor: ActorContext, workspaceId: string) => Effect.Effect<WorkspaceSetup, Error>
}

export class WorkspaceSetupService extends Context.Service<WorkspaceSetupService, WorkspaceSetupServiceValue>()(
  'WorkspaceSetupService'
) {}

function personOf(actor: ActorContext) {
  if (actor.actorType === 'human') return actor.userId

  if (actor.actorType === 'delegated_agent') return actor.delegatedByUserId

  return undefined
}

export const WorkspaceSetupServiceLive = Layer.effect(
  WorkspaceSetupService,
  Effect.gen(function* () {
    const db = yield* Db
    const access = yield* WorkspaceAccessService
    const config = yield* AppConfig

    const get: WorkspaceSetupServiceValue['get'] = (actor, workspaceId) =>
      Effect.gen(function* () {
        yield* access.requireWorkspaceMember(actor, workspaceId)
        const person = personOf(actor)
        const now = yield* currentDate
        const fresh = toDate(now.getTime() - DefaultRunnerHeartbeatStaleAfterSeconds * 1000)

        const [connections, [binding], [verification], [runner], [teammate], [run], [membership]] = yield* Effect.all(
          [
            db
              .select()
              .from(integrations)
              .where(and(eq(integrations.workspaceId, workspaceId), inArray(integrations.provider, [...ForgeKinds]))),
            db
              .select({
                id: repoBindings.id,
                owner: repoBindings.owner,
                name: repoBindings.name
              })
              .from(repoBindings)
              .where(eq(repoBindings.workspaceId, workspaceId))
              .orderBy(asc(repoBindings.createdAt), asc(repoBindings.id))
              .limit(1),
            db
              .select({ id: approvedVerifications.id })
              .from(approvedVerifications)
              .where(and(eq(approvedVerifications.workspaceId, workspaceId), eq(approvedVerifications.kind, 'check')))
              .limit(1),
            person === undefined
              ? Effect.succeed([])
              : db
                  .select({ capabilities: runners.capabilitiesJson })
                  .from(runners)
                  .where(
                    and(
                      eq(runners.workspaceId, workspaceId),
                      eq(runners.scopeKind, 'personal'),
                      eq(runners.ownerUserId, person),
                      eq(runners.status, 'active'),
                      gte(runners.lastHeartbeatAt, fresh)
                    )
                  )
                  .orderBy(desc(runners.lastHeartbeatAt))
                  .limit(1),
            db
              .select({ id: members.id })
              .from(members)
              .where(
                and(
                  eq(members.organizationId, workspaceId),
                  person === undefined ? undefined : ne(members.userId, person)
                )
              )
              .limit(1),
            person === undefined
              ? Effect.succeed([])
              : db
                  .select({ id: runs.id })
                  .from(runs)
                  .where(
                    and(
                      eq(runs.workspaceId, workspaceId),
                      isNotNull(runs.taskId),
                      sql`${runs.triggerJson}->'metadata'->>'requestedByUserId' = ${person}`
                    )
                  )
                  .limit(1),
            person === undefined
              ? Effect.succeed([])
              : db
                  .select({ onboardingSeenAt: members.onboardingSeenAt })
                  .from(members)
                  .where(and(eq(members.organizationId, workspaceId), eq(members.userId, person)))
                  .limit(1)
          ],
          { concurrency: 'unbounded' }
        )

        return {
          forgeConnected: connections.some(row => toConnection(row).status === 'connected'),
          firstRepoBinding: binding ?? null,
          verificationsApproved: verification !== undefined,
          machine: {
            ready: runner !== undefined,
            harnesses: [...(runner?.capabilities.harnesses ?? [])],
            missing: (runner?.capabilities.harnessUnavailable ?? []).flatMap(harness => harness.missing)
          },
          secondMember: teammate !== undefined,
          taskRun: run !== undefined,
          onboardingSeenAt: membership?.onboardingSeenAt?.toISOString() ?? null,
          oneClickConnect: {
            github: config.githubApp !== undefined,
            gitlab: config.gitlabClientId !== undefined && config.gitlabBaseUrl === undefined
          }
        }
      })

    const markOnboardingSeen: WorkspaceSetupServiceValue['markOnboardingSeen'] = (actor, workspaceId) =>
      Effect.gen(function* () {
        yield* access.requireWorkspaceMember(actor, workspaceId)
        const person = personOf(actor)

        if (person !== undefined)
          yield* db
            .update(members)
            .set({ onboardingSeenAt: yield* currentDate })
            .where(
              and(eq(members.organizationId, workspaceId), eq(members.userId, person), isNull(members.onboardingSeenAt))
            )

        return yield* get(actor, workspaceId)
      })

    return WorkspaceSetupService.of({ get, markOnboardingSeen })
  })
)
