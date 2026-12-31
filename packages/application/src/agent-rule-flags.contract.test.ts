import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId, type KitDeployRequest } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { agentRules, members, notifications, organizations, teamMembers, teams, users } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { createAgentRule, deleteAgentRule, listAgentRules, showAgentRule, updateAgentRule } from './agent-rule'
import { KitmanDb, KitmanDbLive } from './db'
import { KitStore, KitStoreLive, type KitActor } from './kit.store'
import { programAgents } from './loop-catalog'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const prefix = `arf-${process.pid}-${wallClockMillis().toString(36)}-${createId().slice(0, 6)}`

const workspaceId = `${prefix}-ws`

const openTeamId = `${prefix}-team-open`

const privateTeamId = `${prefix}-team-priv`

const otherTeamId = `${prefix}-team-other`

const ownerId = `${prefix}-owner`

const adminId = `${prefix}-admin`

const memberId = `${prefix}-member`

const privateMemberId = `${prefix}-priv-member`

const adminActor: KitActor = { actorType: 'human', actorId: adminId, userId: adminId, workspaceRole: 'admin' }

const memberActor: KitActor = { actorType: 'human', actorId: memberId, userId: memberId, workspaceRole: 'member' }

const bundle = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(64))

  return { bundle: bytes, digest: digestSha256(bytes, 'hex') }
}

const setupArchiveFor = (skills: readonly string[]) => {
  const json = encodeJsonStringSync({
    setup: {
      skills: skills.map(skill => ({
        name: skill,
        policy: 'recommended',
        source: { kind: 'local_path', path: `skills/${skill}` }
      }))
    },
    files: Object.fromEntries(skills.map(skill => [`skills/${skill}/SKILL.md`, { utf8: skill }]))
  })

  const bytes = new TextEncoder().encode(json)

  return { bundle: bytes, digest: digestSha256(bytes, 'hex') }
}

const makeDeclarations = (
  kitName: string,
  version: string,
  setupDigest: string,
  agentNames: readonly string[],
  extraCarriedAgents: readonly string[] = []
): KitDeployRequest['declarations'] => ({
  loops: [],
  agents: Object.fromEntries(agentNames.map(name => [name, { harness: 'claude', model: 'sonnet', effort: 'medium' }])),
  carried: [
    {
      name: kitName,
      version,
      setup: setupDigest,
      loops: [],
      agents: [...new Set([...agentNames, ...extraCarriedAgents])]
    }
  ]
})

contract('Agent Rule flagging on Kit changes (KIT-811)', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const runtime = ManagedRuntime.make(Layer.provideMerge(KitStoreLive, KitmanDbLive.pipe(Layer.provide(client))))

  const run = <A, E>(effect: Effect.Effect<A, E, KitStore | KitmanDb>) =>
    Effect.promise(() => runtime.runPromise(effect))

  const upload = (artifact: { readonly bundle: Uint8Array; readonly digest: string }) =>
    run(KitStore.use(store => store.uploadBundle(artifact))).pipe(Effect.as(artifact.digest))

  const deployKit = (input: {
    readonly name: string
    readonly version: string
    readonly expectedVersion: number | null
    readonly agents: readonly string[]
    readonly skills: readonly string[]
    readonly teamId?: string
    readonly actor?: KitActor
  }) =>
    Effect.gen(function* () {
      const kitDigest = yield* upload(bundle())
      const setupDigest = yield* upload(setupArchiveFor(input.skills))

      return yield* run(
        KitStore.use(store =>
          store.deploy({
            workspaceId,
            ...(input.teamId === undefined ? undefined : { teamId: input.teamId }),
            name: input.name,
            digest: kitDigest,
            declarations: makeDeclarations(input.name, input.version, setupDigest, input.agents),
            protocolVersion: 1,
            provenance: { repository: 'git@example.com:a/b.git', commit: input.version, clean: true },
            expectedVersion: input.expectedVersion,
            actor: input.actor ?? adminActor
          })
        )
      )
    })

  const notificationsForRule = (ruleId: string) =>
    run(
      KitmanDb.use(db =>
        db
          .select()
          .from(notifications)
          .where(
            and(
              eq(notifications.workspaceId, workspaceId),
              eq(notifications.subjectKind, 'agent_rule'),
              eq(notifications.subjectId, ruleId),
              eq(notifications.kind, 'agent_rule_flagged')
            )
          )
      )
    )

  beforeAll(() => {
    const now = toDate(wallClockMillis())

    return runtime.runPromise(
      KitmanDb.use(db =>
        Effect.gen(function* () {
          yield* db.insert(users).values([
            { id: ownerId, name: 'Owner', email: `${ownerId}@test.local` },
            { id: adminId, name: 'Admin', email: `${adminId}@test.local` },
            { id: memberId, name: 'Member', email: `${memberId}@test.local` },
            { id: privateMemberId, name: 'Private Member', email: `${privateMemberId}@test.local` }
          ])
          yield* db
            .insert(organizations)
            .values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
          yield* db.insert(members).values([
            { id: `${ownerId}-m`, organizationId: workspaceId, userId: ownerId, role: 'owner', createdAt: now },
            { id: `${adminId}-m`, organizationId: workspaceId, userId: adminId, role: 'admin', createdAt: now },
            { id: `${memberId}-m`, organizationId: workspaceId, userId: memberId, role: 'member', createdAt: now },
            {
              id: `${privateMemberId}-m`,
              organizationId: workspaceId,
              userId: privateMemberId,
              role: 'member',
              createdAt: now
            }
          ])
          yield* db.insert(teams).values([
            {
              id: openTeamId,
              organizationId: workspaceId,
              name: 'Open Team',
              visibility: 'workspace',
              createdAt: now,
              updatedAt: now
            },
            {
              id: privateTeamId,
              organizationId: workspaceId,
              name: 'Private Team',
              visibility: 'private',
              createdAt: now,
              updatedAt: now
            },
            {
              id: otherTeamId,
              organizationId: workspaceId,
              name: 'Other Team',
              visibility: 'workspace',
              createdAt: now,
              updatedAt: now
            }
          ])
          yield* db
            .insert(teamMembers)
            .values([{ id: `${privateMemberId}-tm`, teamId: privateTeamId, userId: privateMemberId, createdAt: now }])
        })
      )
    )
  })

  afterAll(() =>
    runtime
      .runPromise(
        KitmanDb.use(db =>
          Effect.gen(function* () {
            yield* db.delete(notifications).where(eq(notifications.workspaceId, workspaceId))
            yield* db.delete(organizations).where(eq(organizations.id, workspaceId))
            yield* db.delete(users).where(eq(users.id, ownerId))
            yield* db.delete(users).where(eq(users.id, adminId))
            yield* db.delete(users).where(eq(users.id, memberId))
            yield* db.delete(users).where(eq(users.id, privateMemberId))
          })
        )
      )
      .then(() => runtime.dispose())
  )

  it.live(
    'flags agent_missing without deleting or bumping revision, preserves since on repeat deploy, clears on redeploy, and manages editor notifications',
    () =>
      Effect.gen(function* () {
        const kitName = `${prefix}-ws-kit`

        const v1 = yield* deployKit({
          name: kitName,
          version: '1.0.0',
          expectedVersion: null,
          agents: ['coder', 'reviewer'],
          skills: ['tdd', 'legacy']
        })

        const wsRule = yield* run(
          KitmanDb.use(db =>
            createAgentRule(
              db,
              { workspaceId },
              {
                match: { agent: 'coder' },
                set: { effort: 'high', skills: { add: ['tdd'], remove: ['legacy'] } },
                userId: ownerId
              }
            )
          )
        )

        expect(wsRule.flags).toEqual([])

        // Deploy v2 without 'coder' and without 'legacy'.
        const v2 = yield* deployKit({
          name: kitName,
          version: '2.0.0',
          expectedVersion: v1.number,
          agents: ['reviewer'],
          skills: ['tdd']
        })

        const afterDrop = yield* run(KitmanDb.use(db => showAgentRule(db, { workspaceId }, wsRule.id)))

        expect(afterDrop.id).toBe(wsRule.id)
        expect(afterDrop.revision).toBe(wsRule.revision)
        expect(afterDrop.flags.map(flag => [flag.kind, flag.name])).toEqual([
          ['agent_missing', 'coder'],
          ['skill_missing', 'legacy']
        ])

        const firstSince = afterDrop.flags[0]?.since

        expect(firstSince).toBeDefined()

        const listed = yield* run(KitmanDb.use(db => listAgentRules(db, { workspaceId })))

        expect(listed.items.find(item => item.id === wsRule.id)?.flags).toEqual(afterDrop.flags)

        // Workspace rule editors are owner + admin only (not plain members).
        const firstNotices = yield* notificationsForRule(wsRule.id)

        expect(firstNotices.map(note => note.recipientUserId).toSorted()).toEqual([adminId, ownerId].toSorted())
        expect(firstNotices.every(note => note.resolvedAt === null)).toBe(true)

        // Repeat deploy leaving the same missing Agent/skill preserves `since` and adds zero notifications.
        const v3 = yield* deployKit({
          name: kitName,
          version: '2.1.0',
          expectedVersion: v2.number,
          agents: ['reviewer'],
          skills: ['tdd']
        })

        const afterRepeat = yield* run(KitmanDb.use(db => showAgentRule(db, { workspaceId }, wsRule.id)))

        expect(afterRepeat.flags).toEqual(afterDrop.flags)
        expect(afterRepeat.flags[0]?.since).toBe(firstSince)

        const repeatNotices = yield* notificationsForRule(wsRule.id)

        expect(repeatNotices).toHaveLength(2)

        // Wait a tick so re-flagging after clear gets a distinct timestamp.
        yield* Effect.sleep('10 millis')

        // Redeploy v4 restoring 'coder' and 'legacy': clears flags and resolves notifications.
        const v4 = yield* deployKit({
          name: kitName,
          version: '3.0.0',
          expectedVersion: v3.number,
          agents: ['coder', 'reviewer'],
          skills: ['tdd', 'legacy']
        })

        const afterRestore = yield* run(KitmanDb.use(db => showAgentRule(db, { workspaceId }, wsRule.id)))

        expect(afterRestore.flags).toEqual([])
        expect(afterRestore.revision).toBe(wsRule.revision)

        const resolvedNotices = yield* notificationsForRule(wsRule.id)

        expect(resolvedNotices).toHaveLength(2)
        expect(resolvedNotices.every(note => note.resolvedAt !== null)).toBe(true)

        // Re-flagging after clearing counts as newly flagged and sends a fresh notification.
        yield* Effect.sleep('10 millis')
        yield* deployKit({
          name: kitName,
          version: '4.0.0',
          expectedVersion: v4.number,
          agents: ['reviewer'],
          skills: ['tdd', 'legacy']
        })

        const afterReflag = yield* run(KitmanDb.use(db => showAgentRule(db, { workspaceId }, wsRule.id)))

        expect(afterReflag.flags.map(flag => [flag.kind, flag.name])).toEqual([['agent_missing', 'coder']])

        const reflagNotices = yield* notificationsForRule(wsRule.id)

        expect(reflagNotices).toHaveLength(4)
        expect(
          reflagNotices
            .filter(note => note.resolvedAt === null)
            .map(note => note.recipientUserId)
            .toSorted()
        ).toEqual([adminId, ownerId].toSorted())

        // Editing the rule to stay valid clears nothing remaining, and row is still never deleted.
        const persisted = yield* run(
          KitmanDb.use(db => db.select().from(agentRules).where(eq(agentRules.id, wsRule.id)).limit(1))
        )

        expect(persisted[0]?.deletedAt).toBeNull()

        // Deleting a flagged rule resolves its open flag notifications.
        yield* run(KitmanDb.use(db => deleteAgentRule(db, { workspaceId }, wsRule.id, { userId: ownerId })))

        const afterDeleteNotices = yield* notificationsForRule(wsRule.id)

        expect(afterDeleteNotices).toHaveLength(4)
        expect(afterDeleteNotices.every(note => note.resolvedAt !== null)).toBe(true)
      })
  )

  it.live('unscoped programAgents skips missing skills from flagged rules and records skippedSkills', () =>
    Effect.gen(function* () {
      const kitName = `${prefix}-unscoped-skills-kit`
      const kitDigest = yield* upload(bundle())
      const setupV1 = yield* upload(setupArchiveFor(['kept-skill', 'dropped-add', 'dropped-remove']))

      const v1 = yield* run(
        KitStore.use(store =>
          store.deploy({
            workspaceId,
            name: kitName,
            digest: kitDigest,
            declarations: {
              loops: [],
              agents: {
                'unscoped-coder': {
                  harness: 'claude',
                  model: 'sonnet',
                  effort: 'medium',
                  skills: ['dropped-remove']
                }
              },
              carried: [
                {
                  name: kitName,
                  version: '1.0.0',
                  setup: setupV1,
                  loops: [],
                  agents: ['unscoped-coder']
                }
              ]
            },
            protocolVersion: 1,
            provenance: { repository: 'git@example.com:a/b.git', commit: '1.0.0', clean: true },
            expectedVersion: null,
            actor: adminActor
          })
        )
      )

      const rule = yield* run(
        KitmanDb.use(db =>
          createAgentRule(
            db,
            { workspaceId },
            {
              match: { agent: 'unscoped-coder' },
              set: { effort: 'high', skills: { add: ['kept-skill', 'dropped-add'], remove: ['dropped-remove'] } },
              userId: ownerId
            }
          )
        )
      )

      // Redeploy keeping only 'kept-skill' so 'dropped-add' and 'dropped-remove' are flagged missing.
      const kitDigestV2 = yield* upload(bundle())
      const setupV2 = yield* upload(setupArchiveFor(['kept-skill']))

      yield* run(
        KitStore.use(store =>
          store.deploy({
            workspaceId,
            name: kitName,
            digest: kitDigestV2,
            declarations: {
              loops: [],
              agents: {
                'unscoped-coder': {
                  harness: 'claude',
                  model: 'sonnet',
                  effort: 'medium',
                  skills: ['dropped-remove']
                }
              },
              carried: [
                {
                  name: kitName,
                  version: '2.0.0',
                  setup: setupV2,
                  loops: [],
                  agents: ['unscoped-coder']
                }
              ]
            },
            protocolVersion: 1,
            provenance: { repository: 'git@example.com:a/b.git', commit: '2.0.0', clean: true },
            expectedVersion: v1.number,
            actor: adminActor
          })
        )
      )

      const listed = yield* run(KitmanDb.use(db => programAgents(db, { workspaceId })))
      const coder = listed.find(agent => agent.id === 'unscoped-coder')

      expect(coder).toMatchObject({
        effort: 'high',
        skills: ['dropped-remove', 'kept-skill'],
        rules: [
          {
            ruleId: rule.id,
            revision: rule.revision,
            owner: { workspaceId },
            fields: ['effort', 'skills'],
            skippedSkills: ['dropped-add', 'dropped-remove']
          }
        ]
      })
    })
  )

  it.live(
    'checks open and private Team rules on Workspace Kit change, respects editor visibility, and flags on Kit remove',
    () =>
      Effect.gen(function* () {
        const teamKitName = `${prefix}-shared-kit`

        yield* deployKit({
          name: teamKitName,
          version: '1.0.0',
          expectedVersion: null,
          agents: ['specialist'],
          skills: ['ops']
        })

        const openRule = yield* run(
          KitmanDb.use(db =>
            createAgentRule(
              db,
              { workspaceId, teamId: openTeamId },
              {
                match: { agent: 'specialist' },
                set: { effort: 'medium', skills: { add: ['ops'] } },
                userId: memberId
              }
            )
          )
        )

        const privateRule = yield* run(
          KitmanDb.use(db =>
            createAgentRule(
              db,
              { workspaceId, teamId: privateTeamId },
              {
                match: { agent: 'specialist' },
                set: { effort: 'high' },
                userId: privateMemberId
              }
            )
          )
        )

        // Team-local Kit deploy for otherTeamId provides 'other-agent' and doesn't touch openTeam/privateTeam.
        const otherKitName = `${prefix}-other-team-kit`

        const otherV1 = yield* deployKit({
          name: otherKitName,
          version: '1.0.0',
          expectedVersion: null,
          agents: ['other-agent'],
          skills: [],
          teamId: otherTeamId,
          actor: memberActor
        })

        const otherRule = yield* run(
          KitmanDb.use(db =>
            createAgentRule(
              db,
              { workspaceId, teamId: otherTeamId },
              {
                match: { agent: 'other-agent' },
                set: { effort: 'low' },
                userId: memberId
              }
            )
          )
        )

        // Removing the Workspace Kit flags openRule and privateRule, NOT otherRule.
        yield* run(
          KitStore.use(store =>
            store.remove({
              workspaceId,
              name: teamKitName,
              actor: adminActor
            })
          )
        )

        const openAfter = yield* run(
          KitmanDb.use(db => showAgentRule(db, { workspaceId, teamId: openTeamId }, openRule.id))
        )

        const privateAfter = yield* run(
          KitmanDb.use(db => showAgentRule(db, { workspaceId, teamId: privateTeamId }, privateRule.id))
        )

        const otherAfter = yield* run(
          KitmanDb.use(db => showAgentRule(db, { workspaceId, teamId: otherTeamId }, otherRule.id))
        )

        expect(openAfter.flags.map(flag => [flag.kind, flag.name])).toEqual([
          ['agent_missing', 'specialist'],
          ['skill_missing', 'ops']
        ])
        expect(privateAfter.flags.map(flag => [flag.kind, flag.name])).toEqual([['agent_missing', 'specialist']])
        expect(otherAfter.flags).toEqual([])

        // Open Team rule notifies every Workspace member; private Team rule notifies only its members.
        const openNotices = yield* notificationsForRule(openRule.id)

        expect(openNotices.map(note => note.recipientUserId).toSorted()).toEqual(
          [adminId, memberId, ownerId, privateMemberId].toSorted()
        )

        const privateNotices = yield* notificationsForRule(privateRule.id)

        expect(privateNotices.map(note => note.recipientUserId)).toEqual([privateMemberId])

        // Updating openRule to clear skills clears skill_missing while preserving agent_missing + since.
        const agentSince = openAfter.flags.find(flag => flag.kind === 'agent_missing')?.since

        const updatedOpen = yield* run(
          KitmanDb.use(db =>
            updateAgentRule(db, { workspaceId, teamId: openTeamId }, openRule.id, {
              set: { skills: null },
              userId: memberId
            })
          )
        )

        expect(updatedOpen.flags).toEqual([{ kind: 'agent_missing', name: 'specialist', since: agentSince }])

        // Deploying otherTeam's Kit without other-agent flags otherRule only.
        yield* deployKit({
          name: otherKitName,
          version: '2.0.0',
          expectedVersion: otherV1.number,
          agents: [],
          skills: [],
          teamId: otherTeamId,
          actor: memberActor
        })

        const otherFlagged = yield* run(
          KitmanDb.use(db => showAgentRule(db, { workspaceId, teamId: otherTeamId }, otherRule.id))
        )

        expect(otherFlagged.flags.map(flag => [flag.kind, flag.name])).toEqual([['agent_missing', 'other-agent']])
      })
  )
})
