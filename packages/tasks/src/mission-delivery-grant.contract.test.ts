import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import { createId } from '@kitman/core'
import { toDate } from '@kitman/core/time'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import {
  MissionCommands,
  MissionQueries,
  TaskCommands,
  TeamCommands,
  TeamQueries,
  type MissionDeliveryGrantSet
} from './application'
import { DeliveryGrantNotAllowed, InvalidDeliveryGrant, PeopleOnly, UserId, type Actor, type MissionId } from './domain'
import { TasksLive } from './infrastructure'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `mission-delivery-grant-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const human = (userId: UserId): Actor => ({ type: 'human', id: userId })

const agentOf = (userId: UserId): Actor => ({ type: 'agent', id: 'agent-1', onBehalfOf: userId })

const member = (workspaceId: string, name: string, role = 'member') =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const userId = UserId.make(`${workspaceId}-${name}`)

    yield* sql`INSERT INTO users (id, name, email, email_verified, created_at, updated_at)
      VALUES (${userId}, ${name}, ${`${userId}@example.com`}, true, now(), now())`
    yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at)
      VALUES (${`${userId}-member`}, ${workspaceId}, ${userId}, ${role}, now())`

    return userId
  })

/** An active Mission led by Ada, with Ben, a member, and Dee, an admin, in its Workspace. */
const workspace = (name: string) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const workspaceId = `${id}-${name}`

    yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES (${workspaceId}, ${name}, ${workspaceId}, now())`

    const ada = yield* member(workspaceId, 'ada')
    const ben = yield* member(workspaceId, 'ben')
    const dee = yield* member(workspaceId, 'dee', 'admin')
    const asAda = human(ada)

    yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name, member: ada, actor: asAda })

    const mission = yield* (yield* MissionCommands).create({
      workspaceId,
      name: 'Launch',
      status: 'active',
      actor: asAda
    })

    return { workspaceId, ada, ben, dee, asAda, target: { workspaceId, projectId: mission.id } }
  })

/** The Mission's grant rows, oldest first. */
const grantRows = (missionId: MissionId) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient

    return yield* sql`SELECT id, ceiling, revoked_at IS NOT NULL AS revoked, revoked_by_user_id, revoked_reason
      FROM mission_delivery_grants WHERE mission_id = ${missionId} ORDER BY granted_at, id`
  })

const record = (
  target: { readonly workspaceId: string; readonly projectId: MissionId },
  act: {
    readonly id: string
    readonly grantId?: string | undefined
    readonly act: string
    readonly outcome: string
    readonly actedAt: string
    readonly tag?: string
    readonly detail?: string
  }
) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient

    yield* sql`INSERT INTO mission_delivery_grant_acts
      (id, workspace_id, mission_id, grant_id, step_key, act, outcome, tag, detail, acted_at, updated_at)
      VALUES (${act.id}, ${target.workspaceId}, ${target.projectId}, ${act.grantId ?? null}, 'land', ${act.act},
        ${act.outcome}, ${act.tag ?? null}, ${act.detail ?? null}, ${act.actedAt}::timestamptz, ${act.actedAt}::timestamptz)`
  })

const inAnHour = Effect.map(Clock.currentTimeMillis, now => toDate(now + 3_600_000))

contract('Mission delivery grants on Postgres', () => {
  layer(Layer.provideMerge(TasksLive, client), { timeout: 60_000 })(it => {
    it.effect("lets the Mission's lead give, change, read and end its grant, keeping every grant given", () =>
      Effect.gen(function* () {
        const { ada, asAda, target } = yield* workspace('Lead')
        const commands = yield* MissionCommands
        const queries = yield* MissionQueries

        expect(yield* queries.deliveryGrant(target)).toEqual({ active: false })

        const expiresAt = yield* inAnHour
        const merge = yield* commands.setDeliveryGrant({ ...target, actor: asAda, ceiling: 'merge', expiresAt })

        expect(merge).toMatchObject({
          active: true,
          ceiling: 'merge',
          deployTargets: [],
          grantedBy: ada,
          expiresAt: expiresAt.toISOString()
        })
        expect(yield* queries.deliveryGrant(target)).toEqual(merge)

        const deploy = yield* commands.setDeliveryGrant({
          ...target,
          actor: asAda,
          ceiling: 'deploy',
          deployTargets: [' production ', 'staging', 'production', ' ']
        })

        expect(deploy).toMatchObject({ active: true, ceiling: 'deploy', deployTargets: ['production', 'staging'] })
        expect(deploy).not.toHaveProperty('expiresAt')
        expect(yield* queries.deliveryGrant(target)).toEqual(deploy)

        expect(yield* commands.revokeDeliveryGrant({ ...target, actor: asAda })).toEqual({ active: false })
        expect(yield* commands.revokeDeliveryGrant({ ...target, actor: asAda })).toEqual({ active: false })
        expect(yield* queries.deliveryGrant(target)).toEqual({ active: false })

        expect(yield* grantRows(target.projectId)).toEqual([
          expect.objectContaining({ ceiling: 'merge', revoked_by_user_id: ada, revoked_reason: 'Replaced' }),
          expect.objectContaining({ ceiling: 'deploy', revoked_by_user_id: ada, revoked_reason: 'Revoked' })
        ])
      })
    )

    it.effect('lets a Workspace admin who can see the Mission give, change and end its grant', () =>
      Effect.gen(function* () {
        const { dee, asAda, target } = yield* workspace('Admin')
        const commands = yield* MissionCommands

        yield* commands.setDeliveryGrant({ ...target, actor: asAda, ceiling: 'merge' })

        expect(yield* commands.setDeliveryGrant({ ...target, actor: human(dee), ceiling: 'tag' })).toMatchObject({
          active: true,
          ceiling: 'tag',
          grantedBy: dee
        })
        expect(yield* commands.revokeDeliveryGrant({ ...target, actor: human(dee) })).toEqual({ active: false })
      })
    )

    it.effect('leaves one active grant when two people give one at once', () =>
      Effect.gen(function* () {
        const { dee, asAda, target } = yield* workspace('Race')
        const commands = yield* MissionCommands

        yield* Effect.forEach(
          [asAda, human(dee), asAda, human(dee)],
          actor => commands.setDeliveryGrant({ ...target, actor, ceiling: 'merge' }),
          { concurrency: 'unbounded' }
        )

        const rows = yield* grantRows(target.projectId)

        expect(rows).toHaveLength(4)
        expect(rows.filter(row => row.revoked === false)).toHaveLength(1)
      })
    )

    it.effect('refuses agents, and people who neither lead the Mission nor administer it in sight', () =>
      Effect.gen(function* () {
        const { ada, ben, dee, asAda, target } = yield* workspace('Refused')
        const commands = yield* MissionCommands
        const given = yield* commands.setDeliveryGrant({ ...target, actor: asAda, ceiling: 'merge' })

        const refusals = (actor: Actor) =>
          Effect.all([
            Effect.flip(commands.setDeliveryGrant({ ...target, actor, ceiling: 'tag' })),
            Effect.flip(commands.revokeDeliveryGrant({ ...target, actor }))
          ])

        for (const refusal of yield* refusals(agentOf(ada))) expect(refusal).toBeInstanceOf(PeopleOnly)

        for (const refusal of yield* refusals(human(ben))) expect(refusal).toBeInstanceOf(DeliveryGrantNotAllowed)

        yield* commands.update({ ...target, visibility: 'private', actor: asAda })

        for (const refusal of yield* refusals(human(dee))) expect(refusal).toBeInstanceOf(DeliveryGrantNotAllowed)

        expect(yield* (yield* MissionQueries).deliveryGrant(target)).toEqual(given)
      })
    )

    it.effect('refuses Deploy targets that do not fit the ceiling, and an expiry that has passed', () =>
      Effect.gen(function* () {
        const { asAda, target } = yield* workspace('Invalid')
        const commands = yield* MissionCommands
        const given = yield* commands.setDeliveryGrant({ ...target, actor: asAda, ceiling: 'merge' })
        const past = toDate((yield* Clock.currentTimeMillis) - 1_000)

        const reasonOf = (grant: typeof MissionDeliveryGrantSet.Type) =>
          Effect.map(Effect.flip(commands.setDeliveryGrant({ ...target, actor: asAda, ...grant })), refusal => {
            expect(refusal).toBeInstanceOf(InvalidDeliveryGrant)

            return refusal instanceof InvalidDeliveryGrant ? refusal.reason : undefined
          })

        for (const grant of [{}, { deployTargets: [] }, { deployTargets: [' '] }])
          expect(yield* reasonOf({ ceiling: 'deploy', ...grant })).toBe('deploy_targets_missing')

        for (const ceiling of ['merge', 'tag'] as const)
          expect(yield* reasonOf({ ceiling, deployTargets: ['production'] })).toBe('deploy_targets_not_allowed')

        expect(yield* reasonOf({ ceiling: 'merge', expiresAt: past })).toBe('expiry_not_future')

        expect(yield* (yield* MissionQueries).deliveryGrant(target)).toEqual(given)
      })
    )

    it.effect('reads an expired grant as inactive, and lets another be given', () =>
      Effect.gen(function* () {
        const { asAda, target } = yield* workspace('Expired')
        const commands = yield* MissionCommands
        const queries = yield* MissionQueries
        const sql = yield* PgClient.PgClient

        yield* commands.setDeliveryGrant({ ...target, actor: asAda, ceiling: 'merge', expiresAt: yield* inAnHour })
        yield* sql`UPDATE mission_delivery_grants SET expires_at = ${toDate(0)} WHERE mission_id = ${target.projectId}`

        expect(yield* queries.deliveryGrant(target)).toEqual({ active: false })

        yield* commands.setDeliveryGrant({ ...target, actor: asAda, ceiling: 'tag' })

        expect(yield* queries.deliveryGrant(target)).toMatchObject({ active: true, ceiling: 'tag' })
      })
    )

    for (const status of ['completed', 'canceled'] as const)
      it.effect(`ends the grant when the Mission is ${status}, and takes no new one`, () =>
        Effect.gen(function* () {
          const { asAda, target } = yield* workspace(`Ended-${status}`)
          const commands = yield* MissionCommands
          const queries = yield* MissionQueries

          yield* commands.setDeliveryGrant({ ...target, actor: asAda, ceiling: 'merge' })
          yield* commands.update({ ...target, status, actor: asAda })

          expect(yield* queries.deliveryGrant(target)).toEqual({ active: false })
          expect(yield* grantRows(target.projectId)).toEqual([
            expect.objectContaining({ revoked: true, revoked_by_user_id: null, revoked_reason: 'The Mission ended' })
          ])

          const refusal = yield* Effect.flip(commands.setDeliveryGrant({ ...target, actor: asAda, ceiling: 'merge' }))

          expect(refusal).toBeInstanceOf(InvalidDeliveryGrant)
          expect(refusal).toMatchObject({ reason: 'mission_ended' })

          yield* commands.update({ ...target, status: 'active', actor: asAda })

          expect(yield* queries.deliveryGrant(target)).toEqual({ active: false })
        })
      )

    it.effect('ends the grant when closing the gate Task completes the Mission', () =>
      Effect.gen(function* () {
        const { workspaceId, asAda, target } = yield* workspace('Gated')
        const commands = yield* MissionCommands
        const tasks = yield* TaskCommands
        const [team] = (yield* (yield* TeamQueries).list({ workspaceId })).items

        if (team === undefined) return expect.unreachable('the Workspace has a Team')

        const gate = yield* tasks.create({
          workspaceId,
          teamId: team.id,
          title: 'Gate',
          projectId: target.projectId,
          origin: { kind: 'manual' },
          actor: asAda
        })

        yield* commands.update({ ...target, gateTaskId: gate.id, actor: asAda })
        yield* commands.setDeliveryGrant({ ...target, actor: asAda, ceiling: 'merge' })

        const { states } = yield* (yield* TeamQueries).get({ workspaceId, teamId: team.id })
        const done = states.find(state => state.category === 'completed')

        if (done === undefined) return expect.unreachable('the Team has a completed state')

        yield* tasks.changeState({ workspaceId, taskId: gate.id, stateId: done.id, actor: asAda })

        expect((yield* (yield* MissionQueries).get(target)).status).toBe('completed')
        expect(yield* grantRows(target.projectId)).toEqual([
          expect.objectContaining({ revoked: true, revoked_reason: 'The Mission ended' })
        ])
      })
    )

    it.effect("ends the grant when the Mission's lead changes, and no other edit ends it", () =>
      Effect.gen(function* () {
        const { ben, dee, asAda, target } = yield* workspace('Lead-changed')
        const commands = yield* MissionCommands
        const queries = yield* MissionQueries
        const given = yield* commands.setDeliveryGrant({ ...target, actor: human(dee), ceiling: 'merge' })

        yield* commands.update({ ...target, name: 'Launch day', status: 'paused', actor: asAda })
        expect(yield* queries.deliveryGrant(target)).toEqual(given)

        yield* commands.update({ ...target, leadId: ben, actor: asAda })
        expect(yield* queries.deliveryGrant(target)).toEqual({ active: false })
        expect(yield* grantRows(target.projectId)).toEqual([
          expect.objectContaining({ revoked_by_user_id: null, revoked_reason: "The Mission's lead changed" })
        ])
      })
    )

    it.effect("ends an admin's grant when the Mission's lead leaves that Workspace, and in no other", () =>
      Effect.gen(function* () {
        const { workspaceId, ada, dee, target } = yield* workspace('Departed')
        const commands = yield* MissionCommands
        const queries = yield* MissionQueries
        const given = yield* commands.setDeliveryGrant({ ...target, actor: human(dee), ceiling: 'merge' })

        yield* commands.releaseAddressee({ userId: dee, workspaceId })
        yield* commands.releaseAddressee({ userId: ada, workspaceId: `${workspaceId}-other` })
        expect(yield* queries.deliveryGrant(target)).toEqual(given)

        yield* commands.releaseAddressee({ userId: ada, workspaceId })
        expect(yield* queries.deliveryGrant(target)).toEqual({ active: false })
        expect(yield* grantRows(target.projectId)).toEqual([
          expect.objectContaining({ revoked_by_user_id: null, revoked_reason: "The Mission's lead left" })
        ])
      })
    )

    it.effect('reads the acts under past and active grants newest first, in pages, after the Mission ended', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, dee, asAda, target } = yield* workspace('Acts')
        const commands = yield* MissionCommands
        const queries = yield* MissionQueries
        const first = yield* commands.setDeliveryGrant({ ...target, actor: asAda, ceiling: 'merge' })
        const second = yield* commands.setDeliveryGrant({ ...target, actor: human(dee), ceiling: 'tag' })
        const other = yield* commands.create({ workspaceId, name: 'Other', actor: asAda })

        if (!first.active || !second.active) return expect.unreachable('both grants were given')

        const act = (name: string) => `${workspaceId}-${name}`

        yield* record(target, {
          id: act('merged'),
          grantId: first.grantId,
          act: 'merge',
          outcome: 'merged',
          actedAt: '2026-12-01T10:00:00.000100Z'
        })
        // The same millisecond as the merge, and a microsecond later.
        yield* record(target, {
          id: act('started'),
          grantId: second.grantId,
          act: 'tag',
          outcome: 'started',
          tag: 'v1.0.0',
          actedAt: '2026-12-01T10:00:00.000101Z'
        })
        yield* record(target, {
          id: act('refused'),
          act: 'deploy',
          outcome: 'refused',
          detail: 'No live grant',
          actedAt: '2026-12-01T11:00:00Z'
        })
        yield* record(
          { workspaceId, projectId: other.id },
          { id: act('elsewhere'), act: 'merge', outcome: 'refused', actedAt: '2026-12-01T12:00:00Z' }
        )
        yield* commands.update({ ...target, status: 'completed', actor: asAda })

        const all = yield* queries.deliveryGrantActs(target)

        expect(all.items).toEqual([
          {
            id: act('refused'),
            stepKey: 'land',
            act: 'deploy',
            outcome: 'refused',
            detail: 'No live grant',
            actedAt: '2026-12-01T11:00:00.000Z',
            updatedAt: '2026-12-01T11:00:00.000Z'
          },
          expect.objectContaining({
            id: act('started'),
            grantId: second.grantId,
            grantedBy: dee,
            outcome: 'started',
            tag: 'v1.0.0'
          }),
          expect.objectContaining({ id: act('merged'), grantId: first.grantId, grantedBy: ada, outcome: 'merged' })
        ])
        expect(all).not.toHaveProperty('nextCursor')

        const paged: string[] = []
        let cursor: string | undefined

        do {
          const page = yield* queries.deliveryGrantActs({
            ...target,
            limit: 1,
            ...(cursor === undefined ? undefined : { cursor })
          })

          paged.push(...page.items.map(item => item.id))
          cursor = page.nextCursor
        } while (cursor !== undefined)

        expect(paged).toEqual(all.items.map(item => item.id))
        expect(yield* grantRows(target.projectId)).toHaveLength(2)
      })
    )
  })
})
