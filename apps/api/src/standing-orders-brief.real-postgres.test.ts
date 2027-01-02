import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { deployedLoop } from '@kitman/application/deployed-loop'
import { createId, type RunContext } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  kits,
  kitVersions,
  members,
  memories,
  missions,
  organizations,
  pmRuns,
  runArtifacts,
  runnerReplicas,
  runners,
  runs,
  stepAttempts,
  teamMembers,
  teams,
  users,
  visions,
  workUnits
} from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { eq, inArray } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { tmpdir } from 'node:os'
import type { ActorContext } from './auth/actor-context'
import { AppConfigLive } from './infra/config'
import { AppLayer } from './layer'
import { RunnerService } from './services/runner.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = createId()

const workspaceId = `${id}-workspace`

/** A private Team whose members are the requester and a teammate. */
const teamId = `${id}-private-team`

/** A Team the whole Workspace reads. */
const openTeamId = `${id}-open-team`

const [ada, bob] = [`${id}-ada`, `${id}-bob`]

const visionId = `${id}-vision`

const missionId = `${id}-mission`

const laptop = `${id}-laptop`

const replica = `${laptop}-replica`

const bundle = digestSha256(`${id}:standing-orders`, 'hex')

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

const write = <A, E>(change: (db: KitmanDb['Service']) => Effect.Effect<A, E>) =>
  inApp(Effect.flatMap(KitmanDb, change))

const now = () => toDate(wallClockMillis())

const runnerActor: ActorContext = {
  actorType: 'agent',
  actorId: `${laptop}-agent`,
  agentId: `${laptop}-agent`,
  runnerId: laptop,
  workspaceId,
  activeWorkspaceId: workspaceId
}

const claim = inApp(
  Effect.flatMap(RunnerService, service =>
    service.claimWorkUnit === undefined
      ? Effect.die('Work Unit claims are unavailable')
      : service.claimWorkUnit(runnerActor, laptop, {
          runnerReplicaId: replica,
          capacitySlot: createId(),
          pool: 'io',
          idempotencyKey: createId()
        })
  )
).pipe(Effect.map(claimed => claimed.workUnit))

const context = (fields: Partial<RunContext>): RunContext => ({
  branch: 'main',
  startedBy: { kind: 'person', userId: ada, attended: true },
  releaseTrigger: { trigger: 'merge', layer: 'workspace' },
  ...fields
})

/** A running Run with no Task whose one agent Step waits for a Runner. */
const runWithStep = (
  label: string,
  fields: {
    readonly teamId: string
    readonly context?: RunContext
    readonly parentRunId?: string
    readonly prompt?: string
  }
) =>
  write(db =>
    Effect.gen(function* () {
      const [version] = yield* db
        .select({ id: kitVersions.id })
        .from(kitVersions)
        .innerJoin(kits, eq(kits.id, kitVersions.kitId))
        .where(eq(kits.workspaceId, workspaceId))
        .limit(1)

      const runId = `${id}-${label}`
      const at = now()

      yield* db.insert(runs).values({
        id: runId,
        workspaceId,
        teamId: fields.teamId,
        loopId: 'pm',
        resourceVersion: 1,
        claimable: false,
        status: 'running',
        kitVersionId: version?.id ?? null,
        kitBundleDigest: bundle,
        triggerJson: {
          event: 'manual.requested',
          eventId: runId,
          occurredAt: at.toISOString(),
          metadata: { requestedByUserId: ada }
        },
        stateJson: { stepStates: [], resultMetadata: {} },
        contextJson: fields.context ?? context({}),
        parentRunId: fields.parentRunId ?? null,
        createdAt: at,
        updatedAt: at
      })
      yield* db.insert(stepAttempts).values({
        id: `${runId}-shape`,
        workspaceId,
        teamId: fields.teamId,
        runId,
        stepKey: 'shape',
        sequence: 0,
        required: true,
        outputRejections: 0,
        reviewEvidenceJson: [],
        attempt: 1,
        status: 'waiting',
        inputManifestJson: { manifestVersion: 1, assembledAt: at.toISOString(), entries: [] },
        executionJson: { agent: { id: 'pm' }, metadata: {} },
        deferredName: 'agent_work/shape',
        checkout: 'none',
        launchJson: {
          role: 'pm',
          agentId: 'pm',
          harness: 'claude',
          prompt: fields.prompt ?? 'Shape',
          outputSchema: { type: 'object' }
        },
        createdAt: at,
        updatedAt: at
      })
      yield* db.insert(workUnits).values({
        id: `${runId}-shape`,
        workspaceId,
        teamId: fields.teamId,
        runId,
        kind: 'agent_step',
        createdAt: at,
        updatedAt: at
      })

      return runId
    })
  )

const artifact = (runId: string, rootRunId: string, owner: string, kind: string, text: string) =>
  write(db =>
    db.insert(runArtifacts).values({
      id: `${runId}-artifact`,
      workspaceId,
      teamId: owner,
      runId,
      rootRunId,
      step: kind,
      kind,
      title: 'Note',
      text
    })
  )

/** Claims every waiting Step, then reads the brief each was given. */
const briefsOf = (runIds: readonly string[]) =>
  Effect.gen(function* () {
    for (const _ of runIds) yield* claim

    const rows = yield* write(db =>
      db
        .select({ runId: stepAttempts.runId, brief: stepAttempts.briefJson })
        .from(stepAttempts)
        .where(inArray(stepAttempts.runId, [...runIds]))
    )

    return new Map(rows.map(row => [row.runId, row.brief === null ? '' : String(row.brief.prompt)]))
  })

const seed = write(db =>
  Effect.gen(function* () {
    const at = now()

    yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: at })

    for (const person of [ada, bob]) {
      yield* db.insert(users).values({ id: person, name: person, email: `${person}@example.test` })
      yield* db.insert(members).values({
        id: `${person}-member`,
        organizationId: workspaceId,
        userId: person,
        role: 'member',
        createdAt: at
      })
    }

    yield* db.insert(teams).values([
      { id: teamId, organizationId: workspaceId, name: 'Product', visibility: 'private', createdAt: at },
      { id: openTeamId, organizationId: workspaceId, name: 'Open', createdAt: at }
    ])
    yield* db.insert(teamMembers).values([
      { id: `${id}-ada-team`, teamId, userId: ada, createdAt: at },
      { id: `${id}-bob-team`, teamId, userId: bob, createdAt: at }
    ])
    yield* db.insert(visions).values({ id: visionId, workspaceId, name: 'Calm delivery', status: 'active' })
    yield* db.insert(missions).values({ id: missionId, workspaceId, name: 'Stable API', status: 'active', visionId })
    yield* db.insert(memories).values(
      (
        [
          ['vision', visionId, 'Ship small.', 'accepted'],
          ['vision', visionId, 'Not yet agreed.', 'proposed'],
          ['mission', missionId, 'Keep the API stable.', 'accepted']
        ] as const
      ).map(([scopeType, scopeId, content, status], index) => ({
        id: `${id}-memory-${index}`,
        workspaceId,
        scopeType,
        scopeId,
        content,
        status,
        createdByActorType: 'human',
        createdByActorId: ada
      }))
    )
    yield* db.insert(memories).values(
      (
        [
          ['workspace', workspaceId, 'Plain words over icons.', 'accepted'],
          ['workspace', workspaceId, 'Dark mode only.', 'proposed'],
          ['workspace', workspaceId, 'Emoji in headings.', 'rejected'],
          ['mission', missionId, 'Tables over charts for this API.', 'accepted'],
          ['vision', visionId, 'Calm colours.', 'accepted']
        ] as const
      ).map(([scopeType, scopeId, content, status], index) => ({
        id: `${id}-taste-${index}`,
        workspaceId,
        scopeType,
        scopeId,
        kind: 'taste' as const,
        content,
        status,
        createdByActorType: 'human',
        createdByActorId: ada
      }))
    )
    yield* db.insert(agentHosts).values({ id: `${id}-host`, createdAt: at, updatedAt: at })
    yield* db.insert(agents).values({
      id: `${laptop}-agent`,
      name: 'runner',
      hostId: `${id}-host`,
      mode: 'autonomous',
      publicKey: '{}',
      metadata: encodeJsonStringSync({ workspaceId, runnerId: laptop }),
      createdAt: at,
      updatedAt: at
    })
    yield* db.insert(runners).values({
      id: laptop,
      workspaceId,
      agentIdentityId: `${laptop}-agent`,
      scopeKind: 'personal',
      ownerUserId: ada,
      teamAccessMode: 'all',
      name: 'laptop',
      status: 'active',
      capabilitiesJson: {
        harnesses: ['claude'],
        configWriters: [],
        sandboxBackends: [],
        deliveryTools: [],
        bun: { available: true },
        secretProviderTypes: []
      },
      lastHeartbeatAt: at,
      createdAt: at,
      updatedAt: at
    })
    yield* db.insert(runnerReplicas).values({
      id: replica,
      workspaceId,
      runnerId: laptop,
      name: 'replica-1',
      status: 'active',
      healthStatus: 'healthy',
      drainState: 'accepting',
      capacityJson: { ioConcurrency: 20, computeConcurrency: 20 },
      lastHeartbeatAt: at,
      createdAt: at,
      updatedAt: at
    })
  })
).pipe(
  Effect.andThen(
    inApp(
      deployedLoop({
        workspaceId,
        digest: bundle,
        loopSlug: 'pm',
        manifest: { id: 'pm', capabilities: [], checkout: 'none' },
        bundle: 'pm'
      })
    )
  )
)

contract('The brief a Runner gives an agent Step of a Run with no Task, on real PostgreSQL', () => {
  beforeAll(() => Effect.runPromise(seed))

  afterAll(() => runtime.dispose())

  it.live('carries the accepted standing orders of the Mission or Vision its Run Context or parent names', () =>
    Effect.gen(function* () {
      const vision = yield* runWithStep('vision', { teamId, context: context({ vision: { id: visionId } }) })
      const mission = yield* runWithStep('mission', { teamId, context: context({ mission: { id: missionId } }) })
      const child = yield* runWithStep('child', { teamId, parentRunId: mission })

      const briefs = yield* briefsOf([vision, mission, child])

      const both =
        '## Standing orders for Stable API\n- Keep the API stable.\n\n## Standing orders for Calm delivery\n- Ship small.'

      expect(briefs.get(vision)).toContain('## Standing orders for Calm delivery\n- Ship small.')
      expect(briefs.get(vision)).not.toContain('Stable API')
      expect(briefs.get(vision)).not.toContain('Not yet agreed.')
      expect(briefs.get(mission)).toContain(both)
      expect(briefs.get(child)).toContain(both)
    })
  )

  it.live("carries a Vision PM's shape prompt, with the Vision's measures, beside the Vision's standing orders", () =>
    Effect.gen(function* () {
      const measures = '## Measures\n- Build finish rate (measure-1): target 95 %, higher is better; newest values 80'

      const shaping = yield* runWithStep('shaping', {
        teamId,
        context: context({ vision: { id: visionId } }),
        prompt: `Shape the Vision Calm delivery.\n\n${measures}\n\nFollow the standing orders in your brief.`
      })

      const brief = (yield* briefsOf([shaping])).get(shaping) ?? ''

      expect(brief).toContain(measures)
      expect(brief).toContain('## Standing orders for Calm delivery\n- Ship small.')
    })
  )

  it.live(
    "carries a pm-mission answer Step's prompt, with the Mission's Promise, beside the Mission's standing orders",
    () =>
      Effect.gen(function* () {
        const mission = '## Mission\n\nIts Promise: Clients never break on an upgrade'

        const pm = yield* runWithStep('answer-pm', { teamId, context: context({ mission: { id: missionId } }) })

        const answering = yield* runWithStep('answering', {
          teamId,
          parentRunId: pm,
          prompt: `A Run of the Mission Stable API asks a Question.\n\n${mission}\n\n## Decide\n\nFollow the standing orders in your brief.`
        })

        const brief = (yield* briefsOf([pm, answering])).get(answering) ?? ''

        expect(brief).toContain(mission)
        expect(brief).toContain('## Standing orders for Stable API\n- Keep the API stable.')
      })
  )

  it.live(
    "carries a PM's pm-mission answer Step the accepted Taste Memories of the Workspace, its Mission and Vision, each with its id",
    () =>
      Effect.gen(function* () {
        const pm = yield* runWithStep('taste-pm', { teamId, context: context({ mission: { id: missionId } }) })

        yield* write(db =>
          db.insert(pmRuns).values({ runId: pm, workspaceId, missionId, startedBy: ada, idempotencyKey: pm })
        )

        const answering = yield* runWithStep('taste-answering', {
          teamId,
          parentRunId: pm,
          prompt: 'A Run of the Mission Stable API asks a Question.\n\nFollow the standing orders in your brief.'
        })

        const notPm = yield* runWithStep('taste-not-pm', { teamId, context: context({ mission: { id: missionId } }) })

        const briefs = yield* briefsOf([pm, answering, notPm])
        const brief = briefs.get(answering) ?? ''

        expect(brief).toContain(
          [
            '## Taste Memories',
            '',
            'What people in this Workspace prefer in what people see or read, as they accepted it. Cite one by its id.',
            '',
            `- ${id}-taste-0 (Workspace): Plain words over icons.`,
            `- ${id}-taste-3 (Mission Stable API): Tables over charts for this API.`,
            `- ${id}-taste-4 (Vision Calm delivery): Calm colours.`
          ].join('\n')
        )
        expect(brief).not.toContain('Dark mode only.')
        expect(brief).not.toContain('Emoji in headings.')
        // A Taste Memory is no standing order.
        expect(brief).toContain('## Standing orders for Stable API\n- Keep the API stable.\n\n')
        expect(briefs.get(pm)).toContain('## Taste Memories')
        expect(briefs.get(notPm)).toContain('## Standing orders for Stable API')
        expect(briefs.get(notPm)).not.toContain('Taste Memories')
      })
  )

  it.live("counts a Mission's Taste Memories past the 100 it reads as left out of its PM's brief", () =>
    Effect.gen(function* () {
      const tasteful = `${id}-tasteful-mission`

      yield* write(db =>
        Effect.gen(function* () {
          yield* db.insert(missions).values({ id: tasteful, workspaceId, name: 'Tasteful', status: 'active' })
          yield* db.insert(memories).values(
            Array.from({ length: 120 }, (_, index) => ({
              id: `${tasteful}-${index}`,
              workspaceId,
              scopeType: 'mission',
              scopeId: tasteful,
              kind: 'taste' as const,
              content: 'Calm.',
              status: 'accepted',
              createdByActorType: 'human',
              createdByActorId: ada
            }))
          )
        })
      )

      const pm = yield* runWithStep('tasteful-pm', { teamId, context: context({ mission: { id: tasteful } }) })

      yield* write(db =>
        db.insert(pmRuns).values({ runId: pm, workspaceId, missionId: tasteful, startedBy: ada, idempotencyKey: pm })
      )

      const brief = (yield* briefsOf([pm])).get(pm) ?? ''

      expect(brief.match(/\(Mission Tasteful\)/g)).toHaveLength(100)
      expect(brief).toContain('- 20 more Taste Memories are not shown here')
    })
  )

  it.live("carries the Mission's standing orders to a Vision PM's pm-mission Child Run, beside the Vision's", () =>
    Effect.gen(function* () {
      const visionPm = yield* runWithStep('vision-pm', { teamId, context: context({ vision: { id: visionId } }) })

      const pmMission = yield* runWithStep('pm-mission', {
        teamId,
        parentRunId: visionPm,
        prompt: 'A Run of the Mission Stable API asks a Question.\n\nFollow the standing orders in your brief.'
      })

      yield* write(db => db.update(missions).set({ pmChildRunId: pmMission }).where(eq(missions.id, missionId)))

      const brief = (yield* briefsOf([visionPm, pmMission])).get(pmMission) ?? ''

      expect(brief).toContain(
        '## Standing orders for Stable API\n- Keep the API stable.\n\n## Standing orders for Calm delivery\n- Ship small.'
      )
    })
  )

  it.live(
    "brings a related Run's artifact only when everyone reading this Run, or a Run above it, may read that Run",
    () =>
      Effect.gen(function* () {
        const open = yield* runWithStep('open-parent', { teamId: openTeamId })
        const narrow = yield* runWithStep('private-child', { teamId, parentRunId: open })

        yield* artifact(open, open, openTeamId, 'plan', 'What the whole Workspace may read.')
        yield* artifact(narrow, open, teamId, 'finding', 'What only the private Team may read.')

        const briefs = yield* briefsOf([open, narrow])

        expect(briefs.get(open)).toContain('What the whole Workspace may read.')
        expect(briefs.get(open)).not.toContain('What only the private Team may read.')
        expect(briefs.get(narrow)).toContain('What the whole Workspace may read.')
        expect(briefs.get(narrow)).toContain('What only the private Team may read.')
      })
  )
})
