import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import {
  choiceLack,
  createId,
  type AgentChoice,
  type HarnessProviders,
  type HarnessWayIn,
  type StepNeeds
} from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  kitBundles,
  kitVersions,
  members,
  organizations,
  teams,
  runnerReplicas,
  runners,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { eq, sql } from 'drizzle-orm'
import { TasksLive } from '@kitman/tasks/infrastructure'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { ProgramRunStore, ProgramRunStoreLive } from './program-run.store'
import { agentWorkClaimable, launchesModel, repoBindingUnreachable } from './runner-eligibility'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `eligibility-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const runnerId = `${id}-runner`

const personalRunnerId = `${id}-personal-runner`

const teamId = `${id}-team`

const devVersionId = `${id}-dev-version`

const repoBindingId = `${id}-repo`

const loop = { slug: `${id}-build`, digest: digestSha256(`${id}:build`, 'hex') }

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const store = yield* ProgramRunStore
  const now = toDate(wallClockMillis())
  const hostId = `${id}-host`
  const agentId = `${id}-agent`

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
  yield* db
    .insert(teams)
    .values({ id: teamId, organizationId: workspaceId, name: teamId, createdAt: now, updatedAt: now })
  yield* db.insert(agentHosts).values({ id: hostId, createdAt: now, updatedAt: now })
  yield* db.insert(agents).values({
    id: agentId,
    name: 'runner',
    hostId,
    mode: 'autonomous',
    publicKey: '{}',
    metadata: encodeJsonStringSync({ workspaceId, runnerId }),
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runners).values({
    id: runnerId,
    workspaceId,
    agentIdentityId: agentId,
    scopeKind: 'workspace',
    teamAccessMode: 'all',
    name: 'Runner',
    status: 'active',
    capabilitiesJson: {
      harnesses: ['pi'],
      configWriters: [],
      sandboxBackends: [],
      deliveryTools: [],
      bun: { available: true },
      secretProviderTypes: [],
      resourceLimits: {}
    },
    lastHeartbeatAt: now,
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runnerReplicas).values({
    id: `${id}-replica`,
    workspaceId,
    runnerId,
    name: 'replica',
    status: 'active',
    healthStatus: 'healthy',
    drainState: 'accepting',
    capacityJson: {},
    lastHeartbeatAt: now,
    createdAt: now,
    updatedAt: now
  })

  yield* db.insert(users).values({ id: 'user-1', name: 'User', email: 'user-1@example.com' }).onConflictDoNothing()
  yield* db
    .insert(members)
    .values({ id: `${id}-user-1`, organizationId: workspaceId, userId: 'user-1', createdAt: now })
  yield* db.insert(agents).values({
    id: `${agentId}-personal`,
    name: 'personal runner',
    hostId,
    mode: 'autonomous',
    publicKey: '{}',
    metadata: encodeJsonStringSync({ workspaceId, runnerId: personalRunnerId }),
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runners).values({
    id: personalRunnerId,
    workspaceId,
    agentIdentityId: `${agentId}-personal`,
    scopeKind: 'personal',
    ownerUserId: 'user-1',
    teamAccessMode: 'all',
    name: 'Personal runner',
    status: 'active',
    capabilitiesJson: {
      harnesses: ['pi'],
      configWriters: [],
      sandboxBackends: [],
      deliveryTools: [],
      bun: { available: true },
      secretProviderTypes: [],
      resourceLimits: {}
    },
    lastHeartbeatAt: now,
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runnerReplicas).values({
    id: `${id}-personal-replica`,
    workspaceId,
    runnerId: personalRunnerId,
    name: 'replica',
    status: 'active',
    healthStatus: 'healthy',
    // Only the RepoBinding test takes it out of draining, so the claim tests see one Runner.
    drainState: 'draining',
    capacityJson: {},
    lastHeartbeatAt: now,
    createdAt: now,
    updatedAt: now
  })

  const devDigest = digestSha256(`${id}:dev`, 'hex')

  yield* db
    .insert(kitBundles)
    .values({ digest: devDigest, bundle: Buffer.from('') })
    .onConflictDoNothing()
  yield* db.insert(kitVersions).values({
    id: devVersionId,
    workspaceId,
    number: 1,
    bundleDigest: devDigest,
    declarationsJson: {},
    protocolVersion: 1,
    clean: false,
    deployedByActorType: 'human',
    deployedByActorId: 'user-1',
    deployedForUserId: 'user-1',
    deployedAt: now,
    status: 'dev'
  })

  yield* deployedLoop({
    workspaceId,
    digest: loop.digest,
    loopSlug: loop.slug,
    manifest: { id: loop.slug, capabilities: ['agent_work'], checkout: 'read' },
    bundle: loop.slug
  })

  return yield* store.admit({
    workspaceId,
    teamId,
    loop: loop.slug,
    input: {},
    actor: { actorType: 'human', actorId: 'user-1' },
    requestedByUserId: 'user-1'
  })
})

contract('Runners that could claim a Run’s agent work', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

  const runtime = ManagedRuntime.make(
    Layer.provideMerge(ProgramRunStoreLive, Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provide(client)))
  )

  let runId = ''

  beforeAll(() => runtime.runPromise(Effect.map(seed, run => void (runId = run.id))))

  afterAll(() => runtime.dispose())

  const claimableFor = (needs: StepNeeds, ...choices: readonly AgentChoice[]) =>
    Effect.promise(() =>
      runtime.runPromise(
        Effect.flatMap(KitmanDb, db =>
          db.transaction(tx => agentWorkClaimable(tx, { runId, choices, needs, now: toDate(wallClockMillis()) }))
        )
      )
    )

  const claimable = (...choices: readonly AgentChoice[]) => claimableFor({}, ...choices)

  const offer = (harnesses: readonly string[]) =>
    Effect.promise(() =>
      runtime.runPromise(
        Effect.flatMap(KitmanDb, db =>
          db
            .update(runners)
            .set({
              capabilitiesJson: sql`jsonb_set(${runners.capabilitiesJson}, '{harnesses}', ${encodeJsonStringSync(harnesses)}::jsonb)`
            })
            .where(eq(runners.id, runnerId))
        )
      )
    )

  const settle = (settings: { readonly disabledHarnesses?: string[]; readonly disabledModels?: string[] } | null) =>
    Effect.promise(() =>
      runtime.runPromise(
        Effect.flatMap(KitmanDb, db =>
          db.update(runners).set({ settingsJson: settings }).where(eq(runners.id, runnerId))
        )
      )
    )

  const drain = (drainState: 'accepting' | 'draining', runner = runnerId) =>
    Effect.promise(() =>
      runtime.runPromise(
        Effect.flatMap(KitmanDb, db =>
          db.update(runnerReplicas).set({ drainState }).where(eq(runnerReplicas.runnerId, runner))
        )
      )
    )

  const report = (runner: string, authenticated: boolean | undefined) =>
    Effect.promise(() =>
      runtime.runPromise(
        Effect.flatMap(KitmanDb, db =>
          db
            .update(runners)
            .set({
              capabilitiesJson:
                authenticated === undefined
                  ? sql`${runners.capabilitiesJson} - 'repoBindings'`
                  : sql`jsonb_set(${runners.capabilitiesJson}, '{repoBindings}', ${encodeJsonStringSync([
                      {
                        repoBindingId,
                        provider: 'gitlab',
                        host: 'gitlab.com',
                        accessModes: ['managed_clone'],
                        credentialProviderTypes: [],
                        authenticated
                      }
                    ])}::jsonb)`
            })
            .where(eq(runners.id, runner))
        )
      )
    )

  const unreachable = (kitVersionId: string | undefined) =>
    Effect.promise(() =>
      runtime.runPromise(
        Effect.flatMap(KitmanDb, db =>
          repoBindingUnreachable(db, {
            workspaceId,
            teamId,
            requestedByUserId: 'user-1',
            repoBindingId,
            kitVersionId,
            choices: [{ harness: 'pi' }],
            now: toDate(wallClockMillis())
          })
        )
      )
    )

  it.effect('judges a dev version’s repository by its author’s personal Runner alone', () =>
    Effect.gen(function* () {
      yield* drain('accepting', personalRunnerId)
      yield* report(personalRunnerId, false)
      yield* report(runnerId, true)
      expect(yield* unreachable(devVersionId)).toBe(true)
      expect(yield* unreachable(undefined)).toBe(false)

      yield* report(personalRunnerId, true)
      yield* report(runnerId, false)
      expect(yield* unreachable(devVersionId)).toBe(false)

      yield* report(personalRunnerId, undefined)
      expect(yield* unreachable(devVersionId)).toBe(false)
    }).pipe(
      Effect.ensuring(
        Effect.all([
          report(runnerId, undefined),
          report(personalRunnerId, undefined),
          drain('draining', personalRunnerId)
        ])
      )
    )
  )

  it.effect('counts a live, accepting Runner with the harness, and not one draining or without it', () =>
    Effect.gen(function* () {
      expect(yield* claimable({ harness: 'pi' })).toBe(true)
      expect(yield* claimable({ harness: 'codex' })).toBe(false)
      expect(yield* claimable({ harness: 'codex' }, { harness: 'pi' })).toBe(true)

      yield* drain('draining')
      expect(yield* claimable({ harness: 'pi' })).toBe(false)
      yield* drain('accepting')
    })
  )

  it.effect('counts only the Harnesses and models a Runner offers once its owner’s settings take some away', () =>
    Effect.gen(function* () {
      yield* offer(['antigravity', 'pi'])
      yield* settle({ disabledHarnesses: ['pi'] })
      expect(yield* claimable({ harness: 'pi' }, { harness: 'claude' })).toBe(false)
      expect(yield* claimable({ harness: 'antigravity' })).toBe(true)

      yield* settle({ disabledModels: ['pi/openai-codex/gpt-6.3-astra'] })
      expect(yield* claimable({ harness: 'pi', model: 'openai-codex/gpt-6.3-astra' })).toBe(false)
      expect(yield* claimable({ harness: 'pi', model: 'openai-codex/gpt-6.3-astra' }, { harness: 'pi' })).toBe(true)
    }).pipe(Effect.ensuring(Effect.all([settle(null), offer(['pi'])])))
  )

  it.effect('counts a Runner offering any Harness for an Agent that names none, and not one offering none', () =>
    Effect.gen(function* () {
      yield* offer(['codex'])
      expect(yield* claimable({})).toBe(true)
      expect(yield* claimable({ harness: 'pi' })).toBe(false)

      yield* offer([])
      expect(yield* claimable({})).toBe(false)
      yield* offer(['pi'])
    })
  )

  it.effect('counts no Runner whose only way in to vm is a subscription the Run may not use', () =>
    Effect.gen(function* () {
      const signsInBy = (...claude: readonly HarnessWayIn[]) =>
        Effect.promise(() =>
          runtime.runPromise(
            Effect.flatMap(KitmanDb, db =>
              db
                .update(runners)
                .set({
                  capabilitiesJson: sql`jsonb_set(${runners.capabilitiesJson}, '{harnessWaysInVm}', ${encodeJsonStringSync({ claude })}::jsonb)`,
                  appliedSettingsJson: {
                    sandbox: 'vm',
                    dockerImage: null,
                    checkHosts: [],
                    checkDockerImage: null,
                    checkRegistryImage: null,
                    fullAccessAllowed: false
                  }
                })
                .where(eq(runners.id, runnerId))
            )
          )
        )

      yield* offer(['claude'])
      yield* signsInBy('subscription')
      expect(yield* claimable({ harness: 'claude' })).toBe(false)

      yield* signsInBy('api_key', 'subscription')
      expect(yield* claimable({ harness: 'claude' })).toBe(true)
    }).pipe(
      Effect.ensuring(
        Effect.all([
          offer(['pi']),
          Effect.promise(() =>
            runtime.runPromise(
              Effect.flatMap(KitmanDb, db =>
                db.update(runners).set({ appliedSettingsJson: null }).where(eq(runners.id, runnerId))
              )
            )
          )
        ])
      )
    )
  )

  it.effect('counts for a tool-less Step only a Runner offering a Harness that can run one', () =>
    Effect.gen(function* () {
      const toolless = { toolless: true }

      yield* offer(['antigravity', 'codex'])
      expect(yield* claimableFor(toolless, {})).toBe(false)
      expect(yield* claimableFor(toolless, { harness: 'antigravity' })).toBe(false)
      expect(yield* claimable({ harness: 'antigravity' })).toBe(true)

      yield* offer(['antigravity', 'claude'])
      expect(yield* claimableFor(toolless, {})).toBe(true)
      expect(yield* claimableFor(toolless, { harness: 'antigravity' }, { harness: 'claude' })).toBe(true)
    }).pipe(Effect.ensuring(offer(['pi'])))
  )

  const signIn = (harnessProviders: HarnessProviders | undefined) =>
    Effect.promise(() =>
      runtime.runPromise(
        Effect.flatMap(KitmanDb, db =>
          db
            .update(runners)
            .set({
              capabilitiesJson:
                harnessProviders === undefined
                  ? sql`${runners.capabilitiesJson} - 'harnessProviders'`
                  : sql`jsonb_set(${runners.capabilitiesJson}, '{harnessProviders}', ${encodeJsonStringSync(harnessProviders)}::jsonb)`
            })
            .where(eq(runners.id, runnerId))
        )
      )
    )

  const google = { harness: 'opencode', model: 'google-ai-plan/gemini-4-neon' }
  const go = { harness: 'opencode', model: 'opencode-go/deepseek-v4.1-flash' }
  const pi = { harness: 'pi', model: 'openai-codex/gpt-6.3-astra' }

  it.effect('counts for an OpenCode model only a Runner signed in to its provider', () =>
    Effect.gen(function* () {
      yield* offer(['opencode', 'pi'])

      yield* signIn({ opencode: ['google-ai-plan'] })
      expect(yield* claimable(google)).toBe(true)
      expect(yield* claimable(go)).toBe(false)
      expect(yield* claimable(go, google)).toBe(true)

      yield* signIn(undefined)
      expect(yield* claimable(google, go)).toBe(false)
      expect(yield* claimable({ harness: 'opencode' })).toBe(true)
      expect(yield* claimable(google, pi)).toBe(true)
    }).pipe(Effect.ensuring(Effect.all([signIn(undefined), offer(['pi'])])))
  )

  it.effect('reads which models a Runner’s sign-ins launch in SQL as choiceLack does', () =>
    Effect.gen(function* () {
      const reports: readonly (HarnessProviders | undefined)[] = [
        undefined,
        {},
        { opencode: [] },
        { opencode: ['google-ai-plan'] },
        { opencode: ['opencode-go', 'openrouter'] },
        { pi: ['openai-codex'] },
        { pi: ['deepseek'], opencode: ['google-ai-plan'] }
      ]

      const models = [
        undefined,
        google.model,
        go.model,
        pi.model,
        'openrouter/google/gemini',
        'google/gemini',
        'google-ai-plan',
        '/gemini',
        'google-ai-plan/'
      ]

      const judged = reports.flatMap(harnessProviders =>
        ['opencode', 'pi'].flatMap(harness => models.map(model => ({ harnessProviders, harness, model })))
      )

      const inSql = yield* Effect.promise(() =>
        runtime.runPromise(
          Effect.flatMap(KitmanDb, db =>
            Effect.forEach(judged, ({ harnessProviders, harness, model }) =>
              Effect.map(
                db
                  .select({
                    launches: launchesModel({
                      providers:
                        harnessProviders === undefined
                          ? sql`NULL::jsonb`
                          : sql`${encodeJsonStringSync(harnessProviders)}::jsonb`,
                      harness: sql`${harness}::text`,
                      model: sql`${model ?? ''}::text`
                    })
                  })
                  .from(runners)
                  .where(eq(runners.id, runnerId)),
                rows => rows[0]?.launches
              )
            )
          )
        )
      )

      expect(judged.map((each, index) => ({ ...each, launches: inSql[index] }))).toEqual(
        judged.map(({ harnessProviders, harness, model }) => ({
          harnessProviders,
          harness,
          model,
          launches:
            choiceLack(
              { harnesses: ['opencode', 'pi'], harnessProviders },
              model === undefined ? { harness } : { harness, model }
            ) === undefined
        }))
      )
    })
  )
})
