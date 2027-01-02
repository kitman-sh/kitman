import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb, KitStore, createAgentRule, createModelProfile, type KitActor } from '@kitman/application'
import { createId, type KitDeployRequest } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { members, organizations, users } from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import { eq } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { tmpdir } from 'node:os'
import { createApp } from './app'
import { AppConfig, AppConfigLive } from './infra/config'
import { AppLayer } from './layer'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `program-agents-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const ada = `${id}-ada`

const runtime = ManagedRuntime.make(
  Layer.merge(AppLayer, AppConfigLive).pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          POSTGRES_URL: testPostgresUrl ?? 'postgres://unused',
          BETTER_AUTH_SECRET: testBetterAuthSecret,
          BETTER_AUTH_URL: 'http://localhost:3000',
          KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
          KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`
        })
      )
    )
  )
)

type Services = ManagedRuntime.ManagedRuntime.Services<typeof runtime>

const inApp = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

/** Sign-in stubbed: the bearer token is the person's id. */
const auth = {
  handler: () => new Response('auth'),
  api: {
    oauth2UserInfo: ({ headers }: { readonly headers: Headers }) => {
      const userId = headers.get('authorization')?.replace('Bearer ', '')

      return Promise.resolve(userId === undefined ? null : { sub: userId, name: userId })
    },
    getSession: () => Promise.resolve(null),
    getAgentSession: () => Promise.resolve(null)
  }
}

const started = Effect.runSync(
  Effect.cached(
    Effect.promise(() =>
      runtime.runPromise(
        Effect.gen(function* () {
          const context = yield* Effect.context<never>()

          // SAFETY: the stub covers the auth calls the routes under test make.
          return yield* createApp({ context, config: yield* AppConfig, auth: auth as never })
        })
      )
    )
  )
)

const asAda = new KitmanEffectClient({
  baseUrl: 'http://kitman.test',
  headers: { authorization: `Bearer ${ada}` },
  fetch: Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) =>
      Effect.runPromise(started).then(api => api.handle(new Request(input, init))),
    { preconnect: () => {} }
  )
})

const owner: KitActor = { actorType: 'human', actorId: ada, userId: ada, workspaceRole: 'owner' }

const deployKit = (name: string, declarations: KitDeployRequest['declarations'], teamId?: string) =>
  inApp(
    KitStore.use(store =>
      Effect.gen(function* () {
        const bundle = crypto.getRandomValues(new Uint8Array(64))
        const digest = digestSha256(bundle, 'hex')

        yield* store.uploadBundle({ bundle, digest })
        yield* store.deploy({
          workspaceId,
          name,
          digest,
          declarations,
          protocolVersion: 1,
          provenance: { repository: 'git@example.com:a/b.git', commit: 'abc', clean: true },
          expectedVersion: null,
          ...(teamId === undefined ? undefined : { teamId }),
          actor: owner
        })
      })
    )
  )

const deployAgents = (name: string, agents: KitDeployRequest['declarations']['agents'], teamId?: string) =>
  deployKit(name, { loops: [], agents }, teamId)

contract("A Team's Agents over the API", () => {
  beforeAll(() =>
    runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const now = toDate(wallClockMillis())

        yield* db.insert(organizations).values({ id: workspaceId, name: 'Agents', slug: workspaceId, createdAt: now })
        yield* db.insert(users).values({ id: ada, name: ada, email: `${ada}@example.test` })
        yield* db
          .insert(members)
          .values({ id: `${ada}-member`, organizationId: workspaceId, userId: ada, role: 'owner', createdAt: now })
      })
    )
  )

  afterAll(() =>
    runtime
      .runPromise(KitmanDb.use(db => db.delete(organizations).where(eq(organizations.id, workspaceId))))
      .then(() => runtime.dispose())
  )

  it.live("resolves a Team Kit's harness override for the Team its key names, and refuses a Team it cannot find", () =>
    Effect.gen(function* () {
      const team = yield* asAda.createTeam(workspaceId, { name: 'Kitman', key: 'KIT' })

      yield* deployAgents('workspace-reviewers', { 'code-reviewer': { harness: 'pi', effort: 'high' } })
      yield* deployAgents(
        'reviewers-on-claude',
        { 'code-reviewer': { extends: 'code-reviewer', harness: 'claude' } },
        team.id
      )

      const reviewer = (options: { readonly teamId?: string }) =>
        Effect.map(asAda.listProgramAgents(workspaceId, options), listed =>
          listed.items.find(agent => agent.id === 'code-reviewer')
        )

      const forTeam = { layer: 'team', harness: 'claude', fieldLayers: { harness: 'team', effort: 'workspace' } }

      expect(yield* reviewer({ teamId: 'KIT' })).toMatchObject(forTeam)
      expect(yield* reviewer({ teamId: team.id })).toMatchObject(forTeam)
      expect(yield* reviewer({})).toMatchObject({ layer: 'workspace', harness: 'pi' })
      expect(yield* Effect.flip(asAda.listProgramAgents(workspaceId, { teamId: 'NOPE' }))).toMatchObject({
        status: 404
      })
    })
  )

  it.live(
    'resolves unscoped rules without loop, lists scoped rules in scopedRules, and resolves loop roles with --loop',
    () =>
      Effect.gen(function* () {
        const team = yield* asAda.createTeam(workspaceId, { name: 'Rules', key: 'RULES' })

        yield* deployKit('rules-kit', {
          loops: [
            {
              id: 'build',
              title: 'Build',
              input: {},
              output: {},
              agents: { coder: 'rule-implementer', reviewer: 'rule-reviewer' },
              checkout: 'write',
              when: [],
              offers: [],
              capabilities: []
            }
          ],
          agents: {
            'rule-implementer': { harness: 'pi', effort: 'medium' },
            'rule-reviewer': { harness: 'claude', model: 'sonnet', effort: 'medium' }
          }
        })

        const wsProfile = yield* inApp(
          KitmanDb.use(db =>
            createModelProfile(
              db,
              { workspaceId },
              { name: 'opus', harness: 'claude', model: 'claude-opus-ws', userId: ada }
            )
          )
        )

        const teamProfile = yield* inApp(
          KitmanDb.use(db =>
            createModelProfile(
              db,
              { workspaceId, teamId: team.id },
              { name: 'opus', harness: 'claude', model: 'claude-opus-team', userId: ada }
            )
          )
        )

        const unscopedRule = yield* inApp(
          KitmanDb.use(db =>
            createAgentRule(
              db,
              { workspaceId },
              { match: { agent: 'rule-implementer' }, set: { candidates: ['opus'] }, userId: ada }
            )
          )
        )

        const scopedRule = yield* inApp(
          KitmanDb.use(db =>
            createAgentRule(
              db,
              { workspaceId, teamId: team.id },
              {
                match: { agent: 'rule-implementer', loop: 'build', role: 'coder' },
                set: { effort: 'xhigh' },
                userId: ada
              }
            )
          )
        )

        // Without loop: applies unscoped rule (Team shadows Workspace Profile), lists scoped rule.
        const listed = yield* asAda.listProgramAgents(workspaceId, { teamId: team.id })
        const impl = listed.items.find(agent => agent.id === 'rule-implementer')

        expect(impl).toMatchObject({
          id: 'rule-implementer',
          harness: 'claude',
          model: 'claude-opus-team',
          effort: 'medium',
          rules: [{ ruleId: unscopedRule.id, revision: 1, owner: { workspaceId }, fields: ['candidates'] }],
          profiles: [
            { name: 'opus', profileId: teamProfile.profile.id, revision: 1, owner: { workspaceId, teamId: team.id } }
          ],
          scopedRules: [
            {
              ruleId: scopedRule.id,
              revision: 1,
              owner: { workspaceId, teamId: team.id },
              loop: 'build',
              role: 'coder',
              fields: ['effort']
            }
          ]
        })
        expect(wsProfile.profile.id).not.toBe(teamProfile.profile.id)

        // With loop: resolves each role with every rule matching that loop and role.
        const inLoop = yield* asAda.listProgramAgents(workspaceId, { teamId: team.id, loop: 'build' })
        const coder = inLoop.items.find(agent => agent.role === 'coder')
        const reviewer = inLoop.items.find(agent => agent.role === 'reviewer')

        expect(coder).toMatchObject({
          role: 'coder',
          loop: 'build',
          id: 'rule-implementer',
          harness: 'claude',
          model: 'claude-opus-team',
          effort: 'xhigh',
          rules: [
            { ruleId: unscopedRule.id, revision: 1, owner: { workspaceId }, fields: ['candidates'] },
            { ruleId: scopedRule.id, revision: 1, owner: { workspaceId, teamId: team.id }, fields: ['effort'] }
          ]
        })
        expect(reviewer).toMatchObject({
          role: 'reviewer',
          loop: 'build',
          id: 'rule-reviewer',
          harness: 'claude',
          model: 'sonnet',
          effort: 'medium'
        })

        expect(yield* Effect.flip(asAda.listProgramAgents(workspaceId, { loop: 'nonexistent' }))).toMatchObject({
          status: 404
        })
      })
  )

  it.live('applies Agent Rule skills and instruction patches in programAgents (with and without loop)', () =>
    inApp(
      Effect.gen(function* () {
        const team = yield* asAda.createTeam(workspaceId, { name: 'Skills Team', key: 'SKLS' })
        const skillNames = ['base-skill', 'ws-extra', 'team-extra']

        const setupArchive = new TextEncoder().encode(
          encodeJsonStringSync({
            setup: {
              skills: skillNames.map(skill => ({
                name: skill,
                policy: 'recommended',
                source: { kind: 'local_path', path: `skills/${skill}` }
              }))
            },
            files: Object.fromEntries(skillNames.map(skill => [`skills/${skill}/SKILL.md`, { utf8: skill }]))
          })
        )

        const setupDigest = digestSha256(setupArchive, 'hex')

        yield* KitStore.use(store =>
          Effect.gen(function* () {
            const bundle = crypto.getRandomValues(new Uint8Array(64))
            const digest = digestSha256(bundle, 'hex')

            yield* store.uploadBundle({ bundle: setupArchive, digest: setupDigest })
            yield* store.uploadBundle({ bundle, digest })
            yield* store.deploy({
              workspaceId,
              name: `${id}-skills-kit`,
              digest,
              declarations: {
                loops: [
                  {
                    id: 'skills-loop',
                    title: 'Skills Loop',
                    input: {},
                    output: {},
                    agents: { coder: 'skills-coder' },
                    checkout: 'write',
                    when: [],
                    offers: [],
                    capabilities: []
                  }
                ],
                agents: {
                  'skills-coder': {
                    harness: 'claude',
                    model: 'sonnet',
                    effort: 'medium',
                    skills: ['base-skill'],
                    instructions: 'Intro.\n\n## Rules\n\nBase rule.'
                  }
                },
                carried: [
                  {
                    name: `${id}-skills-kit`,
                    version: '1.0.0',
                    setup: setupDigest,
                    loops: ['skills-loop'],
                    agents: ['skills-coder']
                  }
                ]
              },
              protocolVersion: 1,
              provenance: { repository: 'git@example.com:a/b.git', commit: 'abc', clean: true },
              expectedVersion: null,
              actor: owner
            })
          })
        )

        const wsRule = yield* KitmanDb.use(db =>
          createAgentRule(
            db,
            { workspaceId },
            {
              match: { agent: 'skills-coder' },
              set: {
                skills: { add: ['ws-extra'] },
                instructions: [{ section: '## Rules', mode: 'append', text: 'WS rule.' }]
              },
              userId: ada
            }
          )
        )

        const teamRule = yield* KitmanDb.use(db =>
          createAgentRule(
            db,
            { workspaceId, teamId: team.id },
            {
              match: { agent: 'skills-coder', loop: 'skills-loop', role: 'coder' },
              set: {
                skills: { add: ['team-extra'], remove: ['base-skill'] },
                instructions: [{ section: '## Rules', mode: 'replace', text: 'Team replaces rules.' }]
              },
              userId: ada
            }
          )
        )

        const listed = yield* asAda.listProgramAgents(workspaceId, { teamId: team.id })
        const unscoped = listed.items.find(agent => agent.id === 'skills-coder')

        expect(unscoped).toMatchObject({
          skills: ['base-skill', 'ws-extra'],
          instructions: 'Intro.\n\n## Rules\n\nBase rule.\n\nWS rule.',
          rules: [{ ruleId: wsRule.id, revision: 1, owner: { workspaceId }, fields: ['skills', 'instructions'] }],
          scopedRules: [
            {
              ruleId: teamRule.id,
              revision: 1,
              owner: { workspaceId, teamId: team.id },
              loop: 'skills-loop',
              role: 'coder',
              fields: ['skills', 'instructions']
            }
          ]
        })
        expect(unscoped?.fieldLayers?.skills).toBeUndefined()
        expect(unscoped?.fieldLayers?.instructions).toBeUndefined()

        const inLoop = yield* asAda.listProgramAgents(workspaceId, { teamId: team.id, loop: 'skills-loop' })
        const coder = inLoop.items.find(agent => agent.role === 'coder')

        expect(coder).toMatchObject({
          skills: ['ws-extra', 'team-extra'],
          instructions: 'Intro.\n\n## Rules\n\nTeam replaces rules.',
          rules: [
            { ruleId: wsRule.id, revision: 1, owner: { workspaceId }, fields: ['skills', 'instructions'] },
            {
              ruleId: teamRule.id,
              revision: 1,
              owner: { workspaceId, teamId: team.id },
              fields: ['skills', 'instructions']
            }
          ]
        })
      })
    )
  )

  it.live('returns resolved fields and per-field sources from agents.resolved for an Agent and Loop', () =>
    inApp(
      Effect.gen(function* () {
        const team = yield* asAda.createTeam(workspaceId, { name: 'Resolved Team', key: 'RSLV' })

        yield* deployKit(`${id}-resolved-kit`, {
          loops: [
            {
              id: 'resolved-loop',
              title: 'Resolved Loop',
              input: {},
              output: {},
              agents: { reviewer: 'resolved-reviewer' },
              checkout: 'read',
              when: [],
              offers: [],
              capabilities: []
            }
          ],
          agents: {
            'resolved-reviewer': {
              harness: 'claude',
              model: 'claude-sonnet-4',
              effort: 'medium',
              instructions: 'Base intro.\n\n## Review\n\nCheck diffs.'
            }
          }
        })

        const profile = yield* KitmanDb.use(db =>
          createModelProfile(
            db,
            { workspaceId },
            { name: 'review-opus', harness: 'claude', model: 'claude-opus-4-6', effort: 'high', userId: ada }
          )
        )

        const wsRule = yield* KitmanDb.use(db =>
          createAgentRule(
            db,
            { workspaceId },
            {
              match: { agent: 'resolved-reviewer' },
              set: { candidates: ['review-opus'] },
              userId: ada
            }
          )
        )

        const loopRule = yield* KitmanDb.use(db =>
          createAgentRule(
            db,
            { workspaceId, teamId: team.id },
            {
              match: { agent: 'resolved-reviewer', loop: 'resolved-loop', role: 'reviewer' },
              set: { instructions: [{ section: '## Review', mode: 'append', text: 'Check sources.' }] },
              userId: ada
            }
          )
        )

        const withoutLoop = yield* asAda.resolvedAgent(workspaceId, {
          teamId: team.id,
          agent: 'resolved-reviewer'
        })

        expect(withoutLoop).toMatchObject({
          id: 'resolved-reviewer',
          harness: 'claude',
          model: 'claude-opus-4-6',
          effort: 'high',
          sources: {
            harness: {
              kind: 'profile',
              name: 'review-opus',
              profileId: profile.profile.id,
              revision: 1,
              ruleId: wsRule.id,
              ruleRevision: 1
            },
            model: {
              kind: 'profile',
              name: 'review-opus',
              profileId: profile.profile.id,
              revision: 1,
              ruleId: wsRule.id,
              ruleRevision: 1
            },
            effort: {
              kind: 'profile',
              name: 'review-opus',
              profileId: profile.profile.id,
              revision: 1,
              ruleId: wsRule.id,
              ruleRevision: 1
            },
            instructions: { kind: 'layer', layer: 'workspace' }
          }
        })

        const withLoop = yield* asAda.resolvedAgent(workspaceId, {
          teamId: team.id,
          agent: 'resolved-reviewer',
          loop: 'resolved-loop'
        })

        expect(withLoop).toMatchObject({
          id: 'resolved-reviewer',
          loop: 'resolved-loop',
          role: 'reviewer',
          harness: 'claude',
          model: 'claude-opus-4-6',
          effort: 'high',
          instructions: 'Base intro.\n\n## Review\n\nCheck diffs.\n\nCheck sources.',
          sources: {
            harness: { kind: 'profile', name: 'review-opus', ruleId: wsRule.id },
            instructions: {
              kind: 'agent_rule',
              ruleId: loopRule.id,
              revision: 1,
              owner: { workspaceId, teamId: team.id }
            }
          }
        })

        expect(yield* Effect.flip(asAda.resolvedAgent(workspaceId, { agent: 'does-not-exist' }))).toMatchObject({
          status: 404
        })
        expect(
          yield* Effect.flip(asAda.resolvedAgent(workspaceId, { agent: 'resolved-reviewer', loop: 'missing-loop' }))
        ).toMatchObject({
          status: 404
        })
      })
    )
  )
})
